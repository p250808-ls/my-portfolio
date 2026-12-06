"""個案檔案原始內容。"""
import logging

from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi.concurrency import run_in_threadpool

from ..files import check_name
from ..deps import (require_internal,
                    state)

log = logging.getLogger("core")
router = APIRouter()


@router.get("/internal/files", dependencies=[Depends(require_internal)])
async def file_get(name: str) -> Response:
    """個案檔案原始內容（gateway 已檢查權限、決定 inline／attachment）。"""
    if not state.files:
        raise HTTPException(503, "檔案存放尚未設定")
    try:
        data, ctype = await run_in_threadpool(state.files.get, check_name(name))
    except ValueError:
        raise HTTPException(400, "檔名格式錯誤")
    except FileNotFoundError:
        raise HTTPException(404, "找不到檔案")
    return Response(data, media_type=ctype or "application/octet-stream")
