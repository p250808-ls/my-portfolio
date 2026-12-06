"""個案檔案的存放處（取代舊系統 Volume 上的 crm_files/）。

- 正式：Firebase Storage 的 bucket（就是 Google Cloud Storage），用 GCS JSON API＋服務帳戶金鑰存取。
  不用 Firebase Admin SDK；要搬到別的平台（S3 相容儲存等）只要另寫一個同介面的類別。
  Storage 安全規則對用戶端一律拒絕（storage.rules），服務帳戶不受規則限制。
- 本機開發／測試：LocalFiles，存在指定資料夾。

物件路徑：cases/<case_id>/<LINE 訊息 id><副檔名>（同舊系統 crm_files/<case_id>/<LINE 訊息 id><副檔名>）。
"""
from __future__ import annotations

import base64
import json
import logging
import re
import secrets
import threading
from pathlib import Path
from typing import Protocol
from urllib.parse import quote

import httpx

log = logging.getLogger("core.files")
NAME_RE = re.compile(r"^cases/\d+/[0-9A-Za-z_.-]{1,80}$")       # 只允許這個形狀，避免路徑穿越
GCS_API = "https://storage.googleapis.com"
SCOPES = ["https://www.googleapis.com/auth/devstorage.read_write"]


class FileStore(Protocol):
    def put(self, name: str, data: bytes, content_type: str) -> None: ...
    def get(self, name: str) -> tuple[bytes, str]: ...
    def delete(self, name: str) -> bool: ...         # 不存在也算成功，回傳是否真的刪到
    def usage(self) -> dict: ...                      # 系統設定頁的儲存空間：{"files": 個數, "bytes": 位元組}


def check_name(name: str) -> str:
    if not NAME_RE.match(name) or ".." in name:
        raise ValueError(f"物件路徑格式不對：{name!r}")
    return name


class LocalFiles:
    def __init__(self, root: Path):
        self.root = Path(root)

    def _path(self, name: str) -> Path:
        return self.root / check_name(name)

    def put(self, name: str, data: bytes, content_type: str) -> None:
        p = self._path(name)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        p.with_name(p.name + ".type").write_text(content_type, encoding="utf-8")

    def get(self, name: str) -> tuple[bytes, str]:
        p = self._path(name)
        if not p.is_file():
            raise FileNotFoundError(name)
        t = p.with_name(p.name + ".type")
        return p.read_bytes(), (t.read_text(encoding="utf-8") if t.is_file() else "application/octet-stream")

    def delete(self, name: str) -> bool:
        p = self._path(name)
        p.with_name(p.name + ".type").unlink(missing_ok=True)
        if p.is_file():
            p.unlink()
            return True
        return False

    def usage(self) -> dict:
        n = size = 0
        base = self.root / "cases"
        if base.exists():
            for p in base.rglob("*"):
                if p.is_file() and not p.name.endswith(".type"):
                    n += 1
                    size += p.stat().st_size
        return {"files": n, "bytes": size}


class GcsFiles:
    """Google Cloud Storage JSON API。access token 由服務帳戶金鑰換取（google-auth），快到期才重換。"""

    def __init__(self, bucket: str, service_account: dict, http: httpx.Client | None = None):
        from google.oauth2 import service_account as sa
        self.bucket = bucket
        self.creds = sa.Credentials.from_service_account_info(service_account, scopes=SCOPES)
        self.http = http or httpx.Client(timeout=60)
        self._lock = threading.Lock()

    def _headers(self) -> dict:
        with self._lock:
            if not self.creds.valid:
                from google.auth.transport.requests import Request
                self.creds.refresh(Request())
            return {"Authorization": f"Bearer {self.creds.token}"}

    def _obj(self, name: str) -> str:
        return f"{GCS_API}/storage/v1/b/{self.bucket}/o/{quote(check_name(name), safe='')}"

    def put(self, name: str, data: bytes, content_type: str) -> None:
        r = self.http.post(f"{GCS_API}/upload/storage/v1/b/{self.bucket}/o",
                           params={"uploadType": "media", "name": check_name(name)},
                           headers={**self._headers(), "Content-Type": content_type or "application/octet-stream"},
                           content=data)
        r.raise_for_status()

    def get(self, name: str) -> tuple[bytes, str]:
        r = self.http.get(self._obj(name), params={"alt": "media"}, headers=self._headers())
        if r.status_code == 404:
            raise FileNotFoundError(name)
        r.raise_for_status()
        return r.content, r.headers.get("content-type", "application/octet-stream")

    def delete(self, name: str) -> bool:
        r = self.http.delete(self._obj(name), headers=self._headers())
        if r.status_code == 404:
            return False
        r.raise_for_status()
        return True

    def usage(self) -> dict:
        n = size = 0
        token = None
        while True:
            params = {"prefix": "cases/", "fields": "items(size),nextPageToken", "maxResults": 1000}
            if token:
                params["pageToken"] = token
            r = self.http.get(f"{GCS_API}/storage/v1/b/{self.bucket}/o", params=params, headers=self._headers())
            r.raise_for_status()
            j = r.json()
            for it in j.get("items") or []:
                n += 1
                size += int(it.get("size") or 0)
            token = j.get("nextPageToken")
            if not token:
                return {"files": n, "bytes": size}


