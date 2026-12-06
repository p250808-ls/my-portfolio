"""後台管理：系統設定、通訊錄、虛擬測試資料。"""
import logging

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from .. import admin, contacts, demo_data
from ..deps import (_json_dict, require_appts, require_internal,
                    state)

log = logging.getLogger("core")
router = APIRouter()


def _storage_usage() -> dict:
    if not state.files:
        return {"files": 0, "bytes": 0}
    try:
        return state.files.usage()
    except Exception as e:          # 只是顯示用，讀不到不影響設定頁
        log.warning("讀取儲存空間用量失敗：%s", type(e).__name__)
        return {"files": None, "bytes": None}


@router.get("/internal/admin/settings", dependencies=[Depends(require_internal)])
async def admin_settings() -> dict:
    """系統設定頁（同舊系統 GET /api/settings）：設定值＋儲存空間＋保存天數範圍＋期限參數說明。"""
    pool = require_appts().pool
    s = await run_in_threadpool(admin.get_settings, pool)
    s["storage"] = await run_in_threadpool(_storage_usage)
    s["keep_ranges"] = {"files": admin.KEEP_FILES_RANGE, "text": admin.KEEP_TEXT_RANGE}
    s["work_params_def"] = await run_in_threadpool(admin.work_params, pool)
    s["capacity_def"] = await run_in_threadpool(admin.capacity_params, pool)   # 新系統新增（docs/14）
    s.update(await run_in_threadpool(admin.job_states, pool))   # retention_last、holiday_import（app.job_state）
    return s


@router.post("/internal/admin/settings", dependencies=[Depends(require_internal)])
async def admin_settings_save(request: Request) -> dict:
    """儲存設定（同舊系統 save_settings；錯誤訊息原樣回給 gateway）。"""
    values = await _json_dict(request)
    try:
        return await run_in_threadpool(admin.save_settings, require_appts().pool, values)
    except (ValueError, TypeError) as e:
        raise HTTPException(400, str(e))


@router.get("/internal/contacts", dependencies=[Depends(require_internal)])
async def contacts_list(sample: bool = False) -> dict:
    """通訊錄（同舊系統 GET /api/contacts）；sample=1：展示帳號看的虛構範例名單。"""
    if sample:
        return await run_in_threadpool(contacts.sample_contacts)
    pool = require_appts().pool
    return {"contacts": await run_in_threadpool(contacts.list_contacts, pool),
            "units": await run_in_threadpool(contacts.contact_units, pool)}


@router.post("/internal/contacts/edit", dependencies=[Depends(require_internal)])
async def contacts_edit(request: Request) -> dict:
    """通訊錄的新增、修改、刪除、匯入（同舊系統 POST /api/contacts）。回傳結果與 gateway 要寫的稽核。"""
    b = await _json_dict(request)
    try:
        result, audit = await run_in_threadpool(contacts.edit, require_appts().pool, b)
    except LookupError as e:
        raise HTTPException(404, str(e))
    except (ValueError, TypeError) as e:
        raise HTTPException(400, str(e))
    return {"result": result, "audit": audit}


@router.get("/internal/demo_data", dependencies=[Depends(require_internal)])
async def demo_counts() -> dict:
    return await run_in_threadpool(demo_data.counts, require_appts().pool)


class DemoAction(BaseModel):
    action: str = ""


@router.post("/internal/demo_data", dependencies=[Depends(require_internal)])
async def demo_make(b: DemoAction) -> dict:
    """產生或刪除虛擬測試資料（同舊系統 POST /api/demo_data；權限與稽核在 gateway）。"""
    pool = require_appts().pool
    if b.action == "create":
        r = await run_in_threadpool(demo_data.create, pool)
    elif b.action == "delete":
        r = await run_in_threadpool(demo_data.delete, pool)
    else:
        raise HTTPException(400, "不明的動作")
    log.info("虛擬測試資料：%s %s", b.action, r)
    return {"result": r, "counts": await run_in_threadpool(demo_data.counts, pool)}
