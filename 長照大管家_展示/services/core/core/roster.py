"""照管名冊（政府照管系統匯出的 Excel）：讀檔、資料清理、身分證字號加密與雜湊、產生 Excel。

2026-11-29 使用者要求（新系統新增，舊系統沒有）。名冊欄位：姓名、主責個管師、出生日期（民國，例 057/03/11）、身分證字號。
這裡只處理檔案與資料清理；比對、套用、權限、稽核在 gateway（apps/gateway/src/routes/roster.ts）。

身分證字號：明文只在這個模組的記憶體裡出現。
- id_hash：比對用（HMAC-SHA256），同一個字號永遠得到同一個值。
- id_enc：加密後的內容（AES-256-GCM，每次隨機 nonce），只有匯出 Excel 時在這裡解開。
- id_mask：畫面上顯示用（前 2 碼＋後 2 碼）。
兩把金鑰都由環境變數 ID_SECRET_KEY（base64 的 32 bytes）導出；沒有設定就不能使用這個功能。
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import io
import os
import re
import unicodedata
from dataclasses import dataclass, field
from datetime import date, datetime
from html.parser import HTMLParser

MAX_BYTES = 10_000_000
MAX_ROWS = 5000

# 欄名（清理後比對）：照管系統實際是「姓名、主責個管師、出生日期、身分證字號」，其他寫法也認得
COLUMNS = {
    "name": ("姓名", "個案姓名", "長者姓名", "案主姓名"),
    "owner": ("主責個管師", "個管師", "主責人員", "主責個案管理師", "個案管理師"),
    "birth": ("出生日期", "出生年月日", "生日"),
    "id": ("身分證字號", "身分證統一編號", "身分證號", "身分證", "統一證號"),
}
COLUMN_LABEL = {"name": "姓名", "owner": "主責個管師", "birth": "出生日期", "id": "身分證字號"}


class RosterError(Exception):
    """整份檔案不能用（格式不對、找不到欄位）。"""


# ---------------- 身分證字號 ----------------
class IdCrypto:
    def __init__(self, secret_b64: str):
        try:
            master = base64.b64decode(secret_b64, validate=True)
        except Exception as e:
            raise ValueError("ID_SECRET_KEY 不是 base64") from e
        if len(master) != 32:
            raise ValueError("ID_SECRET_KEY 要是 32 bytes")
        self._enc = hmac.new(master, b"daguanjia-id-enc-v1", hashlib.sha256).digest()
        self._mac = hmac.new(master, b"daguanjia-id-hash-v1", hashlib.sha256).digest()

    def hash(self, pid: str) -> str:
        return hmac.new(self._mac, pid.encode(), hashlib.sha256).hexdigest()

    def encrypt(self, pid: str) -> str:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        nonce = os.urandom(12)
        return "v1:" + base64.b64encode(nonce + AESGCM(self._enc).encrypt(nonce, pid.encode(), b"id")).decode()

    def decrypt(self, token: str) -> str:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        if not token.startswith("v1:"):
            raise ValueError("格式不正確")
        raw = base64.b64decode(token[3:])
        return AESGCM(self._enc).decrypt(raw[:12], raw[12:], b"id").decode()


def mask_id(pid: str) -> str:
    return pid[:2] + "*" * (len(pid) - 4) + pid[-2:] if len(pid) >= 6 else "*" * len(pid)


# 英文字母對應的兩位數（內政部規則）
_LETTER = dict(zip("ABCDEFGHJKLMNPQRSTUVXYWZIO", range(10, 36)))
_WEIGHTS = (8, 7, 6, 5, 4, 3, 2, 1)


def check_id(pid: str) -> str | None:
    """檢查身分證字號（含新式、舊式居留證）；正確回傳 None，否則回傳問題說明。"""
    if not re.fullmatch(r"[A-Z][A-Z0-9]\d{8}", pid):
        return "身分證字號格式不正確（應為 1 個英文字母＋9 碼）"
    first = _LETTER[pid[0]]
    if pid[1].isdigit():
        if pid[1] not in "1289":
            return "身分證字號第 2 碼不正確"
        second = int(pid[1])
    elif pid[1] in "ABCD":                       # 舊式居留證：第 2 碼是英文字母，取對應數字的個位數
        second = _LETTER[pid[1]] % 10
    else:
        return "身分證字號第 2 碼不正確"
    s = first // 10 + (first % 10) * 9 + second * 8 + sum(int(d) * w for d, w in zip(pid[2:9], _WEIGHTS[1:])) + int(pid[9])
    return None if s % 10 == 0 else "身分證字號檢查碼不正確（可能打錯一碼）"


# ---------------- 文字清理 ----------------
_ZW = re.compile(r"[​-‏⁠﻿­]")
_CJK = r"㐀-鿿豈-﫿"


def clean_text(v) -> str:
    """全形轉半形（NFKC）、去掉看不見的字元、前後空白，連續空白縮成一個。"""
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    s = unicodedata.normalize("NFKC", str(v))
    s = _ZW.sub("", s).replace("　", " ")
    return re.sub(r"\s+", " ", s).strip()


def clean_name(v) -> str:
    """姓名：中文字之間的空白拿掉（「王 小 明」→「王小明」），英文名保留單一空白。"""
    s = clean_text(v)
    return re.sub(rf"(?<=[{_CJK}]) (?=[{_CJK}])", "", s)


def name_key(s: str) -> str:
    """比對用：去掉所有空白、英文不分大小寫。"""
    return re.sub(r"\s", "", s).lower()


def _header_key(v) -> str:
    return re.sub(r"[\s:：*＊()（）]", "", clean_text(v))


# ---------------- 日期 ----------------
def parse_birth(v, today: date) -> tuple[str | None, str | None]:
    """出生日期 → (YYYY-MM-DD, 問題)。民國：057/03/11、57/3/11、57.03.11、57-3-11、0570311、民國57年3月11日；
    也接受西元 1968/03/11 與 Excel 的日期格。"""
    if v is None or (isinstance(v, str) and not v.strip()):
        return None, "沒有出生日期"
    if isinstance(v, datetime):
        v = v.date()
    if isinstance(v, date):
        y, m, d = v.year, v.month, v.day
    else:
        s = clean_text(v).replace("民國", "").replace(" ", "")
        if mt := re.fullmatch(r"(\d{4})[/.\-年](\d{1,2})[/.\-月](\d{1,2})日?", s):
            y, m, d = (int(x) for x in mt.groups())
        elif mt := re.fullmatch(r"(\d{1,3})[/.\-年](\d{1,2})[/.\-月](\d{1,2})日?", s):
            y, m, d = int(mt[1]) + 1911, int(mt[2]), int(mt[3])
        elif re.fullmatch(r"\d{6,7}", s):         # 0570311、570311（民國年 2～3 碼＋月日各 2 碼）
            s = s.zfill(7)
            y, m, d = int(s[:3]) + 1911, int(s[3:5]), int(s[5:7])
        elif re.fullmatch(r"\d{8}", s) and s[:2] in ("19", "20"):   # 19680311
            y, m, d = int(s[:4]), int(s[4:6]), int(s[6:8])
        else:
            return None, f"出生日期看不懂（{clean_text(v)[:20]}）"
    try:
        b = date(y, m, d)
    except ValueError:
        return None, f"出生日期不存在（{clean_text(v)[:20]}）"
    if b.year < 1900 or b > today:
        return None, f"出生日期不合理（{clean_text(v)[:20]}）"
    return b.isoformat(), None


def roc(iso: str | None) -> str:
    """YYYY-MM-DD → 民國 057/03/11（照管系統的寫法）。"""
    if not iso:
        return ""
    y, m, d = (int(x) for x in iso.split("-"))
    return f"{y - 1911:03d}/{m:02d}/{d:02d}"


# ---------------- 讀檔 ----------------
class _Tables(HTMLParser):
    """有些系統匯出的 .xls 其實是 HTML 表格。"""

    def __init__(self):
        super().__init__()
        self.rows: list[list[str]] = []
        self._row: list[str] | None = None
        self._cell: list[str] | None = None

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self._row = []
        elif tag in ("td", "th") and self._row is not None:
            self._cell = []
        elif tag == "br" and self._cell is not None:
            self._cell.append(" ")

    def handle_endtag(self, tag):
        if tag in ("td", "th") and self._row is not None and self._cell is not None:
            self._row.append("".join(self._cell))
            self._cell = None
        elif tag == "tr" and self._row is not None:
            self.rows.append(self._row)
            self._row = None

    def handle_data(self, data):
        if self._cell is not None:
            self._cell.append(data)


def read_rows(data: bytes) -> list[list]:
    """回傳第一個工作表的所有列（原始值）。"""
    if len(data) > MAX_BYTES:
        raise RosterError("檔案超過 10 MB")
    if data[:2] == b"PK":
        import openpyxl
        try:
            wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        except Exception as e:
            raise RosterError("Excel 檔打不開（檔案可能損壞或有密碼）") from e
        ws = wb.worksheets[0]
        rows = [list(r) for r in ws.iter_rows(values_only=True)]
        wb.close()
        return rows
    if data[:8] == bytes.fromhex("D0CF11E0A1B11AE1"):
        import xlrd
        try:
            book = xlrd.open_workbook(file_contents=data)
        except Exception as e:
            raise RosterError("Excel 檔打不開（檔案可能損壞或有密碼）") from e
        sh = book.sheet_by_index(0)
        out = []
        for i in range(sh.nrows):
            row = []
            for c in sh.row(i):
                if c.ctype == xlrd.XL_CELL_DATE:
                    row.append(xlrd.xldate.xldate_as_datetime(c.value, book.datemode))
                else:
                    row.append(c.value)
            out.append(row)
        return out
    head = data[:2048].lstrip(b"\xef\xbb\xbf").lstrip().lower()
    if head.startswith(b"<") or b"<table" in head:
        for enc in ("utf-8", "big5", "cp950"):
            try:
                text = data.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        else:
            raise RosterError("檔案的文字編碼看不懂")
        p = _Tables()
        p.feed(text)
        return p.rows
    raise RosterError("不是 Excel 檔（.xlsx 或 .xls）")


def find_columns(rows: list[list]) -> tuple[int, dict[str, int]]:
    """在前 15 列找表頭。回傳（表頭在第幾列，從 0 起；{欄位: 第幾欄}）。"""
    alias = {_header_key(a): k for k, names in COLUMNS.items() for a in names}
    for i, row in enumerate(rows[:15]):
        cols: dict[str, int] = {}
        for j, v in enumerate(row):
            k = alias.get(_header_key(v))
            if k and k not in cols:
                cols[k] = j
        if "name" in cols and ("birth" in cols or "id" in cols):
            return i, cols
    raise RosterError("找不到表頭（第一列要有「姓名、主責個管師、出生日期、身分證字號」）")


# ---------------- 清理 ----------------
@dataclass
class Row:
    row: int                       # Excel 的列號（從 1 起，方便對照原檔）
    name: str = ""
    owner_text: str = ""
    owner_id: int | None = None
    birth: str | None = None
    id_hash: str | None = None
    id_enc: str | None = None
    id_mask: str = ""
    errors: list[str] = field(default_factory=list)     # 有錯誤的列不能匯入
    warnings: list[str] = field(default_factory=list)   # 有提醒的列可以匯入，但那一欄不改

    def as_dict(self) -> dict:
        return {k: getattr(self, k) for k in ("row", "name", "owner_text", "owner_id", "birth", "id_hash", "id_enc",
                                               "id_mask", "errors", "warnings")}


def clean(rows: list[list], staff: list[dict], crypto: IdCrypto, today: date) -> dict:
    """資料清理：回傳每一列清理後的內容與問題，以及統計。staff：[{id, display_name, active}]。"""
    hi, cols = find_columns(rows)
    missing = [COLUMN_LABEL[k] for k in COLUMN_LABEL if k not in cols]
    by_name: dict[str, list[dict]] = {}
    for s in staff:
        if s.get("active", True):
            by_name.setdefault(name_key(clean_name(s["display_name"])), []).append(s)
    header = {k: _header_key(rows[hi][j]) for k, j in cols.items()}

    out: list[Row] = []
    skipped = {"blank": 0, "header": 0, "duplicate": 0}
    seen_rows: dict[tuple, int] = {}
    seen_ids: dict[str, int] = {}
    seen_nb: dict[tuple, int] = {}
    body = rows[hi + 1:]
    if len(body) > MAX_ROWS:
        raise RosterError(f"資料超過 {MAX_ROWS} 列")
    for i, raw in enumerate(body, start=hi + 2):
        cell = lambda k: raw[cols[k]] if k in cols and cols[k] < len(raw) else None  # noqa: E731
        vals = {k: cell(k) for k in cols}
        if all(clean_text(v) == "" for v in vals.values()):
            skipped["blank"] += 1
            continue
        if all(_header_key(vals[k]) == header[k] for k in cols):      # 重複出現的表頭（分頁匯出常見）
            skipped["header"] += 1
            continue
        r = Row(row=i)
        r.name = clean_name(vals.get("name"))
        if not r.name:
            r.errors.append("沒有姓名")
        elif len(r.name) > 30:
            r.errors.append("姓名超過 30 字")

        if "birth" in cols:
            r.birth, p = parse_birth(vals["birth"], today)
            if p:
                r.errors.append(p)

        pid = clean_text(vals.get("id")).replace(" ", "").replace("-", "").upper() if "id" in cols else ""
        if pid:
            p = check_id(pid)
            if p:
                r.errors.append(p)
            else:
                r.id_hash, r.id_enc, r.id_mask = crypto.hash(pid), crypto.encrypt(pid), mask_id(pid)
        elif "id" in cols:
            r.warnings.append("沒有身分證字號（改用姓名＋出生日期比對）")

        if "owner" in cols:
            r.owner_text = clean_name(vals.get("owner"))
            if not r.owner_text:
                r.warnings.append("沒有主責個管師")
            else:
                hit = by_name.get(name_key(r.owner_text), [])
                if len(hit) == 1:
                    r.owner_id = int(hit[0]["id"])
                elif not hit:
                    r.warnings.append(f"平台找不到個管師「{r.owner_text}」（負責人員不改）")
                else:
                    r.warnings.append(f"平台有 {len(hit)} 位叫「{r.owner_text}」的人員（負責人員不改）")

        sig = (name_key(r.name), r.birth, r.id_hash, r.owner_text)
        if sig in seen_rows:                     # 整列一樣：重複貼上，略過
            skipped["duplicate"] += 1
            continue
        seen_rows[sig] = i
        if r.id_hash:
            if r.id_hash in seen_ids:
                r.errors.append(f"身分證字號和第 {seen_ids[r.id_hash]} 列重複")
            else:
                seen_ids[r.id_hash] = i
        if r.name and r.birth:
            nb = (name_key(r.name), r.birth)
            if nb in seen_nb and not r.id_hash:
                r.warnings.append(f"姓名、出生日期和第 {seen_nb[nb]} 列相同")
            seen_nb.setdefault(nb, i)
        out.append(r)

    return {
        "columns": {COLUMN_LABEL[k]: header[k] for k in cols},
        "missing": missing,
        "rows": [r.as_dict() for r in out],
        "summary": {
            "rows": len(out),
            "ok": sum(1 for r in out if not r.errors and not r.warnings),
            "warning": sum(1 for r in out if not r.errors and r.warnings),
            "error": sum(1 for r in out if r.errors),
            "skipped_blank": skipped["blank"],
            "skipped_header": skipped["header"],
            "skipped_duplicate": skipped["duplicate"],
        },
    }


# ---------------- 產生 Excel ----------------
def build_xlsx(sheets: list[dict], crypto: IdCrypto | None) -> bytes:
    """sheets：[{name, header: [...], rows: [[...]], widths?: [...]}]。
    格子是 {"id_enc": "..."} 時解開成身分證字號（匯出用）；其他都當文字寫入（避免 Excel 把 057/03/11 改成日期）。"""
    import openpyxl
    from openpyxl.styles import Font, PatternFill
    wb = openpyxl.Workbook()
    wb.remove(wb.active)
    for sh in sheets:
        ws = wb.create_sheet(str(sh["name"])[:31])
        ws.append([str(h) for h in sh["header"]])
        for c in ws[1]:
            c.font = Font(bold=True)
            c.fill = PatternFill("solid", fgColor="E8EEF1")
        for row in sh["rows"]:
            vals = []
            for v in row:
                if isinstance(v, dict) and "id_enc" in v:
                    if crypto is None:
                        raise RosterError("沒有設定 ID_SECRET_KEY")
                    v = crypto.decrypt(v["id_enc"]) if v["id_enc"] else ""
                vals.append("" if v is None else str(v))
            ws.append(vals)
        for row in ws.iter_rows(min_row=2):
            for c in row:
                c.number_format = "@"
        for j, w in enumerate(sh.get("widths") or [], start=1):
            ws.column_dimensions[openpyxl.utils.get_column_letter(j)].width = w
        ws.freeze_panes = "A2"
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()
