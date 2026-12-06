"""通訊錄（⑦）：機構同仁與外部單位（照管中心、A 單位、服務單位、醫院…）的聯絡窗口，用「單位」區分。

**移植自舊專案 crm_store.py 的 CONTACT_FIELDS、_clean_contact、list_contacts、contact_units、save_contact、delete_contacts、
delete_contact、IMPORT_COLS、HEADER_NAMES、_cell、_fix_phone、_split_rows、preview_contacts、_rows_to_contacts、read_xlsx、
read_csv、import_contacts、file_rows、text_rows，與 crm_server.py 的 POST /api/contacts 分支**（2026-11-27 版），
規則與錯誤訊息原樣保留；SQLite 換成 Postgres。gateway 負責權限（管理員才能改）、展示帳號與稽核。
"""
import base64
import binascii
import csv
import io
import re
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from psycopg_pool import ConnectionPool

TZ = ZoneInfo("Asia/Taipei")
CONTACT_FIELDS = {"name": 30, "unit": 40, "title": 40, "phone": 30, "ext": 10, "mobile": 20, "note": 100}
PHONE_RE = re.compile(r"^[0-9+()\- #]*$")
IMPORT_COLS = ("unit", "name", "title", "phone", "ext", "mobile", "note")
# 標題列的欄名 → 欄位（有標題列就照標題對應，欄位順序可以不同；沒有標題列就照 IMPORT_COLS 的順序）
HEADER_NAMES = {"單位": "unit", "機構": "unit", "姓名": "name", "名字": "name", "職稱": "title", "職稱／負責": "title",
                "職稱/負責": "title", "負責": "title", "電話": "phone", "市話": "phone", "分機": "ext", "手機": "mobile",
                "行動電話": "mobile", "備註": "note"}
IMPORT_MAX = 1000
SAMPLE_CSV = Path(__file__).parent / "data" / "通訊錄匯入範例.csv"
COLS = "id::int AS id, name, unit, title, phone, ext, mobile, note"
ISO = "to_char(updated_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD\"T\"HH24:MI:SS') AS updated_at"

# 測試（新舊比對）可以換掉時間
clock = {"now": lambda: datetime.now(TZ)}


def now() -> datetime:
    return clock["now"]().replace(microsecond=0)


def _clean_contact(d: dict) -> dict:
    out = {}
    for k, n in CONTACT_FIELDS.items():
        v = re.sub(r"\s+", " ", str(d.get(k) or "")).strip()
        if len(v) > n:
            raise ValueError(f"「{v[:10]}…」太長（最多 {n} 字）")
        out[k] = v
    if not out["name"]:
        raise ValueError("請輸入姓名")
    for k, label in (("phone", "電話"), ("mobile", "手機")):
        if not PHONE_RE.fullmatch(out[k]):
            raise ValueError(f"{label}只能有數字、+、-、括號與空白")
    out["ext"] = out["ext"].lstrip("#")
    if not out["ext"].isdigit() and out["ext"]:
        raise ValueError("分機只能有數字")
    return out


def list_contacts(pool: ConnectionPool) -> list:
    with pool.connection() as c:
        return list(c.execute(f"SELECT {COLS}, {ISO} FROM app.contacts "
                              "ORDER BY unit = '', unit COLLATE \"C\", name COLLATE \"C\", id"))


def contact_units(pool: ConnectionPool) -> list:
    with pool.connection() as c:
        return [r["unit"] for r in c.execute(
            "SELECT DISTINCT unit COLLATE \"C\" AS unit FROM app.contacts WHERE unit <> '' ORDER BY 1")]


