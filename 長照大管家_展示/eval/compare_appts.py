r"""階段 ④ 新舊比對：訪談行程（行事曆列表、新增／修改／刪除、重疊、通知卡、到期提醒、家屬的行程列表）。

同一份舊資料快照，舊程式（crm_server.create_app）與新系統（本機 gateway＋core）各做一次相同的操作，比對：
  1. 回應（狀態碼、錯誤訊息、資料內容、重疊時的衝突清單）
  2. 操作後的資料（行程、訊息、個案）與稽核紀錄
  3. 送到 LINE 的請求（通知卡、提醒卡的回覆／推送內容；兩邊的 LINE 都是假的）

    uv run --directory services/core python ../../eval/compare_appts.py --dsn postgresql://postgres:postgres@localhost:5433/cmptest

到期提醒：舊系統的 line_bot.py 一載入就會讀舊專案的 .env、載入 OpenAI 等，所以這裡不載入它，
改用舊 crm_store 的 due_reminders／claim_reminder 加上與 line_bot.send_due_reminders 相同的推送步驟（同一個 line_flex）。
手機行事曆的個管師列表與後台共用同一個查詢（gateway listAppts），由後台列表涵蓋；家屬列表直接比 crm.user_appointments。
資料含個資：結果只印筆數與不一致的位置，不寫檔。
"""
from __future__ import annotations

import argparse
import os
import sqlite3
import sys
import tempfile
from datetime import date, datetime, timedelta
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import compare_cases as cc  # noqa: E402  （先設好 TZ）

TZ = cc.TZ
ROOT = cc.ROOT

def norm_appt(a: dict, times=True) -> dict:
    d = dict(a)
    for k in ("remind1_sent", "remind2_sent"):
        v = d.get(k)
        d[k] = None if v is None else ("skipped" if v == "skipped" else "sent")
    if "followed" in d:
        d["followed"] = bool(d["followed"]) if d["followed"] is not None else None
    for k in ("created_at", "updated_at"):
        if k in d:
            d[k] = cc.ts(d[k]) if times else d[k] is not None
    return d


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
    with tempfile.TemporaryDirectory(prefix="cmp_appts_", ignore_cleanup_errors=True) as td:
        tmp = Path(td)
        log_old, log_new = cc.LineLog(), cc.LineLog()
        crm, old = cc.start_old(tmp, a.snapshot, None, log_old)
        snap2 = tmp / "start.sqlite"
        with sqlite3.connect(tmp / "crm.sqlite") as src, sqlite3.connect(snap2) as dst:
            src.backup(dst)
        if migrate_sqlite.run(a.dsn, snap2, None, replace=True) != 0:
            raise SystemExit("搬到比對資料庫失敗")
        pool, gw, new, server = cc.start_new(a.dsn, tmp, log_new)
        from core import main as core_main
        from core.appts import ApptLine
        appts = ApptLine(pool, core_main.state.cases.line, core_main.state.cases, True)
        core_main.state.appts = appts
        try:
            run_all(rep, crm, old, new, pool, appts, log_old, log_new)
        finally:
            gw.kill()
            server.should_exit = True
            pool.close()
    print(f"\n比對 {rep.ok + len(rep.bad)} 項：相同 {rep.ok}、不同 {len(rep.bad)}")
    if rep.bad:
        print("不同的項目：" + "；".join(rep.bad[:40]))
    return 1 if rep.bad else 0


