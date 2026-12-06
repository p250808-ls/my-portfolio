r"""階段 ⑦ 新舊比對：備忘錄、請假代理、人員帳號、通訊錄、系統設定、稽核。

同一份快照，兩邊固定同一個「現在」做同一串 API 操作（gateway 每換一個時間點重啟，FAKE_NOW 只在 AUTH_MODE=dev 有效；
core 在本程序裡跑，通訊錄的時間也固定），比回應（舊的錯誤在 detail、新的在 error，比的是訊息本身），最後比寫入後的資料表與稽核。

刻意不同、不比的（docs/12 第 6 節）：
- 人員「Email 密碼」新增、重設密碼（新系統改用 Firebase，不產生臨時密碼）；人員清單的登入欄位（舊 has_password／must_change_pw，新 login_bound）。
- 系統設定的 storage（舊是 Volume 上的檔案數，新是 Storage 的物件數）。
- 展示資料的產生內容（亂數；同一個 seed 的逐筆比對在 services/core/tests/test_contacts_demo.py），這裡只比筆數。

    uv run --directory services/core python ../../eval/compare_admin.py --dsn postgresql://postgres:postgres@localhost:5433/cmptest

資料含個資：結果只印筆數與不一致的位置，不寫檔。
"""
from __future__ import annotations

import argparse
import base64
import os
import sqlite3
import sys
import tempfile
from datetime import datetime
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import compare_cases as cc  # noqa: E402  （先設好 TZ）
import compare_work as cw  # noqa: E402

ROOT = cc.ROOT
T0, T1 = "2026-11-27 09:00", "2026-11-27 09:20"
SAMPLE_CSV = ROOT / "services" / "core" / "core" / "data" / "通訊錄匯入範例.csv"
SAMPLE_XLSX = ROOT / "apps" / "web" / "public" / "通訊錄匯入範例.xlsx"
ISO = "to_char({c} AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD\"T\"HH24:MI:SS')"


def main() -> int:
    import logging
    logging.getLogger("httpx").setLevel(logging.WARNING)
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dsn", required=True, help="比對用的 Postgres（已套用 db/migrations；內容會被清掉）")
    default_snap = Path(os.environ.get("LOCALAPPDATA", "")) / "longcare_snapshot"
    ap.add_argument("--snapshot", type=Path, default=default_snap / "crm.sqlite")
    a = ap.parse_args()
    if ROOT in a.snapshot.resolve().parents:
        raise SystemExit("快照不可放在新專案資料夾裡")
    sys.path.insert(0, str(ROOT / "tools"))
    import migrate_sqlite

    rep = cc.Report()
    with tempfile.TemporaryDirectory(prefix="cmp_admin_", ignore_cleanup_errors=True) as td:
        tmp = Path(td)
        log_old, log_new = cc.LineLog(), cc.LineLog()
        crm, old = cc.start_old(tmp, a.snapshot, None, log_old)
        snap2 = tmp / "start.sqlite"
        with sqlite3.connect(tmp / "crm.sqlite") as src, sqlite3.connect(snap2) as dst:
            src.backup(dst)
        if migrate_sqlite.run(a.dsn, snap2, None, replace=True) != 0:
            raise SystemExit("搬到比對資料庫失敗")
        pool, core_port, server = cw.start_core(a.dsn, tmp, log_new)
        from core import main as core_main
        core_main.state.line = cc.new_line_client(log_new)       # 圖文選單切換（dry-run）
        gw = cw.Gateway(a.dsn, core_port)
        try:
            run_all(rep, crm, old, gw, pool)
        finally:
            gw.stop()
            server.should_exit = True
            pool.close()
    print(f"\n比對 {rep.ok + len(rep.bad)} 項：相同 {rep.ok}、不同 {len(rep.bad)}")
    if rep.bad:
        print("不同的項目：" + "；".join(rep.bad[:40]))
    return 1 if rep.bad else 0