def save_contact(pool: ConnectionPool, d: dict, contact_id=None) -> int:
    v, t = _clean_contact(d), now()
    with pool.connection() as c:
        if contact_id:
            n = c.execute(f"UPDATE app.contacts SET {', '.join(k + ' = %s' for k in v)}, updated_at = %s WHERE id = %s",
                          (*v.values(), t, int(contact_id))).rowcount
            if not n:
                raise LookupError("找不到這筆聯絡人")
            return int(contact_id)
        return c.execute(f"INSERT INTO app.contacts ({', '.join(v)}, created_at, updated_at) VALUES "
                         f"({', '.join(['%s'] * len(v))}, %s, %s) RETURNING id", (*v.values(), t, t)).fetchone()["id"]


def delete_contacts(pool: ConnectionPool, ids: list) -> int:
    ids = [int(x) for x in ids]
    if not ids:
        return 0
    with pool.connection() as c:
        return c.execute("DELETE FROM app.contacts WHERE id = ANY(%s)", (ids,)).rowcount


def delete_contact(pool: ConnectionPool, contact_id: int):
    with pool.connection() as c:
        if not c.execute("DELETE FROM app.contacts WHERE id = %s", (int(contact_id),)).rowcount:
            raise LookupError("找不到這筆聯絡人")


def _cell(v) -> str:
    v = "" if v is None else str(v).strip()
    return v[:-2] if v.endswith(".0") and v[:-2].isdigit() else v


def _fix_phone(v: str) -> str:
    """Excel 把電話當數字存時會吃掉開頭的 0（0912… 變成 912…、03… 變成 3…），補回來。"""
    if v.isdigit() and not v.startswith("0") and (len(v) == 9 and v.startswith("9") or 7 <= len(v) <= 9):
        return "0" + v
    return v


def _split_rows(rows: list):
    """整理成 (欄位對應, 資料列)；有標題列就照標題對應。"""
    rows = [[_cell(x) for x in r] for r in rows]
    rows = [r for r in rows if any(r)]
    if not rows:
        raise ValueError("沒有資料")
    cols = list(IMPORT_COLS)
    if "姓名" in rows[0] or "名字" in rows[0]:
        cols = [HEADER_NAMES.get(h.replace(" ", ""), "") for h in rows[0]]
        rows = rows[1:]
        if not rows:
            raise ValueError("只有標題列，沒有資料")
    if len(rows) > IMPORT_MAX:
        raise ValueError(f"一次最多 {IMPORT_MAX} 筆")
    return cols, rows


def preview_contacts(pool: ConnectionPool, rows: list) -> dict:
    """匯入前預覽：逐筆檢查，回傳每一筆的資料、會新增還是更新（或錯誤原因），不寫入資料庫。"""
    cols, rows = _split_rows(rows)
    with pool.connection() as c:
        existing = {(r["unit"], r["name"]): r for r in c.execute("SELECT * FROM app.contacts ORDER BY id")}
    items, seen = [], {}
    for i, r in enumerate(rows, 1):
        d = {k: v for k, v in zip(cols, r) if k}
        for k in ("phone", "mobile"):
            if d.get(k):
                d[k] = _fix_phone(d[k])
        raw = {k: d.get(k, "") for k in IMPORT_COLS}
        try:
            v = _clean_contact(d)
        except ValueError as e:
            items.append({"row": i, "data": raw, "action": "error", "error": str(e)})
            continue
        key = (v["unit"], v["name"])
        if key in seen:
            items.append({"row": i, "data": v, "action": "error", "error": f"和第 {seen[key]} 筆重複（同單位同姓名）"})
            continue
        seen[key] = i
        old = existing.get(key)
        if old:
            changed = [k for k in IMPORT_COLS if v[k] and v[k] != old[k]]
            merged = {k: v[k] or old[k] for k in IMPORT_COLS}       # 匯入後的樣子（空白欄位保留原資料）
            items.append({"row": i, "data": merged, "action": "update" if changed else "same", "changed": changed,
                          "before": {k: old[k] for k in changed}})
        else:
            items.append({"row": i, "data": v, "action": "add"})
    count = lambda a: sum(1 for x in items if x["action"] == a)  # noqa: E731
    return {"items": items, "add": count("add"), "update": count("update"), "same": count("same"),
            "errors": count("error"), "total": len(items),
            "ignored_columns": len([k for k in cols if not k])}


