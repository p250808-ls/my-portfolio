"""core 的共用狀態與相依（docs/15 C2）：服務啟動時 build() 建好連線與各模組，路由用 require_* 取用。"""
import hmac
import logging
import threading
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor

from fastapi import Header, HTTPException, Request

from .appts import ApptLine
from .care import CareDB
from .cases import CaseLine
from .config import Settings
from .db import make_pool
from .files import FileStore, line_content_saver, make_files
from .kb.pg import SupabasePgKB
from .law import LawEngine, LawStore
from .linebot.bot import Bot
from .linebot.client import LineClient, LineConfig
from .linebot.store import Store

log = logging.getLogger("core")


class State:
    settings: Settings
    app_pool = None
    kb_pool = None
    law: LawEngine | None = None
    store: LawStore | None = None
    bot: Bot | None = None
    line: LineClient | None = None
    files: FileStore | None = None
    cases: CaseLine | None = None
    appts: ApptLine | None = None
    pool =ThreadPoolExecutor(max_workers=8, thread_name_prefix="line")
    seen: OrderedDict = OrderedDict()           # LINE 可能重送同一事件，用 webhookEventId 去重
    seen_lock = threading.Lock()


state = State()


def _openai_embedder(model: str):
    client = {}

    def embed(text: str) -> list[float]:
        if "c" not in client:
            from openai import OpenAI
            client["c"] = OpenAI(timeout=30, max_retries=1)
        return client["c"].embeddings.create(model=model, input=text).data[0].embedding
    return embed


def build(settings: Settings) -> None:
    state.settings = settings
    if not settings.internal_token:
        log.warning("沒有設定 INTERNAL_TOKEN：/internal/* 會全部拒絕")
    if settings.database_url:
        state.app_pool = make_pool(settings.database_url, "app")
        state.app_pool.open(wait=False)
    if settings.supabase_db_url:
        # 每次查知識庫兩組同時查、模型一輪最多並行 4 個工具（2026-11-29 起）；
        # 平常就留 2 條連線，兩組同時查時不必臨時新開（新開一條到 Supabase 要 1 秒以上）
        state.kb_pool = make_pool(settings.supabase_db_url, "kb", min_size=2, max_size=8)
        state.kb_pool.open(wait=False)
    if state.app_pool and state.kb_pool:
        kb = SupabasePgKB(state.kb_pool, _openai_embedder(settings.embed_model), settings.embed_model, settings.kb_hybrid)
        state.store = LawStore(state.app_pool)
        state.law = LawEngine(settings, kb, CareDB(state.app_pool), state.store)
    state.files = make_files(settings.storage_bucket, settings.gcs_service_account, settings.local_files_dir)
    if state.app_pool:
        if not (settings.line_secret and (settings.line_token or settings.line_dry_run)):
            log.warning("沒有設定 LINE_CHANNEL_SECRET／LINE_CHANNEL_ACCESS_TOKEN：LINE Bot 停用")
        else:
            state.line = LineClient(LineConfig(settings.line_secret, settings.line_token, settings.liff_id,
                                               settings.line_dry_run))
            saver = line_content_saver(state.line, state.files) if state.files else None
            state.bot = Bot(Store(state.app_pool), CareDB(state.app_pool), state.line, save_content=saver)
        state.cases = CaseLine(state.app_pool, state.line)
        state.appts = ApptLine(state.app_pool, state.line, state.cases, settings.reminders_enabled)


def require_internal(x_internal_token: str = Header(default="")) -> None:
    token = state.settings.internal_token
    if not token or not hmac.compare_digest(x_internal_token, token):
        raise HTTPException(status_code=404, detail="Not Found")


def require_law() -> LawEngine:
    if not state.law:
        raise HTTPException(status_code=503, detail="法規查詢尚未設定（需要 DATABASE_URL 與 SUPABASE_DB_URL）")
    return state.law


def _check(pool, sql: str) -> dict:
    if pool is None:
        return {"ok": False, "error": "未設定"}
    try:
        with pool.connection(timeout=5) as conn:
            conn.execute(sql).fetchone()
        return {"ok": True}
    except Exception as e:          # 健康檢查只回報狀態，不往外丟
        log.warning("健康檢查失敗：%s", str(e)[:200])
        return {"ok": False, "error": type(e).__name__}


def require_care() -> CareDB:
    if not state.app_pool:
        raise HTTPException(503, "資料庫尚未設定")
    return CareDB(state.app_pool)


def require_bot() -> Bot:
    if not state.bot:
        raise HTTPException(503, "LINE 功能尚未設定")
    return state.bot


def require_cases() -> CaseLine:
    if not state.cases:
        raise HTTPException(503, "資料庫尚未設定")
    return state.cases


def require_appts() -> ApptLine:
    if not state.appts:
        raise HTTPException(503, "資料庫尚未設定")
    return state.appts


async def _json_dict(request: Request) -> dict:
    """同舊系統 crm_server.body()：不是 JSON → 400「格式錯誤」；不是物件 → 當成 {}。"""
    try:
        data = await request.json()
    except ValueError:
        raise HTTPException(400, "格式錯誤")
    return data if isinstance(data, dict) else {}
