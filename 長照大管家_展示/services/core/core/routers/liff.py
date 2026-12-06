"""LIFF 與費用試算（gateway 已驗 LIFF 身分，line_user_id 由 gateway 帶入）。"""
import base64
import binascii
import logging

from fastapi import APIRouter, Depends, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from ..deps import (require_appts, require_bot, require_care, require_internal, state)
from ..files import ASK_MAX_BYTES, ASK_MAX_FILES, ask_file_label, ask_object_name, sniff

log = logging.getLogger("core")
router = APIRouter()


@router.get("/internal/calc/options", dependencies=[Depends(require_internal)])
async def calc_options() -> dict:
    return await run_in_threadpool(require_care().catalog)


class CalcRequest(BaseModel):
    level: int = 0
    identity: int = 0
    foreign: bool = False
    county: str = ""
    district: str = ""
    remote: bool = False
    items: list[dict] = []
    ef_group: int | None = None
    ef_items: list[dict] = []


@router.post("/internal/calc/estimate", dependencies=[Depends(require_internal)])
async def calc_estimate(p: CalcRequest) -> dict:
    """同舊系統 /api/calc/estimate：字串截短、項目最多 40 筆，數字全部由 CareDB 計算。"""
    args = {"level": p.level, "identity": p.identity, "foreign": p.foreign, "county": p.county[:10],
            "district": p.district[:10], "remote": p.remote, "items": p.items[:40], "ef_group": p.ef_group,
            "ef_items": p.ef_items[:40]}
    try:
        return await run_in_threadpool(require_care().calculate, **args)
    except (ValueError, TypeError) as e:
        raise HTTPException(400, f"參數錯誤：{e}")


class LiffUser(BaseModel):
    line_user_id: str = Field(pattern=r"^U[0-9a-f]{32}$")


@router.post("/internal/liff/whoami", dependencies=[Depends(require_internal)])
async def liff_whoami(b: LiffUser) -> dict:
    """LIFF 頁面的身分：綁定 LINE 的個管師回傳人員資料，其他人是家屬（不在這裡建立個案）。"""
    staff = await run_in_threadpool(require_bot().store.staff_by_line_user, b.line_user_id)
    return {"staff": staff}


@router.post("/internal/liff/asks", dependencies=[Depends(require_internal)])
async def liff_asks(b: LiffUser) -> dict:
    bot = require_bot()
    cid = await run_in_threadpool(bot.store.upsert_case, b.line_user_id)
    return {"asks": await run_in_threadpool(bot.store.list_asks, cid)}


class CalcShare(LiffUser):
    text: str


@router.post("/internal/liff/calc_share", dependencies=[Depends(require_internal)])
async def liff_calc_share(b: CalcShare) -> dict:
    """試算網頁按「確認」：暫存完整的試算條件，回傳聊天室要傳的短句（機器人收到後回明細字卡）。"""
    from ..linebot.texts import CALC_SHARE_FMT
    bot = require_bot()
    text = (b.text or "").strip()
    if not text.startswith("【長照試算結果】") or len(text) > 5000:
        raise HTTPException(400, "試算結果格式不正確")
    code = await run_in_threadpool(bot.store.calc_share_put, bot.user_key(b.line_user_id), text)
    return {"code": code, "text": CALC_SHARE_FMT.format(code=code)}


class AskFile(BaseModel):
    name: str = ""
    data: str          # base64（gateway 已檢查過大小，這裡依實際內容再檢查一次）


class AskRequest(LiffUser):
    text: str | None = None
    files: list[AskFile] = Field(default_factory=list)


def _decode_ask_files(files: list[AskFile]) -> list[tuple[bytes, tuple[str, str, str], str]]:
    """附件：解 base64、限制個數與大小、看檔頭判斷類型。回傳（內容, (content type, 副檔名, 訊息種類), 顯示檔名）。"""
    if len(files) > ASK_MAX_FILES:
        raise HTTPException(400, f"一次最多附加 {ASK_MAX_FILES} 個檔案")
    out = []
    for f in files:
        try:
            data = base64.b64decode(f.data, validate=True)
        except (binascii.Error, ValueError):
            raise HTTPException(400, "附件格式錯誤")
        if not data:
            raise HTTPException(400, "附件是空的")
        if len(data) > ASK_MAX_BYTES:
            raise HTTPException(400, f"每個附件最多 {ASK_MAX_BYTES // 1_000_000} MB")
        kind = sniff(data)
        if not kind:
            raise HTTPException(400, "只能附加照片（JPG、PNG、HEIC）或 PDF")
        out.append((data, kind, ask_file_label(f.name, kind[1])))
    return out


@router.post("/internal/liff/ask", dependencies=[Depends(require_internal)])
async def liff_ask(b: AskRequest) -> dict:
    bot = require_bot()
    files = _decode_ask_files(b.files)
    store = state.files
    if files and not store:
        raise HTTPException(503, "暫時不能附加檔案，請改在 LINE 聊天室傳送")
    cid = await run_in_threadpool(bot.store.upsert_case, b.line_user_id)
    saved: list[tuple[str, str, str]] = []

    def cleanup() -> None:          # 留言沒存成功：把已上傳的附件刪掉，不留孤兒檔
        for _, _, obj in saved:
            try:
                store.delete(obj)
            except Exception:
                log.exception("刪除未使用的附件失敗")
    try:
        for data, (ctype, ext, kind), label in files:
            obj = ask_object_name(cid, ext)
            await run_in_threadpool(store.put, obj, data, ctype)
            saved.append((kind, label, obj))
        await run_in_threadpool(bot.store.add_ask, cid, b.text, saved)
    except ValueError as e:
        await run_in_threadpool(cleanup)
        raise HTTPException(400, str(e))
    except Exception:
        await run_in_threadpool(cleanup)
        log.exception("case=%s 問題詢問附件儲存失敗", cid)
        raise HTTPException(503, "附件儲存失敗，請稍後再試")
    log.info("case=%s 問題詢問（%s 字，附件 %s 個）", cid, len(b.text or ""), len(saved))
    return {"ok": True, "asks": await run_in_threadpool(bot.store.list_asks, cid)}


@router.post("/internal/liff/schedule", dependencies=[Depends(require_internal)])
async def liff_schedule(b: LiffUser) -> dict:
    """家屬版 LIFF 行事曆：自己的行程（只能看）。和舊系統一樣，第一次開會建立個案。"""
    bot = require_bot()
    cid = await run_in_threadpool(bot.store.upsert_case, b.line_user_id)
    return {"appointments": await run_in_threadpool(require_appts().user_appointments, cid)}
