"""訪談行程：LINE 通知、提醒排程、月曆的假日、gateway 工作規則要的設定。"""
import logging
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from ..appts import NoticeError, work_settings
from ..linebot.store import Store
from ..deps import (require_appts, require_internal)

log = logging.getLogger("core")
router = APIRouter()


class NoticeRequest(BaseModel):
    kind: str
    staff_id: int


@router.post("/internal/appointments/{appt_id}/notice", dependencies=[Depends(require_internal)])
async def appt_notice(appt_id: int, b: NoticeRequest) -> dict:
    try:
        return await run_in_threadpool(require_appts().send_notice, appt_id, b.kind, b.staff_id)
    except NoticeError as e:
        raise HTTPException(e.status, e.detail)


class ReminderRun(BaseModel):
    at: datetime | None = None      # 只給新舊比對測試指定時間；排程呼叫不帶


@router.post("/internal/reminders/run", dependencies=[Depends(require_internal)])
async def reminders_run(b: ReminderRun | None = None) -> dict:
    r = await run_in_threadpool(require_appts().run_reminders, b.at if b else None)
    if r.get("sent"):
        log.info("訪談提醒：送出 %s 則", r["sent"])
    return r


@router.get("/internal/calendar/days", dependencies=[Depends(require_internal)])
async def calendar_days() -> dict:
    """月曆標示的國定假日、補班日 {日期: 名稱}（設定沒存就用預設，同舊系統 holiday_map／makeup_map）。"""
    s = await run_in_threadpool(Store(require_appts().pool).settings)
    hn, mn = s.get("holiday_names") or {}, s.get("makeup_names") or {}
    return {"holidays": {d: hn.get(d, "國定假日") for d in (s.get("holidays") or [])},
            "makeup_days": {d: mn.get(d, "補班") for d in (s.get("makeup_days") or [])}}


@router.get("/internal/settings/work", dependencies=[Depends(require_internal)])
async def settings_work() -> dict:
    """gateway 的工作規則要的設定（國定假日、補班日、期限參數、推播開關與時間）。"""
    return await run_in_threadpool(work_settings, Store(require_appts().pool))