def _rows_to_contacts(rows: list) -> list:
    cols, rows = _split_rows(rows)
    out = []
    for i, r in enumerate(rows, 1):
        d = {k: v for k, v in zip(cols, r) if k}
        for k in ("phone", "mobile"):
            if d.get(k):
                d[k] = _fix_phone(d[k])
        try:
            out.append(_clean_contact(d))
        except ValueError as e:
            raise ValueError(f"第 {i} 筆：{e}")
    return out


def read_xlsx(data: bytes) -> list:
    """讀 .xlsx 第一個工作表（不需要另外安裝套件）：回傳每一列的儲存格文字。"""
    import xml.etree.ElementTree as ET
    import zipfile
    ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
        names = z.namelist()
        shared = []
        if "xl/sharedStrings.xml" in names:
            for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall("m:si", ns):
                shared.append("".join(t.text or "" for t in si.iter(f"{{{ns['m']}}}t")))
        sheet = "xl/worksheets/sheet1.xml" if "xl/worksheets/sheet1.xml" in names else \
            sorted(n for n in names if n.startswith("xl/worksheets/sheet"))[0]
        root = ET.fromstring(z.read(sheet))
    except (zipfile.BadZipFile, KeyError, IndexError, ET.ParseError):
        raise ValueError("讀不到這個 Excel 檔，請另存成 .xlsx 或 .csv 再試")

    def col_index(ref):
        n = 0
        for ch in ref:
            if not ch.isalpha():
                break
            n = n * 26 + ord(ch.upper()) - 64
        return n - 1

    rows = []
    for row in root.iter(f"{{{ns['m']}}}row"):
        cells = {}
        for c in row.findall("m:c", ns):
            t, v = c.get("t"), c.find("m:v", ns)
            if t == "s" and v is not None:
                val = shared[int(v.text)]
            elif t == "inlineStr":
                val = "".join(x.text or "" for x in c.iter(f"{{{ns['m']}}}t"))
            else:
                val = v.text if v is not None else ""
            cells[col_index(c.get("r", "A"))] = val
        if cells:
            rows.append([cells.get(i, "") for i in range(max(cells) + 1)])
        if len(rows) > IMPORT_MAX + 1:
            break
    return rows


def read_csv(data: bytes) -> list:
    for enc in ("utf-8-sig", "cp950", "big5hkscs"):         # Excel 另存的 CSV 常是 Big5（cp950）
        try:
            text = data.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    else:
        raise ValueError("CSV 的文字編碼看不懂，請用 UTF-8 或 Big5 存檔")
    first = text.split("\n", 1)[0]
    delim = "\t" if "\t" in first else (";" if first.count(";") > first.count(",") else ",")
    return list(csv.reader(io.StringIO(text), delimiter=delim))


def import_contacts(pool: ConnectionPool, text: str = "", rows: list = None) -> dict:
    """批次新增通訊錄：貼上的文字（Excel 複製的 Tab 分隔或 CSV），或已讀好的列（Excel／CSV 檔）。
    有標題列（含「姓名」）就照欄名對應；沒有就照順序：單位、姓名、職稱、電話、分機、手機、備註。
    同單位同姓名已存在的會更新（空白欄位保留原資料）。全部檢查通過才寫入。"""
    if rows is None:
        lines = [x for x in (text or "").replace("\r", "").split("\n") if x.strip()]
        if not lines:
            raise ValueError("沒有資料")
        delim = "\t" if "\t" in lines[0] else ","
        rows = list(csv.reader(io.StringIO("\n".join(lines)), delimiter=delim))
    clean = _rows_to_contacts(rows)
    added = updated = 0
    t = now()
    with pool.connection() as c:
        for v in clean:
            old = c.execute("SELECT * FROM app.contacts WHERE unit = %s AND name = %s ORDER BY id LIMIT 1",
                            (v["unit"], v["name"])).fetchone()
            if old:
                v = {k: x or old[k] for k, x in v.items()}          # 空白欄位保留原本的資料
                c.execute(f"UPDATE app.contacts SET {', '.join(k + ' = %s' for k in v)}, updated_at = %s WHERE id = %s",
                          (*v.values(), t, old["id"]))
                updated += 1
            else:
                c.execute(f"INSERT INTO app.contacts ({', '.join(v)}, created_at, updated_at) VALUES "
                          f"({', '.join(['%s'] * len(v))}, %s, %s)", (*v.values(), t, t))
                added += 1
    return {"added": added, "updated": updated}