def run_all(rep, crm, old, gw, pool):
    from core import contacts as core_contacts
    with crm.db() as c:
        staff = [dict(r) for r in c.execute("SELECT id, role, demo, email FROM staff ORDER BY id")]
        cases = [dict(r) for r in c.execute("SELECT id, owner_id FROM cases ORDER BY id")]
    with pool.connection() as c:
        for s in staff:
            if not s["email"]:
                s["email"] = f"staff{s['id']}@eval.test"
                c.execute("UPDATE app.staff SET email=%s WHERE id=%s", (s["email"], s["id"]))
        c.execute("UPDATE app.staff SET active=true")
        c.execute("INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true') ON CONFLICT (key) DO UPDATE SET value='true'")
    with crm.db() as c:
        for s in staff:
            c.execute("UPDATE staff SET email=? WHERE id=?", (s["email"], s["id"]))
        c.execute("UPDATE staff SET active=1")
        c.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('demo_enabled', 'true')")
    admin = next(s for s in staff if s["role"] == "admin" and not s["demo"])
    managers = [s for s in staff if s["role"] == "manager" and s["demo"] != 1]
    demo = next((s for s in staff if s["demo"] == 1), None)
    people = [admin, *managers] + ([demo] if demo else [])
    m = next(s for s in managers if any(x["owner_id"] == s["id"] for x in cases))
    other = next((s for s in managers if s["id"] != m["id"]), admin)
    m_case = next(x["id"] for x in cases if x["owner_id"] == m["id"])
    not_mine = next(x["id"] for x in cases if x["owner_id"] not in (m["id"], None))
    cc.clear_audit(crm, pool)
    ctx = {"new": None, "sessions": {}}

    def at(when):
        cw.freeze_old(crm, when)
        core_contacts.clock["now"] = lambda: datetime.strptime(when, "%Y-%m-%d %H:%M").replace(tzinfo=core_contacts.TZ)
        with crm.db() as c:
            ctx["sessions"] = {s["id"]: crm._new_session(c, s["id"], "", "eval") for s in staff}
            c.execute("DELETE FROM audit WHERE action='login'")
        ctx["new"] = gw.start(when)
        print(f"— 現在＝{when}")

    def req(s, method, path, body=None):
        h = {"x-real-ip": cc.IP, "x-crm": "1"}
        kw = {"headers": h, "cookies": {"crm_session": ctx["sessions"][s["id"]]}}
        hn = {**h, "authorization": f"Bearer dev:{s['email']}"}
        if method == "GET":
            return old.get(path, **kw), ctx["new"].get(path, headers=hn)
        return old.post(path, json=body, **kw), ctx["new"].post(path, json=body, headers=hn)

    def call(label, s, method, path, body=None, fix=None):
        ro, rn = req(s, method, path, body)
        if not rep.same(f"{label} 狀態碼", ro.status_code, rn.status_code):
            print(f"    舊：{ro.text[:200]}\n    新：{rn.text[:200]}")
            return None
        o, n = ro.json(), rn.json()
        if ro.status_code >= 400 and isinstance(o, dict):
            o = {("error" if k == "detail" else k): v for k, v in o.items()}
        if fix:
            o, n = fix(o), fix(n)
        rep.same(label, o, n)
        return n

    # ================= T0 =================
    at(T0)
    # ---- 備忘錄
    for s in people:
        call(f"備忘錄清單（{s['id']}）", s, "GET", "/api/memos")
    memo_cases = [
        ("新增", {"memo_date": "2026-11-27", "title": "  照專  來電 ", "items": [" 回電 ", "", None, 0, 3, "  "]}),
        ("新增：連結個案＋電話通知", {"memo_date": "2026-11-20T08:00", "title": "醫院通知", "items": ["出院"], "case_id": m_case, "notice": 1}),
        ("新增：電話通知但沒個案", {"memo_date": "20261121", "title": "t", "notice": True}),
        ("新增：日期空", {"memo_date": "", "title": "t"}),
        ("新增：日期錯", {"memo_date": "2026-02-30", "title": "t"}),
        ("新增：日期數字", {"memo_date": 20261122, "title": "t"}),
        ("新增：標題太長", {"memo_date": "2026-11-27", "title": "字" * 61}),
        ("新增：標題剛好", {"memo_date": "2026-11-27", "title": "字" * 60}),
        ("新增：項目不是清單", {"memo_date": "2026-11-27", "items": "abc"}),
        ("新增：項目空物件", {"memo_date": "2026-11-27", "title": "x", "items": {}}),
        ("新增：全空", {"memo_date": "2026-11-27", "title": "  ", "items": [" "]}),
        ("新增：項目太多", {"memo_date": "2026-11-27", "items": ["a"] * 101}),
        ("新增：項目太長", {"memo_date": "2026-11-27", "items": ["b" * 501]}),
        ("新增：別人的個案", {"memo_date": "2026-11-27", "title": "t", "case_id": not_mine}),
        ("新增：個案編號錯", {"memo_date": "2026-11-27", "title": "t", "case_id": "x"}),
        ("新增：不存在的個案", {"memo_date": "2026-11-27", "title": "t", "case_id": 999999}),
    ]
    made = []
    for label, b in memo_cases:
        r = call(f"備忘錄{label}", m, "POST", "/api/memos", b)
        if r and r.get("memo"):
            made.append(r["memo"]["id"])
    call("備忘錄：管理員新增", admin, "POST", "/api/memos", {"memo_date": "2026-11-26", "title": "管理員的"})
    if demo:
        call("備忘錄：展示帳號", demo, "POST", "/api/memos", {"memo_date": "2026-11-26", "title": "x"})
    call("備忘錄：不是物件", m, "POST", "/api/memos", ["x"])
    call("個案頁電話通知", m, "GET", f"/api/cases/{m_case}/work", fix=lambda x: x.get("notices") if isinstance(x, dict) else x)

    # ---- 請假代理
    for s in people:
        call(f"代理清單（{s['id']}）", s, "GET", "/api/delegations")
    deleg_cases = [
        ("替別人設定", m, {"from_staff": other["id"], "to_staff": m["id"], "starts_on": "2026-11-27", "ends_on": "2026-11-28"}),
        ("代理人是自己", m, {"to_staff": m["id"], "starts_on": "2026-11-27", "ends_on": "2026-11-28"}),
        ("沒有代理人", m, {"starts_on": "2026-11-27", "ends_on": "2026-11-28"}),
        ("代理人格式錯", m, {"to_staff": "x", "starts_on": "2026-11-27", "ends_on": "2026-11-28"}),
        ("沒有日期", m, {"to_staff": other["id"]}),
        ("日期錯", m, {"to_staff": other["id"], "starts_on": "2026-13-01", "ends_on": "2026-11-28"}),
        ("結束早於開始", m, {"to_staff": other["id"], "starts_on": "2026-11-28", "ends_on": "2026-11-27"}),
        ("超過 90 天", m, {"to_staff": other["id"], "starts_on": "2026-11-27", "ends_on": "2027-02-26"}),
        ("剛好 90 天", m, {"to_staff": other["id"], "starts_on": "2026-11-27", "ends_on": "2027-02-25", "reason": " 長假 " + "x" * 60}),
        ("找不到人員", m, {"to_staff": 999999, "starts_on": "2026-11-27", "ends_on": "2026-11-28"}),
        ("今天", m, {"to_staff": other["id"], "starts_on": "2026-11-27", "ends_on": "2026-11-27", "reason": "病假"}),
        ("管理員替人設定", admin, {"from_staff": other["id"], "to_staff": m["id"], "starts_on": "2026-12-01", "ends_on": "2026-12-03"}),
        ("已過期", admin, {"from_staff": m["id"], "to_staff": other["id"], "starts_on": "2026-11-01", "ends_on": "2026-11-02"}),
    ]
    dids = []
    for label, s, b in deleg_cases:
        r = call(f"代理：{label}", s, "POST", "/api/delegations", b)
        if r and r.get("id"):
            dids.append(r["id"])
    if demo:
        call("代理：展示帳號", demo, "POST", "/api/delegations", {"to_staff": m["id"], "starts_on": "2026-11-27", "ends_on": "2026-11-28"})
    for s in people:
        call(f"代理清單（設定後，{s['id']}）", s, "GET", "/api/delegations")
    call("代理中（/api/me）", other, "GET", "/api/me", fix=lambda x: x.get("delegators") if isinstance(x, dict) else x)
    call("代理期間看得到個案", other, "GET", "/api/cases?scope=delegated", fix=lambda x: [c["id"] for c in x.get("cases", [])])
    if len(dids) >= 3:
        call("取消：別人的", m, "POST", "/api/delegations", {"revoke": dids[2]})
        call("取消：自己的", m, "POST", "/api/delegations", {"revoke": dids[0]})
        call("取消：管理員", admin, "POST", "/api/delegations", {"revoke": str(dids[2])})
    call("取消：不存在", m, "POST", "/api/delegations", {"revoke": 999999})
    call("取消：格式錯", m, "POST", "/api/delegations", {"revoke": "x"})

    # ---- 通訊錄
    for s in people:
        call(f"通訊錄（{s['id']}）", s, "GET", "/api/contacts")
    csv_b64 = base64.b64encode(SAMPLE_CSV.read_bytes()).decode()
    xlsx_b64 = base64.b64encode(SAMPLE_XLSX.read_bytes()).decode()
    contact_cases = [
        ("個管師不能改", m, {"name": "x"}),
        ("新增", admin, {"name": "  林  小美 ", "unit": "照管中心", "phone": "03-1234567", "ext": "#12", "mobile": "0912-345-678"}),
        ("新增：沒姓名", admin, {"unit": "A"}),
        ("新增：電話錯", admin, {"name": "a", "phone": "03-abc"}),
        ("新增：太長", admin, {"name": "a", "note": "長" * 101}),
        ("預覽：貼上", admin, {"import": "單位\t姓名\t手機\n照管中心\t林小美\t912000111\n照管中心\t新人\t\n照管中心\t新人\t", "preview": 1}),
        ("匯入：貼上", admin, {"import": "照管中心\t林小美\t專員\n醫院\t王醫師\t醫師\t03-1\t1a"}),
        ("匯入：貼上（正確）", admin, {"import": "照管中心\t林小美\t專員\n醫院\t王醫師\t醫師\t03-1\t11"}),
        ("預覽：CSV", admin, {"import_file": csv_b64, "filename": "範例.CSV", "preview": True}),
        ("匯入：CSV", admin, {"import_file": csv_b64, "filename": "範例.csv"}),
        ("預覽：Excel", admin, {"import_file": xlsx_b64, "filename": "範例.xlsx", "preview": 1}),
        ("匯入：Excel", admin, {"import_file": xlsx_b64, "filename": "範例.xlsx"}),
        ("匯入：xls", admin, {"import_file": csv_b64, "filename": "a.xls"}),
        ("匯入：base64 錯", admin, {"import_file": "!!", "filename": "a.csv"}),
        ("匯入：空白", admin, {"import": "  \n "}),
    ]
    for label, s, b in contact_cases:
        call(f"通訊錄{label}", s, "POST", "/api/contacts", b)
    lst = call("通訊錄（匯入後）", admin, "GET", "/api/contacts")
    ids = [x["id"] for x in (lst or {}).get("contacts", [])]
    if len(ids) >= 3:
        call("通訊錄修改", admin, "POST", "/api/contacts", {"id": ids[0], "name": "改名", "unit": "U"})
        call("通訊錄刪除", admin, "POST", "/api/contacts", {"delete": ids[1]})
        call("通訊錄刪除（再刪）", admin, "POST", "/api/contacts", {"delete": ids[1]})
        call("通訊錄批次刪除", admin, "POST", "/api/contacts", {"delete_ids": [ids[2], 999999]})
    call("通訊錄修改：不存在", admin, "POST", "/api/contacts", {"id": 999999, "name": "x"})
    call("通訊錄（最後）", admin, "GET", "/api/contacts")

    # ---- 系統設定
    # storage：主機不同；capacity_def、holiday_import：新系統新增（週行事曆容量、國定假日自動匯入），舊系統沒有
    no_storage = lambda x: {k: v for k, v in x.items() if k not in ("storage", "capacity_def", "holiday_import")} if isinstance(x, dict) else x  # noqa: E731
    call("設定（個管師）", m, "GET", "/api/settings", fix=no_storage)
    for label, b in [("回覆模式錯", {"bot_mode": "x"}), ("上班時間錯", {"work_start": "25:00"}),
                     ("保存天數", {"keep_files_days": "40"}), ("期限參數", {"work_params": {"plan_days": 4, "x": 1}}),
                     ("國定假日", {"holidays": [{"date": "2026-12-31", "name": "跨年"}, "2026-12-25"]}),
                     ("同時是補班日", {"makeup_days": ["2026-12-31"]})]:
        call(f"設定：{label}", admin, "POST", "/api/settings", b, fix=no_storage)
    call("設定：個管師不能改", m, "POST", "/api/settings", {"bot_mode": "auto"})
    if demo:
        call("設定：展示帳號", demo, "POST", "/api/settings", {"bot_mode": "auto"})
    call("設定（改完）", admin, "GET", "/api/settings", fix=no_storage)

    # ---- 人員
    common = ("id", "username", "display_name", "role", "active", "email", "demo", "created_at", "line_case_id", "line_name")

    def staff_view(x):
        if not isinstance(x, dict) or "staff" not in x:
            return x
        return [{k: (int(v) if k == "active" else v) for k, v in s.items() if k in common} for s in x["staff"]]
    call("人員清單（管理員）", admin, "GET", "/api/staff", fix=staff_view)
    call("人員清單（個管師）", m, "GET", "/api/staff")
    staff_cases = [
        ("個管師不能改", m, {"email": "a@b.co"}),
        ("新增：Google", admin, {"email": " New.Person@Example.ORG ", "display_name": " 新同仁 ", "role": "manager"}),
        ("新增：重複", admin, {"email": "new.person@example.org"}),
        ("新增：Email 錯", admin, {"email": "bad"}),
        ("新增：沒 Email", admin, {"display_name": "x"}),
        ("新增：角色錯", admin, {"email": "z@example.org", "role": "boss"}),
        ("改名稱", admin, {"id": m["id"], "display_name": "改過的名字"}),
        ("改角色錯", admin, {"id": m["id"], "role": "boss"}),
        ("唯一管理員改成個管師", admin, {"id": admin["id"], "role": "manager"}),
        ("唯一管理員停用", admin, {"id": admin["id"], "active": False}),
        ("清掉 Email", admin, {"id": m["id"], "email": ""}),
        ("Email 重複", admin, {"id": m["id"], "email": admin["email"]}),
        ("Email 格式錯", admin, {"id": m["id"], "email": "bad"}),
    ]
    if demo:
        staff_cases.append(("展示帳號改角色", admin, {"id": demo["id"], "role": "admin"}))
    for label, s, b in staff_cases:
        call(f"人員：{label}", s, "POST", "/api/staff", b)
    new_staff = req(admin, "GET", "/api/staff")[1].json()["staff"]
    nid = max(x["id"] for x in new_staff)
    call("人員：停用新同仁", admin, "POST", "/api/staff", {"id": nid, "active": 0})
    call("人員：啟用新同仁", admin, "POST", "/api/staff", {"id": nid, "active": 1})
    call("人員：綁 LINE（不存在）", admin, "POST", "/api/staff", {"id": nid, "line_case_id": 999999})
    call("人員：綁 LINE", admin, "POST", "/api/staff", {"id": nid, "line_case_id": not_mine})
    call("人員：同一個 LINE 綁第二位", admin, "POST", "/api/staff", {"id": m["id"], "line_case_id": not_mine})
    call("人員：停用（換回家屬版選單）", admin, "POST", "/api/staff", {"id": nid, "active": False})
    call("人員：解除 LINE", admin, "POST", "/api/staff", {"id": nid, "line_case_id": None})
    call("人員清單（改完）", admin, "GET", "/api/staff", fix=staff_view)

    # ---- 展示資料：只比筆數與權限
    call("展示資料筆數", admin, "GET", "/api/demo_data")
    call("展示資料：個管師", m, "GET", "/api/demo_data")
    call("展示資料：不明動作", admin, "POST", "/api/demo_data", {"action": "x"})

    # ================= T1：修改備忘錄（updated_at 要變） =================
    at(T1)
    if made:
        call("備忘錄修改", m, "POST", "/api/memos", {"id": made[0], "memo_date": "2026-11-25", "title": "改", "items": ["x"], "case_id": m_case})
        call("備忘錄修改：別人的", other, "POST", "/api/memos", {"id": made[0], "memo_date": "2026-11-25", "title": "改"})
        call("備忘錄修改：格式錯", m, "POST", "/api/memos", {"id": "x", "memo_date": "2026-11-25", "title": "改"})
        call("備忘錄刪除：別人的", other, "POST", "/api/memos", {"delete": made[0]})
        call("備忘錄刪除", m, "POST", "/api/memos", {"delete": made[-1]})
        call("備忘錄刪除：再刪", m, "POST", "/api/memos", {"delete": made[-1]})
    call("備忘錄刪除：格式錯", m, "POST", "/api/memos", {"delete": "x"})
    for s in people:
        call(f"備忘錄清單（最後，{s['id']}）", s, "GET", "/api/memos")
    # ---- 稽核查詢
    # 比對前清空稽核時，舊系統的編號從 1 重算、新系統的序號接著原本的往下：流水號不比，其餘欄位與順序照比
    no_id = lambda x: [{k: v for k, v in r.items() if k != "id"} for r in x["audit"]] if isinstance(x, dict) and "audit" in x else x  # noqa: E731
    call("稽核（個管師）", m, "GET", "/api/audit")
    call("稽核（全部）", admin, "GET", "/api/audit", fix=no_id)
    call("稽核（某位人員）", admin, "GET", f"/api/audit?staff_id={m['id']}", fix=no_id)
    call("稽核（某位個案）", admin, "GET", f"/api/audit?case_id={m_case}", fix=no_id)
    call("稽核（格式錯）", admin, "GET", "/api/audit?staff_id=x", fix=lambda x: None)
    compare_tables(rep, crm, pool)


