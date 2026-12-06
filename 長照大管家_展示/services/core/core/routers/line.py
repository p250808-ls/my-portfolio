"""LINE：webhook 事件、後台個案對話的回覆與已讀、用量、圖文選單切換、工作預警推播。"""
import logging

from fastapi import APIRouter, Depends, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from ..appts import NoticeError, push_texts
from ..cases import ReplyError
from ..deps import (require_appts, require_cases, require_internal,
                    state)

log = logging.getLogger("core")
router = APIRouter()


class LineEvents(BaseModel):
    events: list[dict] = []


def _fresh(event_id: str | None) -> bool:
    if not event_id:
        return True
    with state.seen_lock:
        if event_id in state.seen:
            return False
        state.seen[event_id] = True
        while len(state.seen) > 2000:
            state.seen.popitem(last=False)
    return True


def _handle_safely(ev: dict) -> None:
    try:
        state.bot.handle(ev)
    except Exception:
        log.exception("處理 LINE 事件失敗")


@router.post("/internal/line/events", dependencies=[Depends(require_internal)])
def line_events(b: LineEvents) -> dict:
    """立刻回應，事件放到背景依序處理（同一個人的訊息由 Bot 內的鎖保證順序）。"""
    if not state.bot:
        raise HTTPException(503, "LINE Bot 尚未設定")
    n = 0
    for ev in b.events:
        if _fresh(ev.get("webhookEventId")):
            state.pool.submit(_handle_safely, ev)
            n += 1
    return {"ok": True, "queued": n}


class ReplyRequest(BaseModel):
    staff_id: int
    text: str = ""
    allow_push: bool = False


@router.post("/internal/cases/{case_id}/reply", dependencies=[Depends(require_internal)])
async def case_reply(case_id: int, b: ReplyRequest) -> dict:
    try:
        return await run_in_threadpool(require_cases().reply, case_id, b.staff_id, b.text, b.allow_push)
    except ReplyError as e:
        raise HTTPException(e.status, str(e))


@router.post("/internal/cases/{case_id}/mark_read", dependencies=[Depends(require_internal)])
async def case_mark_read(case_id: int) -> dict:
    return await run_in_threadpool(require_cases().mark_read, case_id)


@router.get("/internal/line/quota", dependencies=[Depends(require_internal)])
async def line_quota() -> dict:
    return await run_in_threadpool(require_cases().quota)


class StaffMenu(BaseModel):
    line_user_id: str = ""
    on: bool


@router.post("/internal/line/staff_menu", dependencies=[Depends(require_internal)])
async def line_staff_menu(b: StaffMenu) -> dict:
    """切換某個 LINE 帳號的圖文選單（個管師版／家屬版）；失敗不影響其他設定，只回傳提示文字（同舊系統 switch_menu）。"""
    if not b.line_user_id:
        return {"menu": ""}
    if state.line is None:
        return {"menu": "沒有設定 LINE 金鑰，圖文選單沒有切換"}
    try:
        ok = await run_in_threadpool(state.line.set_staff_menu, b.line_user_id, b.on)
    except Exception as e:          # LINE API 錯誤或網路問題
        log.warning("切換圖文選單失敗：%s", type(e).__name__)
        return {"menu": "圖文選單切換失敗，請稍後再試一次"}
    return {"menu": "" if ok else "找不到個管師版圖文選單，請先執行 python setup_richmenu.py"}


class PushText(BaseModel):
    staff_id: int
    text: str
    card: dict | None = None  # 2026-11-30 起 gateway 另送字卡內容（date、lead、sections、foot），舊格式只有 text 也接受


class PushTexts(BaseModel):
    messages: list[PushText]


@router.post("/internal/line/push_texts", dependencies=[Depends(require_internal)])
async def line_push_texts(b: PushTexts) -> dict:
    """每日工作預警（gateway 組好文字）：推給人員綁定的 LINE。"""
    a = require_appts()
    try:
        r = await run_in_threadpool(push_texts, a.pool, a.line, [m.model_dump() for m in b.messages])
    except NoticeError as e:
        raise HTTPException(e.status, e.detail)
    log.info("工作預警推播：送出 %s 則、失敗 %s、未綁定 %s", r["sent"], len(r["failed"]), len(r["unbound"]))
    return r
