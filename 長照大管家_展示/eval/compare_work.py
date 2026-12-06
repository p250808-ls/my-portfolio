r"""階段 ⑤ 新舊比對：工作管理、流程待辦、期限、儀表板、每日推播。

這些規則都跟「今天」有關，所以兩邊固定同一個「今天」：
  ・舊程式：同一個程序裡把 crm_store 的 date／datetime 換成固定時間的版本（不改舊專案檔案）。
  ・新程式：gateway 讀 FAKE_NOW（只在 AUTH_MODE=dev 有效），每換一個「今天」重啟一次 gateway。

步驟：
  1. 在兩邊的比對資料庫做相同的設定（補班日、幾位非虛擬個案指派給個管師、一位個管師綁 LINE），推播紀錄清空。
  2. 固定 2026-11-26 09:00，做各種寫入（電訪、AA02 登打、照顧計畫送出、上次計畫生效日、流程每種動作，含錯誤與權限），比回應。
  3. 固定多個「今天」（月初、20 日、月底、國定假日、補班日、週末、跨年），比每位人員的工作統計（多個月份）、每位個案的本月工作、
     行事曆期限、流程列表、儀表板（本月／近 3 個月）、推播預覽。
  4. 推播時間窗：08:29、08:30、10:29、10:30、週末、國定假日、補班日；一天只送一次；推播開關。比「該不該送」與送到 LINE 的內容。
  5. 比寫入後的資料表與稽核紀錄。

    uv run --directory services/core python ../../eval/compare_work.py --dsn postgresql://postgres:postgres@localhost:5433/cmptest

資料含個資：結果只印筆數與不一致的位置，不寫檔。
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import compare_cases as cc  # noqa: E402  （先設好 TZ）

ROOT = cc.ROOT
TZ = cc.TZ
WRITE_DAY = "2026-11-26 09:00"
READ_DAYS = ["2026-11-02 09:00", "2026-11-20 09:00", "2026-11-23 09:00", WRITE_DAY, "2026-11-30 09:00", "2026-12-01 09:00",
             "2026-12-19 09:00", "2026-12-25 09:00", "2026-12-26 09:00", "2027-01-04 09:00"]
PUSH_TIMES = ["2026-12-21 08:29", "2026-12-21 08:30", "2026-12-21 10:29", "2026-12-21 10:30", "2026-12-22 08:31",
              "2026-12-26 09:00", "2026-12-25 09:00", "2026-12-19 09:00"]
MAKEUP = "2026-12-19"


# ---------------------------------------------------------------- 固定舊程式的「今天」
FIX = {"t": _dt.datetime(2026, 11, 26, 9, 0)}


class FakeDate(_dt.date):
    @classmethod
    def today(cls):
        t = FIX["t"]
        return cls(t.year, t.month, t.day)


class FakeDateTime(_dt.datetime):
    @classmethod
    def now(cls, tz=None):
        t = FIX["t"]
        return cls(t.year, t.month, t.day, t.hour, t.minute, t.second) if tz is None else t.replace(tzinfo=TZ).astimezone(tz)


def freeze_old(crm, when: str):
    FIX["t"] = _dt.datetime.strptime(when, "%Y-%m-%d %H:%M")
    crm.date = FakeDate
    crm.datetime = FakeDateTime
    crm._WP["t"] = 0.0                      # 期限參數快取（10 秒）用真實時間，換日時清掉


# ---------------------------------------------------------------- 新系統：core 只開一次，gateway 每個「今天」重開
def start_core(dsn: str, tmp: Path, log):
    from dataclasses import replace

    import uvicorn

    from core import main
    from core.appts import ApptLine
    from core.cases import CaseLine
    from core.config import Settings
    from core.db import make_pool
    from core.files import LocalFiles
    pool = make_pool(dsn, "eval")
    pool.open(wait=True)
    main.state.settings = replace(Settings.from_env(), internal_token=cc.TOKEN)
    main.state.app_pool = pool
    main.state.files = LocalFiles(tmp / "new_files")
    line = cc.new_line_client(log)
    main.state.cases = CaseLine(pool, line)
    main.state.appts = ApptLine(pool, line, main.state.cases, True)
    port = cc.free_port()
    server = uvicorn.Server(uvicorn.Config(main.app, host="127.0.0.1", port=port, lifespan="off", log_level="warning"))
    threading.Thread(target=server.run, daemon=True).start()
    return pool, port, server


class Gateway:
    def __init__(self, dsn: str, core_port: int):
        self.dsn, self.core_port, self.proc, self.client = dsn, core_port, None, None

    def start(self, when: str):
        import httpx
        self.stop()
        port = cc.free_port()
        env = {**os.environ, "TZ": "Asia/Taipei", "AUTH_MODE": "dev", "DATABASE_URL": self.dsn,
               "CORE_URL": f"http://127.0.0.1:{self.core_port}", "INTERNAL_TOKEN": cc.TOKEN, "PORT": str(port),
               "WEB_ORIGINS": "http://localhost:5173", "FAKE_NOW": when}
        for k in ("RAILWAY_ENVIRONMENT", "RAILWAY_ENVIRONMENT_NAME", "NODE_ENV", "LINE_CHANNEL_SECRET"):
            env.pop(k, None)
        npx = "npx.cmd" if os.name == "nt" else "npx"
        self.proc = subprocess.Popen([npx, "tsx", "src/main.ts"], cwd=ROOT / "apps" / "gateway", env=env,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        base = f"http://127.0.0.1:{port}"
        for _ in range(120):
            try:
                if httpx.get(base + "/healthz", timeout=1).status_code == 200:
                    break
            except httpx.HTTPError:
                time.sleep(0.5)
        else:
            self.stop()
            raise SystemExit("gateway 沒有啟動")
        self.client = httpx.Client(base_url=base, timeout=120)
        return self.client

    def stop(self):
        if self.proc:
            if os.name == "nt":                 # npx.cmd 底下還有 node：連子程序一起結束
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(self.proc.pid)], capture_output=True)
            else:
                self.proc.kill()
            self.proc = None


# ---------------------------------------------------------------- 正規化
def norm(v, key=""):
    """建立／更新時間：舊的是固定的「今天」、新的是資料庫的 now()，只比有沒有。"""
    if isinstance(v, dict):
        return {k: norm(x, k) for k, x in v.items()}
    if isinstance(v, list):
        return [norm(x) for x in v]
    if key in ("created_at", "updated_at", "sent_at"):
        return v is not None
    if key in ("remind1_sent", "remind2_sent"):
        return None if v is None else ("skipped" if v == "skipped" else "sent")
    if key in ("followed",) and v is not None:
        return bool(v)
    return v


def main() -> int:
    import logging
    logging.getLogger("httpx").setLevel(logging.WARNING)
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dsn", required=True, help="比對用的 Postgres（已套用 db/migrations；內容會被清掉）")
    default_snap = Path(os.environ.get("LOCALAPPDATA", "")) / "longcare_snapshot"
    ap.add_argument("--snapshot", type=Path, default=default_snap / "crm.sqlite")
    ap.add_argument("--days", default="", help="只跑這些「今天」（逗號分隔，例：2026-11-20），預設全部")
    a = ap.parse_args()
    if ROOT in a.snapshot.resolve().parents:
        raise SystemExit("快照不可放在新專案資料夾裡")
    sys.path.insert(0, str(ROOT / "tools"))
    import migrate_sqlite

    rep = cc.Report()
    with tempfile.TemporaryDirectory(prefix="cmp_work_", ignore_cleanup_errors=True) as td:
        tmp = Path(td)
        log_old, log_new = cc.LineLog(), cc.LineLog()
        crm, old = cc.start_old(tmp, a.snapshot, None, log_old)
        snap2 = tmp / "start.sqlite"
        with sqlite3.connect(tmp / "crm.sqlite") as src, sqlite3.connect(snap2) as dst:
            src.backup(dst)
        if migrate_sqlite.run(a.dsn, snap2, None, replace=True) != 0:
            raise SystemExit("搬到比對資料庫失敗")
        pool, core_port, server = start_core(a.dsn, tmp, log_new)
        gw = Gateway(a.dsn, core_port)
        days = [d for d in READ_DAYS if not a.days or d[:10] in a.days.split(",")]
        try:
            run_all(rep, crm, old, gw, pool, log_old, log_new, days)
        finally:
            gw.stop()
            server.should_exit = True
            pool.close()
    print(f"\n比對 {rep.ok + len(rep.bad)} 項：相同 {rep.ok}、不同 {len(rep.bad)}")
    if rep.bad:
        print("不同的項目：" + "；".join(rep.bad[:40]))
    return 1 if rep.bad else 0


def setup(crm, pool):
    """兩邊做一樣的設定。回傳 (人員, 真實個案 ids)。"""
    with crm.db() as c:
        staff = [dict(r) for r in c.execute("SELECT id, role, demo, email, active, line_case_id FROM staff ORDER BY id")]
        real = [r[0] for r in c.execute("SELECT id FROM cases WHERE COALESCE(demo,0)=0 ORDER BY id")]
    managers = [s for s in staff if s["role"] == "manager" and s["demo"] != 1]
    m = managers[0]
    # 真實個案：前兩位給第一位個管師、第三位給第二位、其他不指派（測「未指派」清單）；第一位個管師綁 LINE（用最後一位真實個案）
    owners = {cid: (m["id"] if i < 2 else (managers[1]["id"] if i == 2 and len(managers) > 1 else None)) for i, cid in enumerate(real)}
    bind = real[-1] if len(real) > 3 else None
    settings = {"makeup_days": [MAKEUP], "makeup_names": {MAKEUP: "補班"}}
    with crm.db() as c:
        c.execute("UPDATE staff SET active=1")
        c.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('demo_enabled', 'true')")
        for k, v in settings.items():
            c.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", (k, json.dumps(v, ensure_ascii=False)))
        for cid, o in owners.items():
            c.execute("UPDATE cases SET owner_id=? WHERE id=?", (o, cid))
        if bind:
            c.execute("UPDATE staff SET line_case_id=? WHERE id=?", (bind, m["id"]))
        c.execute("DELETE FROM push_log")
    with pool.connection() as c:
        for s in staff:
            if not s["email"]:
                s["email"] = f"staff{s['id']}@eval.test"
                c.execute("UPDATE app.staff SET email=%s WHERE id=%s", (s["email"], s["id"]))
        c.execute("UPDATE app.staff SET active=true")
        c.execute("INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true') ON CONFLICT (key) DO UPDATE SET value='true'")
        for k, v in settings.items():
            c.execute("INSERT INTO app.settings (key, value) VALUES (%s, %s) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
                      (k, json.dumps(v, ensure_ascii=False)))
        for cid, o in owners.items():
            c.execute("UPDATE app.cases SET owner_id=%s WHERE id=%s", (o, cid))
        if bind:
            c.execute("UPDATE app.staff SET line_case_id=%s WHERE id=%s", (bind, m["id"]))
        c.execute("TRUNCATE app.push_log")
    return staff, real


def run_all(rep, crm, old, gw, pool, log_old, log_new, days):
    staff, real = setup(crm, pool)
    admin = next(s for s in staff if s["role"] == "admin" and not s["demo"])
    managers = [s for s in staff if s["role"] == "manager" and s["demo"] != 1]
    demo = next((s for s in staff if s["demo"] == 1), None)
    m, m2 = managers[0], (managers[1] if len(managers) > 1 else admin)
    people = [admin, *managers] + ([demo] if demo else [])
    cc.clear_audit(crm, pool)
    ctx = {"new": None, "sessions": {}}

    def at(when):
        freeze_old(crm, when)
        with crm.db() as c:               # 登入期限照固定時間算：每個「今天」重新登入
            ctx["sessions"] = {s["id"]: crm._new_session(c, s["id"], "", "eval") for s in staff}
            c.execute("DELETE FROM audit WHERE action='login'")      # 比對工具自己的登入，不算
        ctx["new"] = gw.start(when)
        print(f"— 今天＝{when}")

    def req(s, method, path, body=None):
        h = {"x-real-ip": cc.IP, "x-crm": "1"}
        kw = {"headers": h, "cookies": {"crm_session": ctx["sessions"][s["id"]]}}
        hn = {**h, "authorization": f"Bearer dev:{s['email']}"}
        new = ctx["new"]
        if method == "GET":
            return old.get(path, **kw), new.get(path, headers=hn)
        return old.post(path, json=body, **kw), new.post(path, json=body, headers=hn)

    def same_resp(label, ro, rn, drop=()):
        if not rep.same(f"{label} 狀態碼", ro.status_code, rn.status_code):
            print(f"    舊：{ro.text[:200]}\n    新：{rn.text[:200]}")
            return None, None
        if ro.status_code >= 400:
            rep.same(f"{label} 錯誤訊息", ro.json().get("detail"), rn.json().get("error"))
            return None, None
        o, n = ro.json(), rn.json()
        for k in drop:
            o.pop(k, None)
            n.pop(k, None)
        rep.same(label, norm(o), norm(n))
        return o, n

    def w(label, s, path, body=None):
        return same_resp(f"寫入 {label}", *req(s, "POST", path, body))

    # ================= 2. 寫入（固定 2026-11-26 09:00） =================
    at(WRITE_DAY)
    mine = real[0]
    others = real[2] if len(real) > 2 else None
    with crm.db() as c:
        home_unsent = c.execute(f"SELECT a.id FROM appointments a WHERE {crm.HOME_SQL} AND a.status='done' "
                                "AND a.plan_sent_on IS NULL ORDER BY a.id LIMIT 1").fetchone()
        other_appt = c.execute("SELECT id FROM appointments WHERE kind='other' ORDER BY id LIMIT 1").fetchone()
        done_call = c.execute("SELECT id, case_id, staff_id FROM calls WHERE result='done' ORDER BY id DESC LIMIT 1").fetchone()
        nd_call = c.execute("SELECT id FROM calls WHERE result<>'done' ORDER BY id LIMIT 1").fetchone()
        demo_case = c.execute("SELECT id, owner_id FROM cases WHERE demo=1 AND owner_id IS NOT NULL ORDER BY id LIMIT 1").fetchone()
    # 電訪
    w("電訪 完成", m, f"/api/cases/{mine}/calls", {"called_at": "2026-11-25 10:00", "result": "done", "note": " 家屬接聽 "})
    w("電訪 未接（T 格式、不補零）", m, f"/api/cases/{mine}/calls", {"called_at": "2026-11-26T8:5", "result": "no_answer"})
    w("電訪 未來", m, f"/api/cases/{mine}/calls", {"called_at": "2026-11-26 09:06", "result": "done"})
    w("電訪 5 分鐘內不算未來", m, f"/api/cases/{mine}/calls", {"called_at": "2026-11-26 09:05", "result": "busy"})
    w("電訪 格式", m, f"/api/cases/{mine}/calls", {"called_at": "11/25", "result": "done"})
    w("電訪 結果", m, f"/api/cases/{mine}/calls", {"called_at": "2026-11-25 10:00", "result": "x"})
    if others:
        w("電訪 別人的個案", m, f"/api/cases/{others}/calls", {"called_at": "2026-11-25 10:00", "result": "done"})
    w("電訪 虛擬個案（管理員）", admin, f"/api/cases/{demo_case['id']}/calls", {"called_at": "2026-11-20 10:00", "result": "done"})
    if demo:
        w("電訪 展示帳號", demo, f"/api/cases/{mine}/calls", {"called_at": "2026-11-25 10:00", "result": "done"})
    with crm.db() as c:
        new_call = c.execute("SELECT id FROM calls WHERE case_id=? AND result='done' ORDER BY id DESC LIMIT 1", (mine,)).fetchone()["id"]
    # AA02 登打（11/25 電訪 → 隔天起 3 個工作日＝ 11/28 以後）
    w("登打 今天", m, f"/api/calls/{new_call}/keyin", {"keyed_on": "2026-11-26"})
    w("登打 取消", m, f"/api/calls/{new_call}/keyin", {"keyed_on": ""})
    w("登打 早於電訪", m, f"/api/calls/{new_call}/keyin", {"keyed_on": "2026-11-24"})
    w("登打 未來", m, f"/api/calls/{new_call}/keyin", {"keyed_on": "2026-11-27"})
    w("登打 格式", m, f"/api/calls/{new_call}/keyin", {"keyed_on": "2026/11/26"})
    w("登打 逾期沒說明", admin, f"/api/calls/{done_call['id']}/keyin", {"keyed_on": "2026-11-26"})
    w("登打 逾期有說明", admin, f"/api/calls/{done_call['id']}/keyin", {"keyed_on": "2026-11-26", "late_reason": "  系統維護 "})
    if nd_call:
        w("登打 不是完成的電訪", admin, f"/api/calls/{nd_call['id']}/keyin", {"keyed_on": "2026-11-26"})
    w("登打 找不到", admin, "/api/calls/999999/keyin", {"keyed_on": "2026-11-26"})
    # 照顧計畫送出
    if home_unsent:
        hid = home_unsent["id"]
        w("計畫 早於家訪", admin, f"/api/appointments/{hid}/plan", {"plan_sent_on": "2000-01-01"})
        w("計畫 逾期沒說明", admin, f"/api/appointments/{hid}/plan", {"plan_sent_on": "2026-11-26"})
        w("計畫 逾期有說明＋生效日", admin, f"/api/appointments/{hid}/plan",
          {"plan_sent_on": "2026-11-26", "plan_effective": "2026-11-27", "late_reason": "等家屬簽名"})
        w("計畫 格式", admin, f"/api/appointments/{hid}/plan", {"plan_sent_on": "x"})
    if other_appt:
        w("計畫 不是家訪", admin, f"/api/appointments/{other_appt['id']}/plan", {"plan_sent_on": "2026-11-26"})
    w("計畫 找不到", admin, "/api/appointments/999999/plan", {"plan_sent_on": "2026-11-26"})
    # 上次計畫生效日
    w("生效日 設定", m, f"/api/cases/{mine}/plan_base", {"plan_base": "2026-05-20"})
    w("生效日 未來", m, f"/api/cases/{mine}/plan_base", {"plan_base": "2026-11-27"})
    w("生效日 格式", m, f"/api/cases/{mine}/plan_base", {"plan_base": "5/20"})
    if len(real) > 1:
        w("生效日 清除", m, f"/api/cases/{real[1]}/plan_base", {"plan_base": ""})
    # 流程：新增（各種類型與錯誤）
    F = "/api/flows"
    for label, s, body in [
        ("沒選類型", m, {}),
        ("不認得的類型", m, {"kind": "x"}),
        ("出院 沒個案", m, {"kind": "discharge"}),
        ("新案 只有姓名", m, {"kind": "new_case", "person": " 張先生 ", "start_on": "2026-11-24"}),
        ("新案 沒派案日", m, {"kind": "new_case", "case_id": mine}),
        ("新案 未來", m, {"kind": "new_case", "case_id": mine, "start_on": "2026-11-28"}),
        ("新案 明天可以", m, {"kind": "new_case", "case_id": mine, "start_on": "2026-11-27"}),
        ("新案 有個案", m, {"kind": "new_case", "case_id": mine, "start_on": "2026-11-20", "note": "急"}),
        ("出院 預定", m, {"kind": "discharge", "case_id": mine, "planned_on": "2026-11-28", "hospital": "某醫院"}),
        ("出院 已出院", admin, {"kind": "discharge", "case_id": demo_case["id"], "actual_on": "2026-11-24"}),
        ("出院 沒日期", m, {"kind": "discharge", "case_id": mine}),
        ("派案 沒項目", m, {"kind": "refer_b", "case_id": mine, "start_on": "2026-11-20", "items": ["", " "]}),
        ("派案", m, {"kind": "refer_b", "case_id": mine, "start_on": "2026-11-20", "items": ["居服", "交通接送", "喘息"]}),
        ("計畫異動 沒日期", m, {"kind": "plan_change", "case_id": mine, "items": ["居服"]}),
        ("計畫異動", admin, {"kind": "plan_change", "case_id": demo_case["id"], "start_on": "2026-11-25", "items": ["個案家屬"]}),
        ("事件 沒類型", m, {"kind": "event", "case_id": mine}),
        ("事件 特殊案況", m, {"kind": "event", "case_id": mine, "type": "special"}),
        ("事件 搬遷", m, {"kind": "event", "case_id": mine, "type": "move_once", "start_on": "2026-11-01"}),
        ("日期格式", m, {"kind": "new_case", "case_id": mine, "start_on": "11/20"}),
        *([("別人的個案", m, {"kind": "event", "case_id": others, "type": "condition"})] if others else []),
        *([("展示帳號", demo, {"kind": "event", "case_id": mine, "type": "condition"})] if demo else []),
    ]:
        w(f"流程新增 {label}", s, F, body)
    with crm.db() as c:
        fl = {r["kind"] + ("_nocase" if not r["case_id"] else ""): r["id"] for r in c.execute("SELECT id, kind, case_id FROM flows ORDER BY id")}
    disc, refer, nc0 = fl.get("discharge"), fl.get("refer_b"), fl.get("new_case_nocase")
    acts = [
        ("電話通知 預定日", m, disc, {"action": "log", "at": "2026-11-25 15:00", "who": "某醫院出院準備", "planned_on": "2026-11-29"}),
        ("電話通知 只有內容", m, disc, {"action": "log", "text": "延後出院"}),
        ("電話通知 都沒有", m, disc, {"action": "log"}),
        ("電話通知 時間格式", m, disc, {"action": "log", "at": "昨天", "text": "x"}),
        ("實際出院日 未來", m, disc, {"action": "actual", "actual_on": "2026-11-27"}),
        ("實際出院日", m, disc, {"action": "actual", "actual_on": "2026-11-25"}),
        ("勾選 超出範圍", m, refer, {"action": "item", "index": 9, "done_on": "2026-11-25"}),
        ("勾選", m, refer, {"action": "item", "index": 0, "done_on": "2026-11-25"}),
        ("加項目 空白", m, refer, {"action": "add_item", "name": " "}),
        ("加項目", m, refer, {"action": "add_item", "name": "輔具"}),
        ("完成 未來", m, refer, {"action": "done", "done_on": "2026-11-27"}),
        ("完成", m, refer, {"action": "done", "done_on": "2026-11-26", "late_reason": "等照專", "note": "已全部派案"}),
        ("取消完成", m, refer, {"action": "undo"}),
        ("編輯 必填日期", m, nc0, {"action": "edit", "start_on": ""}),
        ("編輯 連結個案", m, nc0, {"action": "edit", "case_id": mine, "note": "已加 LINE"}),
        ("不認得的動作", m, disc, {"action": "x"}),
        ("取消", m, fl.get("event"), {"action": "cancel"}),
    ]
    for label, s, fid, body in acts:
        if fid:
            w(f"流程 {label}", s, f"/api/flows/{fid}", body)
    if disc:
        w("流程 別人的", m2, f"/api/flows/{disc}", {"action": "done"})
    w("流程 找不到", admin, "/api/flows/999999", {"action": "done"})
    # 推播預覽（管理員；傳給自己）
    same_resp("推播預覽", *req(admin, "POST", "/api/push/preview", {}))
    same_resp("推播預覽 個管師不能用", *req(m, "POST", "/api/push/preview", {}))
    log_old.calls.clear(), log_new.calls.clear()
    same_resp("推播預覽 傳給自己", *req(admin, "POST", "/api/push/preview", {"send": 1}))
    rep.same("推播預覽 傳給自己 LINE", [(c[1], c[2]) for c in log_old.calls], [(c[1], c[2]) for c in log_new.calls])
    # 刪除電訪放最後（舊 SQLite 會重用最大的 id）
    w("刪除電訪 別人記的（個管師）", m, f"/api/calls/{done_call['id']}/delete", {}) if done_call["staff_id"] != m["id"] else None
    w("刪除電訪 自己記的", m, f"/api/calls/{new_call}/delete", {})
    w("刪除電訪 找不到", m, "/api/calls/999999/delete", {})
    cc.compare_audit(rep, crm, pool, "寫入後")
    compare_tables(rep, crm, pool)

    # ================= 3. 固定多個「今天」比讀取 =================
    with crm.db() as c:
        all_cases = [r[0] for r in c.execute("SELECT id FROM cases WHERE owner_id IS NOT NULL ORDER BY id")]
    for when in days:
        at(when)
        today = when[:10]
        y, mo = int(today[:4]), int(today[5:7])
        prev = f"{y - (mo == 1)}-{(mo - 2) % 12 + 1:02d}"
        nxt = f"{y + (mo == 12)}-{mo % 12 + 1:02d}"
        for s in people:
            for month in ("", today[:7], prev, nxt, "abc"):
                same_resp(f"{today} 工作統計 人員{s['id']} 月份{month or '（本月）'}", *req(s, "GET", f"/api/work?month={month}"))
            same_resp(f"{today} 期限 人員{s['id']}", *req(s, "GET", f"/api/deadlines?start={today[:7]}-01&end={nxt}-15"))
            same_resp(f"{today} 流程 人員{s['id']}", *req(s, "GET", "/api/flows"))
            same_resp(f"{today} 流程含完成 人員{s['id']}", *req(s, "GET", "/api/flows?done=1"))
        for o in managers:
            same_resp(f"{today} 工作統計 管理員看人員{o['id']}", *req(admin, "GET", f"/api/work?owner={o['id']}"))
            same_resp(f"{today} 流程 管理員看人員{o['id']}", *req(admin, "GET", f"/api/flows?owner={o['id']}"))
        same_resp(f"{today} 工作統計 個管師看別人", *req(m, "GET", f"/api/work?owner={admin['id']}"))
        same_resp(f"{today} 流程 個案", *req(m, "GET", f"/api/flows?case={mine}&done=1"))
        for cid in all_cases:
            same_resp(f"{today} 個案{cid} 本月工作", *req(admin, "GET", f"/api/cases/{cid}/work"), drop=("notices",))
        same_resp(f"{today} 個案{mine} 下個月工作", *req(m, "GET", f"/api/cases/{mine}/work?month={nxt}"), drop=("notices",))
        if others:
            same_resp(f"{today} 個案 沒權限", *req(m, "GET", f"/api/cases/{others}/work"))
        same_resp(f"{today} 儀表板 本月", *req(admin, "GET", "/api/dashboard"))
        same_resp(f"{today} 儀表板 近 3 個月", *req(admin, "GET", "/api/dashboard?range=3m"))
        same_resp(f"{today} 儀表板 個管師", *req(m, "GET", "/api/dashboard"))
        same_resp(f"{today} 推播預覽", *req(admin, "POST", "/api/push/preview", {}))
    cc.clear_audit(crm, pool)

    # ================= 4. 推播時間窗、一天一次、開關 =================
    for when in PUSH_TIMES + ["2026-12-21 09:00"]:
        at(when)
        log_old.calls.clear(), log_new.calls.clear()
        due_old = old_daily_push(crm, cc.FakeOldLine(log_old))
        rn = ctx["new"].post("/internal/daily-push/run", headers={"x-internal-token": cc.TOKEN})
        rep.same(f"推播 {when} 該不該送", due_old, rn.json().get("due") and not rn.json().get("already"))
        rep.same(f"推播 {when} LINE 內容", [(c[1], c[2]) for c in log_old.calls], [(c[1], c[2]) for c in log_new.calls])
    # 推播關閉
    with crm.db() as c:
        c.execute("DELETE FROM push_log")
        c.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('push_enabled', 'false')")
    with pool.connection() as c:
        c.execute("TRUNCATE app.push_log")
        c.execute("INSERT INTO app.settings (key, value) VALUES ('push_enabled', 'false') ON CONFLICT (key) DO UPDATE SET value='false'")
    at("2026-12-21 08:45")
    due_old = old_daily_push(crm, cc.FakeOldLine(log_old))
    rn = ctx["new"].post("/internal/daily-push/run", headers={"x-internal-token": cc.TOKEN})
    rep.same("推播 關閉", due_old, bool(rn.json().get("due")))
    rep.same("推播 外部呼叫（token 錯）", 404, ctx["new"].post("/internal/daily-push/run", headers={"x-internal-token": "x"}).status_code)


def old_daily_push(crm, line) -> bool:
    """同舊 line_bot.send_daily_push（line_bot 一載入就讀舊專案的 .env，所以照它的步驟重寫，用同一份 crm_store）。"""
    if not crm.push_due(None) or not crm.claim_push(crm.date.today().isoformat()):
        return False
    for uid, text, sid in crm.build_push_messages():
        try:
            line.push(uid, [{"type": "text", "text": text}])
        except Exception:
            pass
    return True


def compare_tables(rep, crm, pool):
    q = {
        "calls": ("SELECT id, case_id, staff_id, called_at, result, note, keyed_on, keyin_late_reason FROM calls ORDER BY id",
                  "SELECT id, case_id, staff_id, to_char(called_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD HH24:MI') AS called_at, "
                  "result, note, keyed_on::text AS keyed_on, keyin_late_reason FROM app.calls ORDER BY id"),
        "flows": ("SELECT id, kind, case_id, person, staff_id, start_on, data, note, done_on, late_reason, cancelled, created_by FROM flows ORDER BY id",
                  "SELECT id, kind, case_id, person, staff_id, start_on::text AS start_on, data, note, done_on::text AS done_on, "
                  "late_reason, cancelled::int AS cancelled, created_by FROM app.flows ORDER BY id"),
        "flow_logs": ("SELECT id, flow_id, staff_id, at, who, planned_on, text FROM flow_logs ORDER BY id",
                      "SELECT id, flow_id, staff_id, to_char(at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD HH24:MI') AS at, who, "
                      "planned_on::text AS planned_on, text FROM app.flow_logs ORDER BY id"),
        "計畫送出": ("SELECT id, plan_sent_on, plan_effective, plan_late_reason FROM appointments ORDER BY id",
                   "SELECT id, plan_sent_on::text AS plan_sent_on, plan_effective::text AS plan_effective, plan_late_reason "
                   "FROM app.appointments ORDER BY id"),
        "上次計畫生效日": ("SELECT id, plan_base FROM cases ORDER BY id", "SELECT id, plan_base::text AS plan_base FROM app.cases ORDER BY id"),
    }
    for k, (qo, qn) in q.items():
        with crm.db() as c:
            o = [dict(r) for r in c.execute(qo)]
        with pool.connection() as c:
            n = [dict(r) for r in c.execute(qn)]
        for r in o:
            if "data" in r:
                r["data"] = json.loads(r["data"] or "{}")
        rep.same(f"寫入後：{k}", o, n)


if __name__ == "__main__":
    sys.exit(main())