def file_rows(filename: str, data: bytes) -> list:
    name = (filename or "").lower()
    if name.endswith(".xlsx"):
        return read_xlsx(data)
    if name.endswith((".csv", ".txt")):
        return read_csv(data)
    if name.endswith(".xls"):
        raise ValueError("舊版 .xls 請在 Excel 另存成 .xlsx 或 .csv 再匯入")
    raise ValueError("只能匯入 .xlsx 或 .csv 檔")


def text_rows(text: str) -> list:
    lines = [x for x in (text or "").replace("\r", "").split("\n") if x.strip()]
    if not lines:
        raise ValueError("沒有資料")
    delim = "\t" if "\t" in lines[0] else ","
    return list(csv.reader(io.StringIO("\n".join(lines)), delimiter=delim))


def sample_contacts() -> dict:
    """展示帳號看的範例名單（虛構），同舊系統 GET /api/contacts 的展示分支。"""
    rows = _rows_to_contacts(file_rows("x.csv", SAMPLE_CSV.read_bytes()))
    items = [{**r, "id": -i - 1, "updated_at": ""} for i, r in enumerate(rows)]
    return {"contacts": items, "units": sorted({x["unit"] for x in items if x.get("unit")})}


def edit(pool: ConnectionPool, b: dict) -> tuple[dict, dict | None]:
    """POST /api/contacts 的各種動作（同舊系統 contact_edit，權限與稽核由 gateway 處理）。
    回傳 (回應內容, 要寫的稽核 {"action", "detail"} 或 None)。"""
    try:
        if b.get("delete_ids"):
            ids = [int(x) for x in b["delete_ids"]][:1000]
            n = delete_contacts(pool, ids)
            return {"ok": True, "deleted": n}, {"action": "delete_contact", "detail": f"批次刪除 {n} 位"}
        if b.get("delete"):
            delete_contact(pool, int(b["delete"]))
            return {"ok": True}, {"action": "delete_contact", "detail": str(b["delete"])}
        if "import_file" in b:                    # Excel（.xlsx）／CSV 檔，前端以 base64 傳來
            raw = base64.b64decode(str(b["import_file"]), validate=True)
            if len(raw) > 2_000_000:
                raise ValueError("檔案太大（最多 2 MB）")
            if b.get("preview"):                  # 先預覽：逐筆檢查，不寫入
                return preview_contacts(pool, file_rows(str(b.get("filename", "")), raw)), None
            r = import_contacts(pool, rows=file_rows(str(b.get("filename", "")), raw))
            return r, {"action": "import_contacts",
                       "detail": f"{str(b.get('filename', ''))[:60]}：新增 {r['added']}、更新 {r['updated']}"}
        if "import" in b:
            if b.get("preview"):
                return preview_contacts(pool, text_rows(str(b["import"])[:200000])), None
            r = import_contacts(pool, str(b["import"])[:200000])
            return r, {"action": "import_contacts", "detail": f"新增 {r['added']}、更新 {r['updated']}"}
        cid = save_contact(pool, b, b.get("id") or None)
    except binascii.Error:
        raise ValueError("檔案內容不正確")
    return {"id": cid}, {"action": "update_contact" if b.get("id") else "create_contact",
                         "detail": f"{b.get('unit', '')} {b.get('name', '')}".strip()}
