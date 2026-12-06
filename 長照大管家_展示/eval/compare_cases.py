r"""階段 ③ 新舊比對：後台「個案」（列表、對話、已讀、回覆、個案資料、記事、標籤、檔案）。

同一份舊資料快照，舊程式（crm_server.create_app）與新系統（本機 gateway＋core）各做一次相同的操作，比對：
  1. 回應（狀態碼、錯誤訊息、資料內容；時間換算成同一時區後比）
  2. 操作後的資料（個案、訊息、記事、標籤、個案標籤）與稽核紀錄
  3. 送到 LINE 的請求（回覆、推送、標已讀；兩邊的 LINE 都是假的，只記錄不連線）

    # 先建好比對用的資料庫（已套用 db/migrations），例如本機 Postgres 的 cmptest
    uv run --directory services/core python ../../eval/compare_cases.py --dsn postgresql://postgres:postgres@localhost:5433/cmptest

舊程式只讀執行：快照先複製到暫存資料夾，DATA_DIR／CRM_DB 指到複本，不寫入舊專案；不產生 __pycache__。
資料含個資：結果只印筆數與不一致的 id，不寫檔。
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

sys.dont_write_bytecode = True
# 舊程式用「本機時間」記錄時間（Railway 上 TZ=Asia/Taipei）。.env 的 TZ=Asia/Taipei 在 Windows 的 C 執行環境看不懂、
# 會變成 UTC，所以在載入任何 .env 之前先設成 Windows 也懂的寫法（UTC+8）。
os.environ["TZ"] = "CST-8" if os.name == "nt" else "Asia/Taipei"
HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
OLD = Path(os.environ.get("OLD_PROJECT", r"<舊專案路徑>"))
TZ = ZoneInfo("Asia/Taipei")
TOKEN = "eval-internal"
IP = "203.0.113.7"


# ---------------------------------------------------------------- 正規化
def ts(v):
    """舊：台灣時間無時區字串；新：ISO（UTC）。都換成 aware datetime 比。"""
    if v in (None, ""):
        return None
    if isinstance(v, datetime):
        return v.astimezone(TZ).replace(microsecond=0)
    s = str(v).replace("Z", "+00:00")
    d = datetime.fromisoformat(s.replace(" ", "T")) if "T" in s or " " in s else datetime.fromisoformat(s)
    if d.tzinfo is None:
        d = d.replace(tzinfo=TZ)
    return d.astimezone(TZ).replace(microsecond=0)


TIME_KEYS = {"created_at", "updated_at", "last_at", "read_at"}
# 新系統新增的個案欄位（結案、長者本人，2026-11-28）：比對時拿掉
NEW_CASE_KEYS = {"closed_at", "elder_name", "elder_birth", "close_reason", "close_note", "reopened_at",
                 "no_line", "id_mask", "roster_at"}  # 結案（11-28）、照管名冊（11-29）
BOOL_KEYS = {"followed", "has_file", "file_expired"}


def norm(v, key=""):
    if isinstance(v, dict):
        return {k: norm(x, k) for k, x in v.items()}
    if isinstance(v, list):
        return [norm(x) for x in v]
    if key == "read_at":              # 兩邊各自在「當下」標已讀，可能差一秒：只比有沒有已讀
        return v is not None
    if key in TIME_KEYS:
        return ts(v)
    if key in BOOL_KEYS:
        return bool(v)
    if key == "plan_base":
        return str(v)[:10] if v else None
    return v


class Report:
    def __init__(self):
        self.ok = 0
        self.bad: list[str] = []

    def same(self, label, old, new):
        if old == new:
            self.ok += 1
            return True
        self.bad.append(label)
        if len(self.bad) <= 25:
            path, o, n = first_diff(old, new)
            print(f"  ✗ {label}  位置 {path}\n    舊：{str(o)[:300]}\n    新：{str(n)[:300]}")
        return False


def first_diff(o, n, path=""):
    """找出第一個不同的位置（只印那一小段，不印整份個資）。"""
    if isinstance(o, dict) and isinstance(n, dict):
        for k in sorted(set(o) | set(n), key=str):
            if o.get(k, "<缺>") != n.get(k, "<缺>"):
                return first_diff(o.get(k, "<缺>"), n.get(k, "<缺>"), f"{path}.{k}")
    if isinstance(o, list) and isinstance(n, list):
        if len(o) != len(n):
            return f"{path}（長度 {len(o)}／{len(n)}）", o[:3], n[:3]
        for i, (x, y) in enumerate(zip(o, n)):
            if x != y:
                return first_diff(x, y, f"{path}[{i}]")
    return path or "（整體）", o, n


# ---------------------------------------------------------------- 假 LINE（兩邊共用失敗設定）
class LineLog:
    def __init__(self):
        self.calls: list[tuple] = []
        self.fail: dict[str, int] = {}


class FakeOldLine:
    """舊 line_bot.Line 在 crm_server 用到的部分。"""

    class cfg:  # noqa: N801
        dry_run = False

    def __init__(self, log: LineLog):
        self.log = log

    def _post(self, path, body):
        self.log.calls.append(("POST", path, body))
        if path in self.log.fail:
            raise urllib.error.HTTPError("https://api.line.me" + path, self.log.fail[path], "x", {}, None)
        return {}

    def push(self, uid, msgs):
        return self._post("/message/push", {"to": uid, "messages": msgs})

    def mark_read(self, tok):
        return self._post("/chat/markAsRead", {"markAsReadToken": tok})

    def _get(self, url, timeout=20):
        path = url.split("/v2/bot", 1)[1]
        self.log.calls.append(("GET", path, None))
        body = {"type": "limited", "value": 500} if path == "/message/quota" else {"totalUsage": 12}
        return json.dumps(body).encode(), "application/json"


def new_line_client(log: LineLog):
    import httpx
    from core.linebot.client import LineClient, LineConfig

    def handler(req):
        path = req.url.path.removeprefix("/v2/bot")
        body = json.loads(req.content) if req.content else None
        log.calls.append((req.method, path, body))
        if path in log.fail:
            return httpx.Response(log.fail[path], json={"message": "x"})
        if path == "/message/quota":
            return httpx.Response(200, json={"type": "limited", "value": 500})
        if path == "/message/quota/consumption":
            return httpx.Response(200, json={"totalUsage": 12})
        return httpx.Response(200, json={})
    return LineClient(LineConfig("sec", "tok", "123-abc", False), http=httpx.Client(transport=httpx.MockTransport(handler)))


# ---------------------------------------------------------------- 環境
def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_old(tmp: Path, snapshot: Path, files_dir: Path | None, log: LineLog):
    shutil.copy2(snapshot, tmp / "crm.sqlite")
    if files_dir and files_dir.is_dir():
        shutil.copytree(files_dir, tmp / "crm_files")
    os.environ.update({"DATA_DIR": str(tmp), "CRM_DB": str(tmp / "crm.sqlite"), "CRM_FILES": str(tmp / "crm_files"),
                       "LINE_DRY_RUN": "1", "CRM_TRUST_PROXY": "1", "CRM_CLIENT_IP_HEADER": "x-real-ip"})
    sys.path.insert(0, str(OLD))
    try:
        import crm_server
        import crm_store
    finally:
        sys.path.pop(0)
    # 比對會在短時間內送出上千個請求：只在這個程序的記憶體裡放寬舊程式的限流（不改舊專案檔案）
    crm_server.RateLimiter.RULES = {"login": (10**9, 600), "api": (10**9, 60)}
    app = crm_server.create_app(line=FakeOldLine(log))       # 會先 crm.init()（只改暫存複本）
    with crm_store.db() as c:
        c.execute("UPDATE staff SET must_change_pw=0")
    from fastapi.testclient import TestClient
    return crm_store, TestClient(app, base_url="http://localhost")


def start_new(dsn: str, tmp: Path, log: LineLog):
    from dataclasses import replace

    import uvicorn

    from core import main
    from core.cases import CaseLine
    from core.config import Settings
    from core.db import make_pool
    from core.files import LocalFiles
    pool = make_pool(dsn, "eval")
    pool.open(wait=True)
    main.state.settings = replace(Settings.from_env(), internal_token=TOKEN)
    main.state.app_pool = pool
    main.state.files = LocalFiles(tmp / "new_files")
    main.state.cases = CaseLine(pool, new_line_client(log))
    core_port, gw_port = free_port(), free_port()
    server = uvicorn.Server(uvicorn.Config(main.app, host="127.0.0.1", port=core_port, lifespan="off", log_level="warning"))
    threading.Thread(target=server.run, daemon=True).start()
    env = {**os.environ, "TZ": "Asia/Taipei", "AUTH_MODE": "dev", "DATABASE_URL": dsn, "CORE_URL": f"http://127.0.0.1:{core_port}",
           "INTERNAL_TOKEN": TOKEN, "PORT": str(gw_port), "WEB_ORIGINS": "http://localhost:5173"}
    for k in ("RAILWAY_ENVIRONMENT", "RAILWAY_ENVIRONMENT_NAME", "NODE_ENV", "LINE_CHANNEL_SECRET"):
        env.pop(k, None)
    npx = "npx.cmd" if os.name == "nt" else "npx"
    gw = subprocess.Popen([npx, "tsx", "src/main.ts"], cwd=ROOT / "apps" / "gateway", env=env,
                          stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    import httpx
    base = f"http://127.0.0.1:{gw_port}"
    for _ in range(120):
        try:
            if httpx.get(base + "/healthz", timeout=1).status_code == 200:
                break
        except httpx.HTTPError:
            time.sleep(0.5)
    else:
        gw.kill()
        raise SystemExit("gateway 沒有啟動：" + (gw.stderr.read() or b"").decode("utf-8", "replace")[-1000:])
    return pool, gw, httpx.Client(base_url=base, timeout=60), server


# ---------------------------------------------------------------- 主程式
def main() -> int:
    import logging
    logging.getLogger("httpx").setLevel(logging.WARNING)
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dsn", required=True, help="比對用的 Postgres（已套用 db/migrations；內容會被清掉）")
    default_snap = Path(os.environ.get("LOCALAPPDATA", "")) / "longcare_snapshot"
    ap.add_argument("--snapshot", type=Path, default=default_snap / "crm.sqlite")
    ap.add_argument("--files-dir", type=Path, default=default_snap / "crm_files")
    a = ap.parse_args()
    if ROOT in a.snapshot.resolve().parents:
        raise SystemExit("快照不可放在新專案資料夾裡")
    sys.path.insert(0, str(ROOT / "tools"))
    import migrate_sqlite

    rep = Report()
    with tempfile.TemporaryDirectory(prefix="cmp_cases_", ignore_cleanup_errors=True) as td:
        tmp = Path(td)
        log_old, log_new = LineLog(), LineLog()
        crm, old = start_old(tmp, a.snapshot, a.files_dir, log_old)
        # 舊程式 init 之後的複本搬進新資料庫：兩邊起點完全相同
        snap2 = tmp / "start.sqlite"
        with sqlite3.connect(tmp / "crm.sqlite") as src, sqlite3.connect(snap2) as dst:
            src.backup(dst)
        if migrate_sqlite.run(a.dsn, snap2, None, replace=True) != 0:
            raise SystemExit("搬到比對資料庫失敗")
        pool, gw, new, server = start_new(a.dsn, tmp, log_new)
        try:
            run_all(rep, crm, old, new, pool, tmp, log_old, log_new)
        finally:
            gw.kill()
            server.should_exit = True
            pool.close()
    print(f"\n比對 {rep.ok + len(rep.bad)} 項：相同 {rep.ok}、不同 {len(rep.bad)}")
    if rep.bad:
        print("不同的項目：" + "；".join(rep.bad[:40]))
    return 1 if rep.bad else 0


def run_all(rep, crm, old, new, pool, tmp, log_old, log_new):
    with crm.db() as c:
        staff = [dict(r) for r in c.execute("SELECT id, role, demo, email, active FROM staff ORDER BY id")]
        tags = [r[0] for r in c.execute("SELECT id FROM tags")]
    # 新系統用開發登入（dev:<email>）；沒有 email 的人員在比對資料庫補一個（只影響這個資料庫）
    with pool.connection() as c:
        for s in staff:
            if not s["email"]:
                s["email"] = f"staff{s['id']}@eval.test"
                c.execute("UPDATE app.staff SET email=%s WHERE id=%s", (s["email"], s["id"]))
        c.execute("UPDATE app.staff SET active=true")
    with crm.db() as c:
        c.execute("UPDATE staff SET active=1")
        # 打開展示帳號（兩邊都要開才能測展示帳號的可見範圍）
        c.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('demo_enabled', 'true')")
    with pool.connection() as c:
        c.execute("INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true') "
                  "ON CONFLICT (key) DO UPDATE SET value='true'")
    sessions = {}
    with crm.db() as c:
        for s in staff:
            sessions[s["id"]] = crm._new_session(c, s["id"], "", "eval")
    file_rows = setup_files(crm, pool)
    clear_audit(crm, pool)
    admin = next(s for s in staff if s["role"] == "admin" and not s["demo"])
    managers = [s for s in staff if s["role"] == "manager" and s["demo"] != 1]   # 虛擬個管師（demo=2）照一般個管師
    demo = next((s for s in staff if s["demo"] == 1), None)

    def req(s, method, path, body=None):
        h = {"x-real-ip": IP, "x-crm": "1"}
        if method == "GET":
            ro = old.get(path, headers=h, cookies={"crm_session": sessions[s["id"]]})
            rn = new.get(path, headers={**h, "authorization": f"Bearer dev:{s['email']}"})
        else:
            ro = old.post(path, json=body, headers=h, cookies={"crm_session": sessions[s["id"]]})
            rn = new.post(path, json=body, headers={**h, "authorization": f"Bearer dev:{s['email']}"})
        return ro, rn

    def same_resp(label, ro, rn, pick=lambda d: d):
        if not rep.same(f"{label} 狀態碼", ro.status_code, rn.status_code):
            return None, None
        if ro.status_code >= 400:
            rep.same(f"{label} 錯誤訊息", ro.json().get("detail"), rn.json().get("error"))
            return None, None
        o, n = ro.json(), rn.json()
        return pick(o), pick(n)

    # 加一筆今天的代理（快照沒有），測「代理中」範圍
    if len(managers) >= 2:
        a_, b_ = managers[0]["id"], managers[1]["id"]
        today = datetime.now(TZ).date()
        with crm.db() as c:
            c.execute("INSERT INTO delegations (from_staff, to_staff, starts_on, ends_on, revoked, created_by, created_at) "
                      "VALUES (?,?,?,?,0,?,?)", (a_, b_, (today - timedelta(days=1)).isoformat(),
                                                (today + timedelta(days=1)).isoformat(), admin["id"], crm.now()))
        with pool.connection() as c:
            c.execute("INSERT INTO app.delegations (from_staff, to_staff, starts_on, ends_on, revoked, created_by) "
                      "VALUES (%s,%s,%s,%s,false,%s)", (a_, b_, today - timedelta(days=1), today + timedelta(days=1),
                                                       admin["id"]))

    # ---------- 1. 列表 ----------
    print("1. 列表")
    words = ["", "長照", "喘息", "a", "A", "%", "_", "王", "的", "居家服務", "x" * 60]
    with crm.db() as c:
        words += [r[0][:2] for r in c.execute("SELECT display_name FROM cases WHERE display_name<>'' LIMIT 3")]
    for s in staff:
        for scope in ("mine", "delegated", "all", "unassigned", "bogus"):
            for status in ("", "open", "done"):
                for tag in [0, *tags[:3]]:
                    for q in (words if (status == "" and tag == 0 and scope == "all") else [""]):
                        qs = f"/api/cases?scope={scope}&status={status}&tag={tag}&q={q}"
                        o, n = same_resp(f"列表 人員{s['id']} {scope}/{status}/{tag}/{q[:6]}", *req(s, "GET", qs),
                                         pick=lambda d: norm([{k: v for k, v in x.items() if k != "demo" and k not in NEW_CASE_KEYS}
                                                              for x in d["cases"]]))  # demo、結案：新系統新增
                        if o is not None:
                            rep.same(f"列表內容 人員{s['id']} {scope}/{status}/{tag}/{q[:6]}", o, n)

    # ---------- 2. 對話（含權限、翻頁、已讀、未讀歸零、稽核） ----------
    print("2. 對話")
    with crm.db() as c:
        case_ids = [r[0] for r in c.execute("SELECT id FROM cases ORDER BY id")]
        busy = [r[0] for r in c.execute("SELECT case_id FROM messages GROUP BY case_id HAVING count(*) > 200")]
    # 未讀的個案訊息都給「待標已讀」的 token（兩邊相同）。
    # 沒有 token 的未讀訊息（問題詢問表單、搬來的舊訊息）新系統會直接標已讀、舊系統一直顯示未讀——
    # 這是 2026-11-26 使用者要求的改善（docs/08），由 services/core/tests/test_cases.py 測，這裡不比。
    with crm.db() as c:
        c.execute("UPDATE messages SET read_token='rt-'||id WHERE direction='in' AND read_at IS NULL")
    with pool.connection() as c:
        c.execute("UPDATE app.messages SET read_token='rt-'||id WHERE direction='in' AND read_at IS NULL")
    detail_pick = lambda d: norm({**d, "case": {k: v for k, v in d["case"].items() if k not in NEW_CASE_KEYS}})  # noqa: E731
    for cid in case_ids:
        for s in [admin, *managers, *([demo] if demo else [])]:
            for qs in ("?poll=1", "?poll=1&seen=1", ""):
                o, n = same_resp(f"對話 個案{cid} 人員{s['id']} {qs}", *req(s, "GET", f"/api/cases/{cid}{qs}"),
                                 pick=detail_pick)
                if o is None:
                    continue
                ko, kn = set(o["case"]), set(n["case"])
                rep.same(f"對話欄位 個案{cid}", sorted(ko - {"line_user_id"}), sorted(kn))
                o["case"] = {k: v for k, v in o["case"].items() if k in kn}
                rep.same(f"對話內容 個案{cid} 人員{s['id']} {qs}", o, n)
    for cid in busy:
        with crm.db() as c:
            first = c.execute("SELECT id FROM messages WHERE case_id=? ORDER BY id DESC LIMIT 1 OFFSET 199",
                              (cid,)).fetchone()[0]
        o, n = same_resp(f"翻頁 個案{cid}", *req(admin, "GET", f"/api/cases/{cid}?before={first}"),
                         pick=lambda d: norm(d["messages"]))
        if o is not None:
            rep.same(f"翻頁內容 個案{cid}", o, n)
    rep.same("標已讀送出的 LINE 請求", log_old.calls, log_new.calls)
    log_old.calls.clear(), log_new.calls.clear()
    compare_state(rep, crm, pool, "對話之後")

    # ---------- 3. 個案資料、記事、標籤（含錯誤） ----------
    print("3. 寫入")
    c1, c2 = case_ids[0], case_ids[1]
    m = managers[0] if managers else admin
    with crm.db() as c:
        mine = [r[0] for r in c.execute("SELECT id FROM cases WHERE owner_id=? ORDER BY id LIMIT 1", (m["id"],))]
    mc = mine[0] if mine else c1
    ops = [
        (admin, f"/api/cases/{c1}", {"status": "done"}),
        (admin, f"/api/cases/{c1}", {"status": "closed"}),
        (admin, f"/api/cases/{c1}", {"alias": "  王○○（父）" + "長" * 40}),
        (admin, f"/api/cases/{c1}", {"owner_id": m["id"], "tag_ids": [*tags[:2], 9999]}),
        (admin, f"/api/cases/{c1}", {"owner_id": None}),
        (admin, f"/api/cases/{c1}", {"owner_id": 9999}),
        (m, f"/api/cases/{mc}", {"owner_id": admin["id"]}),
        (m, f"/api/cases/{mc}", {"status": "open", "alias": ""}),
        (admin, "/api/tags", {"name": "  比對標籤  ", "color": "#123456"}),
        (admin, "/api/tags", {"name": "比對標籤"}),
        (admin, "/api/tags", {"name": "x", "color": "red"}),
        (admin, "/api/tags", {"name": "   "}),
        (m, "/api/tags", {"name": "個管師不能建"}),
        (admin, f"/api/cases/{c2}/notes", {"body": "  比對記事  "}),
        (admin, f"/api/cases/{c2}/notes", {"body": "   "}),
        (m, f"/api/cases/{mc}/notes", {"body": "個管師的記事"}),
        (admin, f"/api/cases/{mc}/notes", {"body": "管理員寫在個管師負責的個案"}),
    ]
    if demo:
        ops.append((demo, f"/api/cases/{c1}", {"status": "open"}))
    for s, path, body in ops:
        o, n = same_resp(f"寫入 人員{s['id']} {path} {body}", *req(s, "POST", path, body),
                         pick=lambda d: {k: v for k, v in d.items() if k != "id"})
        if o is not None:
            rep.same(f"寫入回應 {path} {body}", o, n)
    with crm.db() as c:
        notes = [r[0] for r in c.execute("SELECT id FROM notes ORDER BY id DESC LIMIT 3")][1:]   # 個管師的、管理員在 c2 的
        admin_on_mc = c.execute("SELECT id FROM notes ORDER BY id DESC LIMIT 1").fetchone()[0]
        new_tag = c.execute("SELECT id FROM tags WHERE name='比對標籤'").fetchone()
    for s, nid, body in [(m, admin_on_mc, {"body": "個管師改管理員寫的記事"}), (m, admin_on_mc, {"delete": True}),
                         (m, notes[1], {"body": "管理員的記事被個管師改"}), (m, notes[0], {"body": " 改過的記事 "}),
                         (admin, notes[0], {"delete": True}), (admin, 999999, {"body": "x"})]:
        o, n = same_resp(f"記事 人員{s['id']} #{nid}", *req(s, "POST", f"/api/notes/{nid}", body))
        if o is not None:
            rep.same(f"記事回應 #{nid}", o, n)
    if new_tag:
        o, n = same_resp("刪除標籤", *req(admin, "POST", "/api/tags", {"delete": new_tag[0]}))
        if o is not None:
            rep.same("刪除標籤回應", o, n)
    for s in (admin, m):
        o, n = same_resp(f"標籤列表 人員{s['id']}", *req(s, "GET", "/api/tags"), pick=lambda d: d["tags"])
        if o is not None:
            rep.same("標籤列表內容", o, n)
    compare_state(rep, crm, pool, "寫入之後")

    # ---------- 4. 回覆（回覆憑證、推送確認、LINE 失敗） ----------
    print("4. 回覆")
    scenarios = [("新的憑證", 5, {}, {}), ("過期憑證", 60, {}, {}), ("過期憑證＋同意推送", 60, {}, {"allow_push": True}),
                 ("憑證被拒", 5, {"/message/reply": 400}, {}), ("憑證被拒＋同意推送", 5, {"/message/reply": 400},
                                                               {"allow_push": True}),
                 ("推送失敗", 60, {"/message/push": 403}, {"allow_push": True}), ("內容空白", 5, {}, {"text": "   "})]
    for name, age, fail, extra in scenarios:
        at = datetime.now(TZ) - timedelta(seconds=age)
        with crm.db() as c:
            c.execute("INSERT INTO messages (case_id, direction, kind, text, reply_token, created_at) "
                      "VALUES (?, 'in', 'text', '比對', 'rt-x', ?)", (c2, at.strftime("%Y-%m-%dT%H:%M:%S")))
        with pool.connection() as c:
            c.execute("INSERT INTO app.messages (case_id, direction, kind, text, reply_token, created_at) "
                      "VALUES (%s, 'in', 'text', '比對', 'rt-x', %s)", (c2, at.replace(microsecond=0)))
        log_old.fail = log_new.fail = fail
        body = {"text": f" 回覆：{name} ", **extra}
        o, n = same_resp(f"回覆 {name}", *req(admin, "POST", f"/api/cases/{c2}/reply", body))
        if o is not None:
            rep.same(f"回覆回應 {name}", o, n)
        rep.same(f"回覆 LINE 請求 {name}", log_old.calls, log_new.calls)
        log_old.calls.clear(), log_new.calls.clear()
        log_old.fail = log_new.fail = {}
    o, n = same_resp("額度", *req(admin, "GET", "/api/quota"))
    if o is not None:
        rep.same("額度內容", o, n)
    log_old.calls.clear(), log_new.calls.clear()
    compare_state(rep, crm, pool, "回覆之後")

    # ---------- 5. 檔案 ----------
    print("5. 檔案")
    rows = file_rows
    for r in rows:
        ro, rn = req(admin, "GET", f"/api/files/{r['id']}")
        rep.same(f"檔案 #{r['id']} 狀態碼", ro.status_code, rn.status_code)
        if ro.status_code == 200 and rn.status_code == 200:
            rep.same(f"檔案 #{r['id']} 內容", ro.content, rn.content)
            for h in ("content-disposition", "cache-control"):
                rep.same(f"檔案 #{r['id']} {h}", ro.headers.get(h), rn.headers.get(h))
    for s in managers[:1]:
        for r in rows:
            ro, rn = req(s, "GET", f"/api/files/{r['id']}")
            rep.same(f"檔案權限 人員{s['id']} #{r['id']}", ro.status_code, rn.status_code)
    ro, rn = req(admin, "GET", "/api/files/999999")
    rep.same("檔案不存在", ro.status_code, rn.status_code)
    compare_audit(rep, crm, pool, "檔案之後")


def setup_files(crm, pool):
    """舊系統有檔案的訊息：新系統放進本機的假 Storage、寫 file_object（同 tools/upload_files.py 的命名）。
    舊檔案不在本機的，兩邊都標成沒有檔案（file_path／file_object 都清掉），才能比對其他內容。"""
    from core import main as core_main
    with crm.db() as c:
        rows = [dict(r) for r in c.execute("SELECT id, case_id, file_path FROM messages WHERE file_path IS NOT NULL")]
    kept = []
    for r in rows:
        p = crm.FILES_DIR / str(r["file_path"]).replace("\\", "/")
        if p.is_file():
            obj = f"cases/{r['case_id']}/{p.name}"
            core_main.state.files.put(obj, p.read_bytes(), "image/jpeg" if p.suffix == ".jpg" else "application/octet-stream")
            with pool.connection() as c:
                c.execute("UPDATE app.messages SET file_object=%s WHERE id=%s", (obj, r["id"]))
            kept.append(r)
        else:
            with crm.db() as c:
                c.execute("UPDATE messages SET file_path=NULL WHERE id=?", (r["id"],))
    print(f"檔案：{len(kept)} 個放進假 Storage，{len(rows) - len(kept)} 個本機沒有、兩邊都當沒有檔案")
    return kept


def clear_audit(crm, pool):
    with crm.db() as c:
        c.execute("DELETE FROM audit")
    with pool.connection() as c:
        c.execute("TRUNCATE app.audit")


def compare_state(rep, crm, pool, label):
    q_old = {
        "cases": "SELECT id, display_name, alias, status, owner_id, unread, last_preview, last_at FROM cases ORDER BY id",
        "messages": "SELECT id, case_id, direction, staff_id, kind, text, delivery, reply_token, read_token, "
                    "read_at IS NOT NULL AS read FROM messages ORDER BY id",
        "notes": "SELECT id, case_id, staff_id, body FROM notes ORDER BY id",
        "tags": "SELECT id, name, color FROM tags ORDER BY id",
        "case_tags": "SELECT case_id, tag_id FROM case_tags ORDER BY case_id, tag_id",
    }
    with crm.db() as c:
        old = {k: [dict(r) for r in c.execute(q)] for k, q in q_old.items()}
    with pool.connection() as c:
        new = {k: [dict(r) for r in c.execute(q.replace("FROM ", "FROM app."))] for k, q in q_old.items()}
    for k in q_old:
        o = [norm({**r, **({"read": bool(r["read"])} if "read" in r else {})}) for r in old[k]]
        n = [norm(r) for r in new[k]]
        if k == "messages":           # 新增的回覆訊息兩邊 id 可能不同，只比內容
            o = [{x: v for x, v in r.items() if x != "id"} for r in o]
            n = [{x: v for x, v in r.items() if x != "id"} for r in n]
        if k == "cases":              # 回覆的時間點兩邊差幾毫秒到幾秒
            o = [{**r, "last_at": None} for r in o]
            n = [{**r, "last_at": None} for r in n]
        rep.same(f"{label}：{k}", o, n)
    compare_audit(rep, crm, pool, label)


def compare_audit(rep, crm, pool, label):
    with crm.db() as c:
        old = [(r["staff_id"], r["action"], r["case_id"], r["detail"], r["ip"] or None)
               for r in c.execute("SELECT * FROM audit ORDER BY id")]
    with pool.connection() as c:
        new = [(r["staff_id"], r["action"], r["case_id"], r["detail"], r["ip"])
               for r in c.execute("SELECT staff_id, action, case_id, detail, host(ip) AS ip FROM app.audit ORDER BY id")]
    rep.same(f"{label}：稽核", old, new)


if __name__ == "__main__":
    sys.exit(main())
