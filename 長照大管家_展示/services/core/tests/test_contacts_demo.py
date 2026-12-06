"""通訊錄與虛擬測試資料（⑦）：同樣的輸入，新（Postgres）舊（舊專案 crm_store／demo_data，暫存 DATA_DIR）各做一次，結果要相同。"""
import json
import sys
from datetime import date, datetime
from pathlib import Path

import pytest

from core import contacts, demo_data

ROOT = Path(__file__).resolve().parents[3]
SAMPLE_XLSX = ROOT / "apps" / "web" / "public" / "通訊錄匯入範例.xlsx"
NOW = datetime(2026, 11, 27, 10, 30, 0)


@pytest.fixture()
def old_crm(old_line_bot):
    import crm_store as crm
    crm.init()
    with crm.db() as c:
        for t in ("contacts", "settings"):
            c.execute(f"DELETE FROM {t}")
    return crm


def run(fn):
    try:
        return ("ok", fn())
    except (ValueError, TypeError, LookupError) as e:
        return (type(e).__name__, str(e))


def norm_contact_rows(rows):
    return [{k: r[k] for k in ("name", "unit", "title", "phone", "ext", "mobile", "note")} for r in rows]


def test_contacts_same_as_old(app_pool, old_crm, monkeypatch):
    with app_pool.connection() as c:
        c.execute("TRUNCATE app.contacts RESTART IDENTITY")
    csv_bytes = contacts.SAMPLE_CSV.read_bytes()
    files = [
        ("範例.csv", csv_bytes),
        ("範例.xlsx", SAMPLE_XLSX.read_bytes()),
        ("big5.csv", "單位,姓名,手機\n照管中心,林小美,912345678\n".encode("cp950")),
        ("semi.csv", "單位;姓名;電話\nA;王;34000100\n".encode()),
        ("x.xls", b"x"),
        ("x.pdf", b"x"),
        ("bad.xlsx", b"not a zip"),
        ("empty.csv", b"\n\n"),
        ("head.csv", "姓名,電話\n".encode()),
    ]
    texts = [
        "本機構\t王小明\t個管師\t03-4000100\t#101\t0900000101\t改備註",
        "單位,姓名,分機\nA,甲,12a",
        "A,乙,," + "x" * 41,
        "名字,手機\n丙,09ab\n丁,0900-000-111\n丁,0900-000-112",
        "",
    ]
    steps = []
    for name, data in files:
        steps.append(("preview_file", name, data))
        steps.append(("import_file", name, data))
    for t in texts:
        steps.append(("preview_text", t))
        steps.append(("import_text", t))
    for step in steps:
        kind = step[0]
        if kind == "preview_file":
            old = run(lambda: old_crm.preview_contacts(old_crm.file_rows(step[1], step[2])))
            new = run(lambda: contacts.preview_contacts(app_pool, contacts.file_rows(step[1], step[2])))
        elif kind == "import_file":
            old = run(lambda: old_crm.import_contacts_file(step[1], step[2]))
            new = run(lambda: contacts.import_contacts(app_pool, rows=contacts.file_rows(step[1], step[2])))
        elif kind == "preview_text":
            old = run(lambda: old_crm.preview_contacts(old_crm.text_rows(step[1])))
            new = run(lambda: contacts.preview_contacts(app_pool, contacts.text_rows(step[1])))
        else:
            old = run(lambda: old_crm.import_contacts(step[1]))
            new = run(lambda: contacts.import_contacts(app_pool, step[1]))
        assert new == old, step[:2]
        assert norm_contact_rows(contacts.list_contacts(app_pool)) == norm_contact_rows(old_crm.list_contacts()), step[:2]

    # 單筆新增、修改、刪除
    edits = [
        {"name": "  新  人 ", "unit": "醫院", "phone": "(03)123-4567 #9", "ext": "#88"},
        {"name": ""},
        {"name": "x", "mobile": "abc"},
        {"name": "x", "ext": "1a"},
        {"name": "x", "note": "長" * 101},
    ]
    for d in edits:
        assert run(lambda: contacts.save_contact(app_pool, d)) == run(lambda: old_crm.save_contact(d)), d
    assert run(lambda: contacts.save_contact(app_pool, {"name": "改"}, 999)) == run(lambda: old_crm.save_contact({"name": "改"}, 999))
    assert run(lambda: contacts.delete_contact(app_pool, 999)) == run(lambda: old_crm.delete_contact(999))
    assert norm_contact_rows(contacts.list_contacts(app_pool)) == norm_contact_rows(old_crm.list_contacts())
    assert contacts.contact_units(app_pool) == old_crm.contact_units()

    # 展示帳號的範例名單（同舊系統 GET /api/contacts 的展示分支）
    rows = old_crm._rows_to_contacts(old_crm.file_rows("x.csv", csv_bytes))
    items = [{**r, "id": -i - 1, "updated_at": ""} for i, r in enumerate(rows)]
    assert contacts.sample_contacts() == {"contacts": items, "units": sorted({x["unit"] for x in items if x.get("unit")})}

    # edit()：gateway 轉來的請求（各分支與稽核內容）
    import base64
    r, a = contacts.edit(app_pool, {"import_file": base64.b64encode(csv_bytes).decode(), "filename": "範例.csv", "preview": 1})
    assert a is None and r["total"] == 10
    with pytest.raises(ValueError, match="檔案內容不正確"):
        contacts.edit(app_pool, {"import_file": "!!!", "filename": "a.csv"})
    r, a = contacts.edit(app_pool, {"name": "編輯", "unit": "U"})
    assert a == {"action": "create_contact", "detail": "U 編輯"}
    r, a = contacts.edit(app_pool, {"delete_ids": [r["id"], "999"]})
    assert r == {"ok": True, "deleted": 1} and a == {"action": "delete_contact", "detail": "批次刪除 1 位"}


