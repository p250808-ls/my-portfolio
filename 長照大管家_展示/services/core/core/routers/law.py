"""法規查詢（gateway 已驗證身分，staff_id 由 gateway 帶入）。"""
import logging

from fastapi import APIRouter, Depends, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from ..law import LawQuota
from ..deps import (require_internal,
                    require_law)

log = logging.getLogger("core")
router = APIRouter()


class LawRequest(BaseModel):
    staff_id: int
    question: str | None = None
    thread_id: int | None = None
    mode: str = "ask"
    std: str | None = None
    reuse_id: int | None = None
    flag_id: int | None = None
    via: str = Field(default="crm", pattern="^(crm|line)$")


@router.post("/internal/law/query", dependencies=[Depends(require_internal)])
async def law_query(b: LawRequest) -> dict:
    law = require_law()
    mode = b.mode if b.mode in ("ask", "fresh", "reuse", "flag") else "ask"
    if mode == "flag" and not b.flag_id:
        raise HTTPException(400, "格式錯誤")
    try:
        r = await run_in_threadpool(law.query, b.staff_id, b.question, b.thread_id, mode, b.std, b.reuse_id,
                                    b.via, b.flag_id)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except LookupError as e:
        raise HTTPException(404, str(e))
    except LawQuota as e:
        raise HTTPException(429, str(e))
    except Exception:
        log.exception("法規查詢失敗")
        raise HTTPException(502, "查詢暫時失敗，請稍後再試")
    return {**r, "left": await run_in_threadpool(law.store.quota_left, b.staff_id)}


@router.get("/internal/law/list", dependencies=[Depends(require_internal)])
async def law_list(staff_id: int) -> dict:
    law = require_law()
    return {"queries": await run_in_threadpool(law.store.list, staff_id),
            "left": await run_in_threadpool(law.store.quota_left, staff_id)}


class LawDelete(BaseModel):
    staff_id: int
    id: int


@router.post("/internal/law/delete", dependencies=[Depends(require_internal)])
async def law_delete(b: LawDelete) -> dict:
    law = require_law()
    try:
        n = await run_in_threadpool(law.store.delete_thread, b.staff_id, b.id)
    except LookupError as e:
        raise HTTPException(404, str(e))
    return {"ok": True, "deleted": n}
