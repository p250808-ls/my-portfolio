"""照管名冊：讀檔＋資料清理、產生 Excel（gateway 已檢查管理員權限；比對、套用、稽核在 gateway）。"""
import base64
import binascii
from datetime import date

from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from ..deps import require_internal, state
from ..roster import IdCrypto, RosterError, build_xlsx, clean, read_rows

router = APIRouter()


def _crypto() -> IdCrypto:
    key = getattr(state.settings, "id_secret_key", "") if hasattr(state, "settings") else ""
    if not key:
        raise HTTPException(503, "尚未設定身分證金鑰（core 的 ID_SECRET_KEY），請管理員設定後再使用")
    try:
        return IdCrypto(key)
    except ValueError as e:
        raise HTTPException(503, f"身分證金鑰設定不正確：{e}")


class StaffItem(BaseModel):
    id: int
    display_name: str
    active: bool = True


class ParseReq(BaseModel):
    file_b64: str = Field(max_length=14_000_000)
    staff: list[StaffItem] = []
    today: date


@router.post("/internal/roster/parse", dependencies=[Depends(require_internal)])
async def roster_parse(b: ParseReq) -> dict:
    crypto = _crypto()
    try:
        data = base64.b64decode(b.file_b64, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(400, "檔案格式錯誤")

    def work():
        return clean(read_rows(data), [s.model_dump() for s in b.staff], crypto, b.today)
    try:
        return await run_in_threadpool(work)
    except RosterError as e:
        raise HTTPException(400, str(e))


class Sheet(BaseModel):
    name: str
    header: list[str]
    rows: list[list]
    widths: list[float] = []


class XlsxReq(BaseModel):
    sheets: list[Sheet] = Field(min_length=1, max_length=10)


@router.post("/internal/roster/xlsx", dependencies=[Depends(require_internal)])
async def roster_xlsx(b: XlsxReq) -> Response:
    need = any(isinstance(v, dict) for s in b.sheets for r in s.rows for v in r)
    crypto = _crypto() if need else None
    try:
        data = await run_in_threadpool(build_xlsx, [s.model_dump() for s in b.sheets], crypto)
    except RosterError as e:
        raise HTTPException(503, str(e))
    except ValueError:
        raise HTTPException(500, "身分證字號解不開（金鑰可能換過）")
    return Response(data, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