def run_all(rep, crm, old, new, pool, appts, log_old, log_new):
    with crm.db() as c:
        staff = [dict(r) for r in c.execute("SELECT id, role, demo, email, active FROM staff ORDER BY id")]
    with pool.connection() as c:
        for s in staff:
            if not s["email"]:
                s["email"] = f"staff{s['id']}@eval.test"
                c.execute("UPDATE app.staff SET email=%s WHERE id=%s", (s["email"], s["id"]))
        c.execute("UPDATE app.staff SET active=true")
        # 比對資料多半是虛擬個案；新系統對虛擬個案不送通知、提醒（2026-11-27，另有 core 測試），這裡兩邊都當真實個案比規則
        c.execute("UPDATE app.cases SET demo=0")
        c.execute("INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true') "
                  "ON CONFLICT (key) DO UPDATE SET value='true'")
    with crm.db() as c:
        c.execute("UPDATE staff SET active=1")
        c.execute("UPDATE cases SET demo=0")
        c.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('demo_enabled', 'true')")
    sessions = {}
    with crm.db() as c:
        for s in staff:
            sessions[s["id"]] = crm._new_session(c, s["id"], "", "eval")
    cc.clear_audit(crm, pool)
    admin = next(s for s in staff if s["role"] == "admin" and not s["demo"])
    managers = [s for s in staff if s["role"] == "manager" and s["demo"] != 1]   # 虛擬個管師（demo=2）照一般個管師
    demo = next((s for s in staff if s["demo"] == 1), None)
    m = managers[0] if managers else admin
    m2 = managers[1] if len(managers) > 1 else admin

    def req(s, method, path, body=None):
        h = {"x-real-ip": cc.IP, "x-crm": "1"}
        kw = {"headers": h, "cookies": {"crm_session": sessions[s["id"]]}}
        hn = {**h, "authorization": f"Bearer dev:{s['email']}"}
        if method == "GET":
            return old.get(path, **kw), new.get(path, headers=hn)
        return old.post(path, json=body, **kw), new.post(path, json=body, headers=hn)

    def same_resp(label, ro, rn):
        if not rep.same(f"{label} 狀態碼", ro.status_code, rn.status_code):
            print(f"    舊：{ro.text[:200]}\n    新：{rn.text[:200]}")
            return None, None
        if ro.status_code >= 400:
            d = ro.json().get("detail")
            if isinstance(d, dict):            # 重疊：舊 {"detail": {"message", "conflicts"}}；新 {"error", "conflicts"}
                rep.same(f"{label} 錯誤訊息", d.get("message"), rn.json().get("error"))
                rep.same(f"{label} 衝突清單", d.get("conflicts"), rn.json().get("conflicts"))
            else:
                rep.same(f"{label} 錯誤訊息", d, rn.json().get("error"))
            return None, None
        return ro.json(), rn.json()

    def lists(label, s, qs, times=True):
        o, n = same_resp(f"{label} 人員{s['id']} {qs}", *req(s, "GET", f"/api/appointments?{qs}"))
        if o is None:
            return
        rep.same(f"{label} 欄位", sorted(o["appointments"][0]) if o["appointments"] else [],
                 sorted(n["appointments"][0]) if n["appointments"] else [])
        rep.same(f"{label} 內容 人員{s['id']} {qs}", [norm_appt(x, times) for x in o["appointments"]],
                 [norm_appt(x, times) for x in n["appointments"]])
        rep.same(f"{label} 其他欄位 {qs}", {k: v for k, v in o.items() if k != "appointments"},
                 {k: v for k, v in n.items() if k != "appointments"})

    # ---------- 1. 列表 ----------
    print("1. 列表")
    with crm.db() as c:
        lo, hi = c.execute("SELECT min(starts_at), max(starts_at) FROM appointments").fetchone()
        case_ids = [r[0] for r in c.execute("SELECT DISTINCT case_id FROM appointments WHERE case_id IS NOT NULL "
                                            "ORDER BY case_id LIMIT 6")]
    d0 = date.fromisoformat(lo[:7] + "-01")
    months = []
    while d0.isoformat() <= hi[:10]:
        nxt = (d0.replace(day=28) + timedelta(days=4)).replace(day=1)
        months.append((d0.isoformat(), nxt.isoformat()))
        d0 = nxt
    for s in staff:
        for s0, e0 in months:
            lists("列表", s, f"start={s0}&end={e0}")
        lists("列表 120 天", s, f"start={months[0][0]}&end={(date.fromisoformat(months[0][0]) + timedelta(days=120))}")
        for cid in case_ids:
            lists("列表 個案", s, f"start={months[0][0]}&end={(date.fromisoformat(months[0][0]) + timedelta(days=120))}&case={cid}")
    for qs in ("start=2026-11-01&end=2026-11-01", "start=2026-11-01&end=2027-03-02", "start=x&end=2026-12-01",
               "start=2026-11-01"):
        # 刻意的差異：月日沒補零（start=2026-1-5）時舊系統拿字串比大小、範圍會錯，新系統照日期解析（前端一律補零）
        o, n = same_resp(f"列表錯誤 {qs}", *req(admin, "GET", f"/api/appointments?{qs}"))
        if o is not None:
            rep.same(f"列表 {qs}", [norm_appt(x) for x in o["appointments"]], [norm_appt(x) for x in n["appointments"]])

    # ---------- 2. 家屬的行程列表（LIFF 只能看） ----------
    print("2. 家屬列表")
    with crm.db() as c:
        all_cases = [r[0] for r in c.execute("SELECT id FROM cases ORDER BY id")]
    for cid in all_cases:
        rep.same(f"家屬列表 個案{cid}", crm.user_appointments(cid), appts.user_appointments(cid))

    # ---------- 3. 寫入 ----------
    print("3. 寫入")
    base = (datetime.now(TZ) + timedelta(days=8)).date()
    d = lambda n, hm: f"{base + timedelta(days=n)} {hm}"  # noqa: E731
    with crm.db() as c:
        mine = [r[0] for r in c.execute("SELECT id FROM cases WHERE owner_id=? ORDER BY id LIMIT 2", (m["id"],))]
        other = [r[0] for r in c.execute("SELECT id FROM cases WHERE owner_id IS NOT NULL AND owner_id<>? ORDER BY id "
                                         "LIMIT 1", (m["id"],))]
        max_appt = c.execute("SELECT max(id) FROM appointments").fetchone()[0]
    mc = mine[0] if mine else all_cases[0]
    oc = other[0] if other else all_cases[-1]
    A = max_appt + 1                         # 依序新增的行程 id（兩邊相同）

    def add_reply_token(cid):
        at = datetime.now(TZ) - timedelta(seconds=3)
        with crm.db() as c:
            c.execute("INSERT INTO messages (case_id, direction, kind, text, reply_token, created_at) "
                      "VALUES (?, 'in', 'text', '比對', 'rt-appt', ?)", (cid, at.strftime("%Y-%m-%dT%H:%M:%S")))
        with pool.connection() as c:
            c.execute("INSERT INTO app.messages (case_id, direction, kind, text, reply_token, created_at) "
                      "VALUES (%s, 'in', 'text', '比對', 'rt-appt', %s)", (cid, at.replace(microsecond=0)))

    ops = [
        ("新增＋通知", m, "/api/appointments", {"case_id": mc, "starts_at": d(0, "10:00"), "remind1": 1440, "remind2": 60,
                                              "place": "到府訪視", "note": " 帶健保卡 ", "notify": True}, {}),
        ("重疊", m, "/api/appointments", {"case_id": mc, "starts_at": d(0, "10:30"), "duration": 30}, {}),
        ("重疊仍儲存（待確認）", m, "/api/appointments", {"case_id": mc, "starts_at": d(0, "10:30"), "status": "requested",
                                                    "allow_overlap": True, "remind1": "1440"}, {}),
        ("新案（沒有個案）", admin, "/api/appointments", {"kind": "new", "person": " 張先生 ", "starts_at": d(1, "09:00"),
                                                       "remind1": 60, "notify": True}, {}),
        ("其他", m, "/api/appointments", {"kind": "other", "person": "開會", "starts_at": d(0, "13:00"), "duration": "45"}, {}),
        ("家訪沒有個案", m, "/api/appointments", {"kind": "home", "starts_at": d(2, "10:00")}, {}),
        ("複評沒有個案", m, "/api/appointments", {"starts_at": d(2, "10:00")}, {}),
        ("新案沒有姓名", m, "/api/appointments", {"kind": "new", "starts_at": d(2, "10:00")}, {}),
        ("其他沒有事由", m, "/api/appointments", {"kind": "other", "person": "  ", "starts_at": d(2, "10:00")}, {}),
        ("時間太早", m, "/api/appointments", {"case_id": mc, "starts_at": d(2, "07:55")}, {}),
        ("時間太晚", m, "/api/appointments", {"case_id": mc, "starts_at": d(2, "20:05")}, {}),
        ("不是 5 分鐘", m, "/api/appointments", {"case_id": mc, "starts_at": d(2, "10:03")}, {}),
        ("日期錯", m, "/api/appointments", {"case_id": mc, "starts_at": "2026-02-30 10:00"}, {}),
        ("時長太短", m, "/api/appointments", {"case_id": mc, "starts_at": d(2, "10:00"), "duration": 5}, {}),
        ("時長錯", m, "/api/appointments", {"case_id": mc, "starts_at": d(2, "10:00"), "duration": "abc"}, {}),
        ("提醒錯", m, "/api/appointments", {"case_id": mc, "starts_at": d(2, "10:00"), "remind1": 30}, {}),
        ("狀態錯", m, "/api/appointments", {"case_id": mc, "starts_at": d(2, "10:00"), "status": "x"}, {}),
        ("類型錯", m, "/api/appointments", {"case_id": mc, "starts_at": d(2, "10:00"), "kind": "x"}, {}),
        ("個案錯", m, "/api/appointments", {"case_id": "abc", "starts_at": d(2, "10:00")}, {}),
        ("別人的個案", m, "/api/appointments", {"case_id": oc, "starts_at": d(2, "10:00")}, {}),
        ("不存在的個案", admin, "/api/appointments", {"case_id": 999999, "starts_at": d(2, "10:00")}, {}),
        ("已取消不檢查重疊", m, "/api/appointments", {"case_id": mc, "starts_at": d(0, "10:00"), "status": "cancelled"}, {}),
        ("改時間＋通知", m, f"/api/appointments/{A}", {"starts_at": d(0, "11:00"), "notify": 1}, {}),
        ("確認＋重疊", m, f"/api/appointments/{A + 1}", {"status": "confirmed", "notify": True}, {}),
        ("確認仍儲存＋通知（回覆憑證）", m, f"/api/appointments/{A + 1}",
         {"status": "confirmed", "notify": True, "allow_overlap": True}, {"reply": mc}),
        ("新案補連結＋通知", admin, f"/api/appointments/{A + 2}", {"case_id": mc, "remind1": 1440, "notify": True}, {}),
        ("改地點不通知", m, f"/api/appointments/{A}", {"place": "電話訪談"}, {}),
        ("只改備註、通知（不需要通知）", m, f"/api/appointments/{A}", {"staff_note": "內部備註", "notify": True}, {}),
        ("改方式＋通知（回覆被拒改推送）", m, f"/api/appointments/{A}", {"place": "視訊訪談", "notify": True},
         {"reply": mc, "fail": {"/message/reply": 400}}),
        ("改時間＋通知（推送失敗）", m, f"/api/appointments/{A}", {"starts_at": d(0, "11:30"), "notify": True},
         {"fail": {"/message/push": 403}}),
        ("改時長錯", m, f"/api/appointments/{A}", {"duration": 0}, {}),
        ("別人改", m2, f"/api/appointments/{A}", {"note": "x"}, {}),
        ("不存在", m, "/api/appointments/999999", {"note": "x"}, {}),
        ("取消＋通知", m, f"/api/appointments/{A}", {"status": "cancelled", "notify": "yes"}, {}),
        ("完成", m, f"/api/appointments/{A + 1}", {"status": "done"}, {}),
        ("舊行程改備註", admin, f"/api/appointments/{max_appt}", {"note": "比對備註"}, {}),
    ]
    if demo:
        ops += [("展示帳號新增", demo, "/api/appointments", {"case_id": mc, "starts_at": d(3, "10:00")}, {}),
                ("展示帳號刪除", demo, f"/api/appointments/{A}/delete", {}, {})]
    for label, s, path, body, opt in ops:
        if opt.get("reply"):
            add_reply_token(opt["reply"])
        log_old.fail = log_new.fail = opt.get("fail", {})
        o, n = same_resp(f"寫入 {label}", *req(s, "POST", path, body))
        if o is not None:
            rep.same(f"寫入回應 {label}", o, n)
        rep.same(f"寫入 LINE 請求 {label}", log_old.calls, log_new.calls)
        log_old.calls.clear(), log_new.calls.clear()
        log_old.fail = log_new.fail = {}
    compare_state(rep, crm, pool, "寫入之後")
    lists("寫入後列表", m, f"start={base - timedelta(days=1)}&end={base + timedelta(days=10)}", times=False)
    lists("寫入後列表", admin, f"start={base - timedelta(days=1)}&end={base + timedelta(days=10)}", times=False)

    # ---------- 4. 到期提醒 ----------
    print("4. 提醒")
    with crm.db() as c:
        R = c.execute("SELECT max(id) FROM appointments").fetchone()[0] + 1     # 提醒用行程的第一筆 id
    with crm.db() as c:
        unfollowed = c.execute("SELECT id FROM cases WHERE id<>? ORDER BY id LIMIT 1", (mc,)).fetchone()[0]
        c.execute("UPDATE cases SET followed=0 WHERE id=?", (unfollowed,))
    with pool.connection() as c:
        c.execute("UPDATE app.cases SET followed=false WHERE id=%s", (unfollowed,))
    rem_ops = [
        (admin, {"case_id": mc, "starts_at": d(4, "14:00"), "remind1": 1440, "remind2": 180, "allow_overlap": True}),
        (admin, {"case_id": mc, "starts_at": d(4, "09:00"), "remind1": 180, "allow_overlap": True}),   # → 前一晚 20:00
        (admin, {"case_id": mc, "starts_at": d(4, "08:00"), "remind1": 60, "remind2": 180, "allow_overlap": True}),  # 同時間
        (admin, {"case_id": unfollowed, "starts_at": d(4, "15:00"), "remind1": 1440, "allow_overlap": True}),        # 已封鎖
        (admin, {"case_id": mc, "starts_at": d(4, "16:00"), "remind1": 1440, "status": "requested", "allow_overlap": True}),
    ]
    for s, body in rem_ops:
        o, n = same_resp(f"提醒行程 {body['starts_at']}", *req(s, "POST", "/api/appointments", body))
        if o is not None:
            rep.same("提醒行程回應", o, n)
    url = ""
    line_old = cc.FakeOldLine(log_old)
    flex_old = sys.modules["line_flex"]

    def old_send(t):
        """同 line_bot.send_due_reminders（不載入 line_bot）。"""
        sent = 0
        for a_, k in crm.due_reminders(t):
            if not crm.claim_reminder(a_["id"], k):
                continue
            alt = flex_old.appt_alt("remind", a_["label"])
            try:
                line_old.push(crm.case_line_user(a_["case_id"]),
                                        [flex_old.flex_message(flex_old.appt_bubble("remind", a_, url), alt)])
            except Exception:
                continue
            crm.add_message(a_["case_id"], "bot", "text", f"[訪談提醒卡] {alt}", delivery="push")
            sent += 1
        return sent
    times = [(3, "07:59:30"), (3, "14:00:20"), (3, "14:05:00"), (3, "20:00:10"), (3, "20:01:00"), (4, "07:00:00"),
             (4, "11:00:05"), (4, "13:00:00"), (4, "15:30:00")]
    for i, (n_, hms) in enumerate(times):
        t = datetime.fromisoformat(f"{base + timedelta(days=n_)}T{hms}")
        so = old_send(t)
        sn = appts.run_reminders(t.replace(tzinfo=TZ))["sent"]
        rep.same(f"提醒 {n_}/{hms} 送出數", so, sn)
        rep.same(f"提醒 {n_}/{hms} LINE 請求", log_old.calls, log_new.calls)
        log_old.calls.clear(), log_new.calls.clear()
        if i == 1:     # 第一次提醒送出後：只改備註沿用送出紀錄、改時間重來
            for body in ({"note": "改備註"}, {"starts_at": d(4, "14:30")}, {"starts_at": d(4, "14:00")}):
                o, n = same_resp(f"提醒後修改 {body}", *req(admin, "POST", f"/api/appointments/{R}", {**body, "allow_overlap": True}))
                if o is not None:
                    rep.same(f"提醒後修改回應 {body}", o, n)
            compare_state(rep, crm, pool, "提醒後修改")
    compare_state(rep, crm, pool, "提醒之後")

    # ---------- 5. 刪除 ----------
    print("5. 刪除")
    for label, s, aid in [("別人刪", m2, A + 3), ("刪除", m, A + 3), ("不存在", m, 999999), ("管理員刪新案", admin, A + 2)]:
        o, n = same_resp(f"刪除 {label}", *req(s, "POST", f"/api/appointments/{aid}/delete", {}))
        if o is not None:
            rep.same(f"刪除回應 {label}", o, n)
    compare_state(rep, crm, pool, "刪除之後")