# ---------------------------------------------------------------- 虛擬測試資料
class FixedDate(date):
    @classmethod
    def today(cls):
        return NOW.date()


class FixedDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return NOW


def _v(x):
    if isinstance(x, datetime):
        return x.astimezone(demo_data.TZ).replace(tzinfo=None).isoformat(timespec="seconds")
    if isinstance(x, date):
        return x.isoformat()
    if isinstance(x, bool):
        return int(x)
    if isinstance(x, str) and len(x) == 16 and x[10] == " " and x[:4].isdigit():
        return x.replace(" ", "T") + ":00"             # 舊系統的 called_at／starts_at／flow_logs.at
    if isinstance(x, str) and x[:1] in "[{":
        try:
            return json.loads(x)
        except ValueError:
            return x
    return x


TABLES = {
    "staff": "id, username, display_name, role, active, demo",
    "cases": "id, line_user_id, display_name, alias, status, owner_id, followed, created_at, last_at, last_preview, unread, plan_base, demo",
    "case_tags": "case_id, tag_id",
    "messages": "id, case_id, direction, staff_id, kind, text, created_at",
    "notes": "id, case_id, staff_id, body, created_at, updated_at",
    "calls": "id, case_id, staff_id, called_at, result, note, created_at, keyed_on, keyin_late_reason",
    "appointments": "id, case_id, kind, person, starts_at, duration, place, note, staff_note, status, created_by, staff_id, "
                    "created_at, updated_at, plan_sent_on, plan_effective",
    "plans": "id, case_id, title, body, version, created_by, updated_by, created_at, updated_at",
    "flows": "id, kind, case_id, person, staff_id, start_on, data, note, created_by, created_at, updated_at",
    "flow_logs": "id, flow_id, staff_id, at, who, planned_on, text, created_at",
    "memos": "id, staff_id, memo_date, title, items, created_at, updated_at",
}


def _dump_old(crm):
    out = {}
    with crm.db() as c:
        for t, cols in TABLES.items():
            order = "case_id, tag_id" if t == "case_tags" else "id"
            out[t] = [[_v(x) for x in r] for r in c.execute(f"SELECT {cols} FROM {t} ORDER BY {order}")]
    return out


def _dump_new(pool):
    out = {}
    with pool.connection() as c:
        for t, cols in TABLES.items():
            order = "case_id, tag_id" if t == "case_tags" else "id"
            out[t] = [[_v(x) for x in r.values()] for r in c.execute(f"SELECT {cols} FROM app.{t} ORDER BY {order}")]
    return out


