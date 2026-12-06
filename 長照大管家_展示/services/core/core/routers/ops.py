"""健康檢查、管理頁「系統服務狀態」、排程工作（保存期限清理、國定假日匯入）。"""
import logging
import time

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from .. import holidays
from ..appts import push_texts
from ..linebot.store import now as store_now
from ..retention import purge_old
from ..deps import (_check, require_appts, require_internal,
                    state)

log = logging.getLogger("core")
router = APIRouter()


@router.get("/healthz")
def healthz() -> dict:
    """存活檢查（Railway 用）：服務本身活著就回 200；資料庫狀態只列出不影響狀態碼。"""
    return {"ok": True, "service": "core",
            "app_db": _check(state.app_pool, "SELECT 1 FROM app.settings LIMIT 1"),
            "kb_db": _check(state.kb_pool, "SELECT 1 FROM kb.chunks LIMIT 1")}


@router.get("/internal/ping", dependencies=[Depends(require_internal)])
def ping() -> dict:
    return {"ok": True}


@router.post("/internal/retention/run", dependencies=[Depends(require_internal)])
def retention_run() -> dict:
    """保存期限清理（Railway Cron 每天呼叫一次）。"""
    if not state.app_pool:
        raise HTTPException(503, "資料庫尚未設定")
    return purge_old(state.app_pool, state.files)


# 管理頁「系統服務狀態」（2026-11-29 使用者要求，取代「重啟服務」）：只檢查、不重啟。
# 每一項回 {ok, ms, error?}；ok 為 None 表示沒有設定（例如本機的 LINE 測試模式），不算異常。
_STARTED = time.time()


def _timed(fn) -> dict:
    t0 = time.perf_counter()
    r = fn()
    return {**r, "ms": round((time.perf_counter() - t0) * 1000)}


def _line_status() -> dict:
    line = state.line
    if line is None:
        return {"ok": None, "error": "沒有設定 LINE"}
    if line.cfg.dry_run:
        return {"ok": None, "error": "測試模式（不送出訊息）"}
    try:
        q = line._call("GET", "/message/quota/consumption")      # 真的呼叫 LINE，順便確認金鑰有效
        return {"ok": True, "used": q.get("totalUsage")}
    except Exception as e:                                       # 只回報狀態，不往外丟
        log.warning("系統服務狀態：LINE 檢查失敗：%s", str(e)[:200])
        return {"ok": False, "error": type(e).__name__}


@router.get("/internal/status", dependencies=[Depends(require_internal)])
def status() -> dict:
    return {
        "uptime_s": round(time.time() - _STARTED),
        "app_db": _timed(lambda: _check(state.app_pool, "SELECT 1 FROM app.settings LIMIT 1")),
        "kb_db": _timed(lambda: _check(state.kb_pool, "SELECT 1 FROM kb.chunks LIMIT 1")),
        "line": _timed(_line_status),
    }


@router.post("/internal/holidays/auto", dependencies=[Depends(require_internal)])
def holidays_auto() -> dict:
    """國定假日自動匯入（Railway Cron 每天呼叫；12/10 起匯入明年，規則見 core/holidays.py）。"""
    a = require_appts()
    push = (lambda msgs: push_texts(a.pool, a.line, msgs)) if a.line else None
    return holidays.auto_run(a.pool, store_now(), push=push)


class HolidayImport(BaseModel):
    year: int


@router.post("/internal/holidays/import", dependencies=[Depends(require_internal)])
def holidays_import(b: HolidayImport) -> dict:
    """管理頁「立即匯入」（gateway 已檢查是管理員）。"""
    try:
        return holidays.manual_run(require_appts().pool, b.year, store_now())
    except holidays.HolidayImportError as e:
        raise HTTPException(400, str(e))