def parse_service_account(raw: str) -> dict:
    """GCS_SERVICE_ACCOUNT_JSON：金鑰 JSON 原文，或整份 JSON 的 base64（Railway 變數用 base64 比較不會被換行弄壞）。"""
    raw = raw.strip()
    if not raw.startswith("{"):
        raw = base64.b64decode(raw).decode("utf-8")
    info = json.loads(raw)
    if info.get("type") != "service_account" or "private_key" not in info:
        raise ValueError("GCS_SERVICE_ACCOUNT_JSON 不是服務帳戶金鑰")
    return info


def make_files(bucket: str, service_account: str, local_dir: str) -> FileStore | None:
    if bucket and service_account:
        info = parse_service_account(service_account)
        log.info("個案檔案存放：Storage bucket %s（服務帳戶 %s）", bucket, info.get("client_email"))
        return GcsFiles(bucket, info)
    if local_dir:
        log.info("個案檔案存放：本機資料夾（開發用）")
        return LocalFiles(Path(local_dir))
    log.warning("沒有設定 STORAGE_BUCKET＋GCS_SERVICE_ACCOUNT_JSON（或 LOCAL_FILES_DIR）：個案圖片／檔案不會保存")
    return None


# ---------- LINE 個案傳來的圖片／檔案（同舊系統 crm_save_content） ----------
MAX_BYTES = 25_000_000
EXT = {"image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "video/mp4": ".mp4",
       "audio/x-m4a": ".m4a", "application/pdf": ".pdf"}


def object_name(case_id: int, message: dict, content_type: str) -> str:
    ext = EXT.get(content_type.split(";")[0].strip(), "")
    if not ext and message.get("fileName"):
        ext = Path(message["fileName"]).suffix.lower()[:8]
    ext = re.sub(r"[^0-9a-z.]", "", ext)
    return f"cases/{int(case_id)}/{re.sub(r'[^0-9]', '', str(message['id']))}{ext or '.bin'}"


def line_content_saver(line, files: FileStore):
    """Bot 的 save_content：向 LINE 下載內容、存進 Storage，回傳物件路徑（失敗回 None，訊息照樣記錄）。"""
    def save(case_id: int, m: dict) -> str | None:
        if m.get("contentProvider", {}).get("type", "line") != "line":
            return None
        try:
            data, ctype = line.content(m["id"])
        except Exception as e:
            log.warning("下載個案檔案失敗：%s", e)
            return None
        if len(data) > MAX_BYTES:
            return None
        name = object_name(case_id, m, ctype)
        files.put(name, data, ctype.split(";")[0].strip() or "application/octet-stream")
        return name
    return save


# ---------- 問題詢問的附件（家屬在 LIFF 表單上傳；2026-11-28 使用者要求） ----------
ASK_MAX_FILES = 3
ASK_MAX_BYTES = 10_000_000
HEIC_BRANDS = (b"heic", b"heix", b"hevc", b"heim", b"heis", b"mif1", b"msf1")


def sniff(data: bytes) -> tuple[str, str, str] | None:
    """看檔頭判斷類型（不信副檔名與瀏覽器給的類型）：回傳（content type, 副檔名, 訊息種類）；不允許的回 None。
    HEIC 一般瀏覽器不能直接顯示，所以存成「檔案」（後台點了下載），不當成圖片。"""
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg", ".jpg", "image"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png", ".png", "image"
    if data[4:8] == b"ftyp" and data[8:12] in HEIC_BRANDS:
        return "image/heic", ".heic", "file"
    if data[:5] == b"%PDF-":
        return "application/pdf", ".pdf", "file"
    return None


def ask_object_name(case_id: int, ext: str) -> str:
    """問題詢問附件的物件路徑：cases/<個案>/ask-<隨機碼><副檔名>（沒有 LINE 訊息編號，改用隨機碼）。"""
    return check_name(f"cases/{int(case_id)}/ask-{secrets.token_hex(8)}{ext}")


def ask_file_label(name: str, ext: str) -> str:
    """後台顯示的檔名：只留最後一段、去掉控制字元，主檔名最多 60 字；沒有檔名就用「附件」。副檔名以實際類型為準。"""
    base = re.sub(r"[\x00-\x1f\x7f]", "", str(name or "").replace("\\", "/").split("/")[-1]).strip()
    stem = Path(base).stem.strip()[:60] if base else ""
    return (stem or "附件") + ext