def test_demo_data_same_as_old(app_pool, old_crm, monkeypatch):
    sys.path.insert(0, str(Path(old_crm.__file__).parent))
    try:
        import demo_data as old_demo
    finally:
        sys.path.pop(0)
    monkeypatch.setattr(old_demo, "date", FixedDate)
    monkeypatch.setattr(old_demo, "datetime", FixedDatetime)
    monkeypatch.setitem(demo_data.clock, "now", lambda: NOW)
    tables = "app.flow_logs, app.flows, app.plan_revisions, app.plans, app.calls, app.appointments, app.notes, app.case_tags, " \
             "app.messages, app.memos, app.delegations, app.audit, app.tags, app.cases, app.staff, app.settings"
    with app_pool.connection() as c:
        c.execute(f"TRUNCATE {tables} RESTART IDENTITY CASCADE")
        # 真實標籤甲乙丙：新系統不會拿來貼虛擬個案（2026-12-01）；舊系統只放示範標籤當對照，抽樣的標籤數一樣，亂數才會一致
        c.execute("INSERT INTO app.tags (name) VALUES ('甲'), ('乙'), ('丙')")
    with old_crm.db() as c:
        for t in ("flow_logs", "flows", "plan_revisions", "plans", "calls", "appointments", "notes", "case_tags", "messages",
                  "memos", "delegations", "audit", "sessions", "tags", "cases", "staff"):
            c.execute(f"DELETE FROM {t}")
        c.executemany("INSERT INTO tags (name) VALUES (?)", [(n,) for n in demo_data.DEMO_TAGS])

    old = old_demo.create(seed=7)
    new = demo_data.create(app_pool, seed=7)
    assert new == old
    a, b = _dump_old(old_crm), _dump_new(app_pool)
    for t in TABLES:
        if t != "case_tags":
            assert b[t] == a[t], t
    # 標籤：兩邊的 id 不同（新系統還有真實標籤甲乙丙），改用名稱比；新系統只貼示範標籤
    with old_crm.db() as c:
        old_tags = [list(r) for r in c.execute(
            "SELECT ct.case_id, t.name FROM case_tags ct JOIN tags t ON t.id = ct.tag_id ORDER BY 1, 2")]
    with app_pool.connection() as c:
        new_tags = [[r["case_id"], r["name"]] for r in c.execute(
            "SELECT ct.case_id::int AS case_id, t.name FROM app.case_tags ct JOIN app.tags t ON t.id = ct.tag_id "
            "ORDER BY 1, 2 COLLATE \"C\"")]
    assert new_tags and new_tags == old_tags
    assert {n for _, n in new_tags} <= set(demo_data.DEMO_TAGS)
    assert demo_data.counts(app_pool) == old_demo.counts()

    # 再產生一次（先刪再建）、刪除
    assert demo_data.create(app_pool, seed=8) == old_demo.create(seed=8)
    assert demo_data.delete(app_pool) == old_demo.delete()
    assert demo_data.counts(app_pool) == old_demo.counts() == {"cases": 0, "staff": 0}
    # 刪除時示範標籤一起刪掉，真實標籤留著
    with app_pool.connection() as c:
        assert [r["name"] for r in c.execute("SELECT name FROM app.tags ORDER BY id")] == ["甲", "乙", "丙"]


def test_demo_data_uses_demo_tags_only(app_pool, monkeypatch):
    """虛擬個案只貼示範標籤，不貼真實標籤（2026-12-01：真實標籤被展示帳號看到）；刪除時示範標籤一起刪，有真實個案在用就留著。"""
    monkeypatch.setitem(demo_data.clock, "now", lambda: NOW)
    tables = "app.flow_logs, app.flows, app.plan_revisions, app.plans, app.calls, app.appointments, app.notes, app.case_tags, " \
             "app.messages, app.memos, app.delegations, app.audit, app.tags, app.cases, app.staff, app.settings"
    with app_pool.connection() as c:
        c.execute(f"TRUNCATE {tables} RESTART IDENTITY CASCADE")
        c.execute("INSERT INTO app.tags (name) VALUES ('amy'), ('mary')")
        c.execute("INSERT INTO app.cases (line_user_id, display_name) VALUES ('U-real', '真實個案')")
    demo_data.create(app_pool, seed=7)
    with app_pool.connection() as c:
        used = {r["name"] for r in c.execute(
            "SELECT DISTINCT t.name FROM app.case_tags ct JOIN app.tags t ON t.id = ct.tag_id "
            "JOIN app.cases x ON x.id = ct.case_id WHERE x.demo = 1")}
        assert used and used <= set(demo_data.DEMO_TAGS)
        # 有人把示範標籤貼到真實個案：刪虛擬資料時要留著這個標籤
        c.execute("INSERT INTO app.case_tags (case_id, tag_id) SELECT x.id, t.id FROM app.cases x, app.tags t "
                  "WHERE x.line_user_id = 'U-real' AND t.name = %s", (demo_data.DEMO_TAGS[0],))
    demo_data.delete(app_pool)
    with app_pool.connection() as c:
        assert [r["name"] for r in c.execute("SELECT name FROM app.tags ORDER BY id")] == ["amy", "mary", demo_data.DEMO_TAGS[0]]