def compare_tables(rep, crm, pool):
    q = {
        "memos": ("SELECT id, staff_id, memo_date, title, items, case_id, notice, created_at, updated_at FROM memos ORDER BY id",
                  f"SELECT id, staff_id, memo_date::text AS memo_date, title, items::text AS items, case_id, notice::int AS notice, "
                  f"{ISO.format(c='created_at')} AS created_at, {ISO.format(c='updated_at')} AS updated_at FROM app.memos ORDER BY id"),
        "delegations": ("SELECT id, from_staff, to_staff, starts_on, ends_on, reason, created_by, created_at, revoked FROM delegations ORDER BY id",
                        f"SELECT id, from_staff, to_staff, starts_on::text AS starts_on, ends_on::text AS ends_on, reason, created_by, "
                        f"{ISO.format(c='created_at')} AS created_at, revoked::int AS revoked FROM app.delegations ORDER BY id"),
        "contacts": ("SELECT id, name, unit, title, phone, ext, mobile, note, created_at, updated_at FROM contacts ORDER BY id",
                     f"SELECT id, name, unit, title, phone, ext, mobile, note, {ISO.format(c='created_at')} AS created_at, "
                     f"{ISO.format(c='updated_at')} AS updated_at FROM app.contacts ORDER BY id"),
        "staff": ("SELECT id, username, display_name, role, active, email, line_case_id, demo, created_at FROM staff ORDER BY id",
                  f"SELECT id, username, display_name, role, active::int AS active, email, line_case_id, demo, "
                  f"{ISO.format(c='created_at')} AS created_at FROM app.staff ORDER BY id"),
        "settings": ("SELECT key, value FROM settings WHERE key <> 'retention_last' ORDER BY key",
                     "SELECT key, value::text AS value FROM app.settings WHERE key <> 'retention_last' ORDER BY key"),
        "稽核": ("SELECT staff_id, action, case_id, detail, ip, created_at FROM audit ORDER BY id",
               f"SELECT staff_id, action, case_id, detail, host(ip) AS ip, {ISO.format(c='created_at')} AS created_at FROM app.audit ORDER BY id"),
    }
    import json
    for k, (qo, qn) in q.items():
        with crm.db() as c:
            o = [dict(r) for r in c.execute(qo)]
        with pool.connection() as c:
            n = [dict(r) for r in c.execute(qn)]
        if k in ("memos", "settings"):                # JSON 文字：比內容，不比空白
            col = "items" if k == "memos" else "value"
            o = [{**r, col: json.loads(r[col])} for r in o]
            n = [{**r, col: json.loads(r[col])} for r in n]
        rep.same(f"寫入後：{k}", o, n)


if __name__ == "__main__":
    sys.exit(main())