APPT_COLS = ("id, case_id, kind, person, starts_at, duration, place, note, staff_note, status, created_by, staff_id, "
             "remind1, remind2, remind1_at, remind2_at, remind1_sent, remind2_sent, plan_sent_on, plan_effective, plan_late_reason")


def compare_state(rep, crm, pool, label):
    cc.compare_state(rep, crm, pool, label)
    with crm.db() as c:
        o = [norm_appt(dict(r)) for r in c.execute(f"SELECT {APPT_COLS} FROM appointments ORDER BY id")]
    loc = lambda col: f"to_char({col} AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD HH24:MI') AS {col}"  # noqa: E731
    sent = lambda n: f"CASE WHEN remind{n}_skipped THEN 'skipped' WHEN remind{n}_sent IS NULL THEN NULL ELSE 'x' END AS remind{n}_sent"  # noqa: E731
    cols = APPT_COLS.replace("starts_at", loc("starts_at")).replace("remind1_at", loc("remind1_at")) \
        .replace("remind2_at", loc("remind2_at")).replace("remind1_sent", sent(1)).replace("remind2_sent", sent(2)) \
        .replace("plan_sent_on", "plan_sent_on::text").replace("plan_effective", "plan_effective::text")
    with pool.connection() as c:
        n = [norm_appt(dict(r)) for r in c.execute(f"SELECT {cols} FROM app.appointments ORDER BY id")]
    rep.same(f"{label}：appointments", o, n)


if __name__ == "__main__":
    sys.exit(main())
