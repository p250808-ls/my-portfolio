r"""階段 ⑥ 新舊比對：個案計畫（HTML 清理、清單、新增、存檔、版本、衝突、還原、刪除、權限、稽核）。

  1. HTML 清理：手寫案例＋快照裡所有計畫與版本的內文＋隨機產生的 HTML（預設 20,000 段），
     舊 crm_store.clean_html 與新 gateway cleanHtml（eval/clean_html_runner.ts）輸出逐字相同。
  2. API：同一份快照，兩邊固定同一個「現在」做同一串操作（每換一個時間點重啟一次 gateway，FAKE_NOW 只在 AUTH_MODE=dev 有效），
     比回應（舊的錯誤放在 detail、新的放在 error，比的是訊息本身）；最後比 plans、plan_revisions、稽核（含時間）。

    uv run --directory services/core python ../../eval/compare_plans.py --dsn postgresql://postgres:postgres@localhost:5433/cmptest

資料含個資：結果只印筆數與不一致的位置，不寫檔。
"""
from __future__ import annotations

import argparse
import json
import os
import random
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import compare_cases as cc  # noqa: E402  （先設好 TZ）
import compare_work as cw  # noqa: E402

ROOT = cc.ROOT
T0 = "2026-11-27 09:00"
TIMES = [T0, "2026-11-27 09:05", "2026-11-27 09:11", "2026-11-27 09:12", "2026-11-27 09:31", "2026-11-27 09:45"]

HAND = [
    "", "純文字", "1 < 2 & 3 > 2", "<p>一</p><p>二", "<ul><li>a<li>b<ol><li>c</ol></ul>", "<b><i>x</b>y", "<p>a<p>b</p>",
    '<p onclick="x()" style="color:red">a</p>', '<span class="fs-l">大</span><span class="fs-l x">y</span><span class=fs-s>z</span>',
    '<span class=" fs-xl " class="fs-xxl">q</span>', "<script>alert('<b>')</script>後", "<style>p{}</style><iframe src=x>i</iframe>ok",
    "<h1>a</h1><h4>b</h4><h6>c</h6><strike>d</strike><del>e</del>", "<br/><hr/><br><hr><b/>", "<!-- c -->x<!DOCTYPE html><?php ?>y",
    "&lt;&gt;&amp;&quot;&#39;&#x41;&nbsp;&notit;&#0;&#128;&#xD800;&#99999999;", "<a href='javascript:x'>連結</a><img src=x onerror=y>",
    "<textarea><b>t</b></textarea><xmp><b>x</b></xmp><title>t</title>", "<plaintext><b>p</b>", "<P>大寫</P><BR><Span CLASS='fs-l'>s</SPAN>",
    "<p>未關閉 <b>粗", "</p></b>多餘的結束", "<<p>>", "<p\n>換行</p\n>", "<svg><script>x</script></svg>後", "<template><p>t</p></template>t",
    "<div><blockquote>引</blockquote></div><s>刪</s><u>底</u><em>斜</em><strong>粗</strong>", "&", "&#", "<", "</", "<!", "a<", "😀<b>表情</b>",
]
TAGS = ("p div br b strong i em u s h1 h2 h3 h4 h6 ul ol li blockquote hr span script style iframe textarea title xmp plaintext "
        "object svg strike del a img table font noscript template").split()
PIECES = ["<", ">", "</", "/>", "&", "&amp;", "&lt", "&#60;", "&#x3c", "&notin;", "&notit;", "&#0;", "&#128;", "&#xD800;", "&#1;",
          "&#99999999;", "<!--", "-->", "--!>", "<!", "<![CDATA[", "]]>", "<!DOCTYPE html>", "<?php ?>", "</>", " ", "\n", "\t", "\r",
          "\x0c", "'", '"', "=", "class=", 'class="fs-l"', "class='fs-xl'", "class=fs-s", 'class=" fs-xxl "', "onclick=alert(1)",
          "文字", "中", "😀", "a", "B", "1", ";", "\x85", "　"]


def random_html(rng: random.Random) -> str:
    def piece():
        if rng.random() < 0.35:
            t = rng.choice(TAGS)
            if rng.random() < 0.3:
                t = t.upper()
            if rng.random() < 0.5:
                attrs = "".join(" " + rng.choice(PIECES) for _ in range(rng.randint(0, 2)))
                return f"<{t}{attrs}{rng.choice(['>', '/>', ' >', ''])}"
            return f"</{t}{rng.choice(['>', ' >', '', ' x>'])}"
        return rng.choice(PIECES)
    return "".join(piece() for _ in range(rng.randint(0, 25)))


def new_clean(items: list[str], tmp: Path) -> list[str]:
    inp, out = tmp / "clean_in.json", tmp / "clean_out.json"
    inp.write_text(json.dumps(items), encoding="utf-8")
    npx = "npx.cmd" if os.name == "nt" else "npx"
    subprocess.run([npx, "tsx", "eval/clean_html_runner.ts", str(inp), str(out)], cwd=ROOT, check=True)
    return json.loads(out.read_text(encoding="utf-8"))


def compare_clean(rep, crm, tmp: Path, fuzz: int):
    with crm.db() as c:
        bodies = [r[0] for r in c.execute("SELECT body FROM plans UNION ALL SELECT body FROM plan_revisions")]
    rng = random.Random(20261127)
    groups = {"手寫案例": HAND, "快照內文": bodies, "隨機 HTML": [random_html(rng) for _ in range(fuzz)]}
    for label, items in groups.items():
        new = new_clean(items, tmp)
        old = [crm.clean_html(x) for x in items]
        bad = [i for i, (o, n) in enumerate(zip(old, new)) if o != n]
        rep.same(f"HTML 清理：{label}（{len(items)} 段）", [], bad[:5])
        if bad and label != "快照內文":
            for i in bad[:3]:
                print(f"    輸入 {items[i]!r}\n    舊 {old[i]!r}\n    新 {new[i]!r}")


def freeze(crm, when):
    cw.freeze_old(crm, when)
    sys.modules["crm_server"].datetime = cw.FakeDateTime       # 稽核 30 分鐘只記一次用的是 crm_server 的 datetime


def main() -> int:
    import logging
    logging.getLogger("httpx").setLevel(logging.WARNING)
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dsn", required=True, help="比對用的 Postgres（已套用 db/migrations；內容會被清掉）")
    default_snap = Path(os.environ.get("LOCALAPPDATA", "")) / "longcare_snapshot"
    ap.add_argument("--snapshot", type=Path, default=default_snap / "crm.sqlite")
    ap.add_argument("--fuzz", type=int, default=20000, help="隨機 HTML 的段數")
    a = ap.parse_args()
    if ROOT in a.snapshot.resolve().parents:
        raise SystemExit("快照不可放在新專案資料夾裡")
    sys.path.insert(0, str(ROOT / "tools"))
    import migrate_sqlite

    rep = cc.Report()
    with tempfile.TemporaryDirectory(prefix="cmp_plans_", ignore_cleanup_errors=True) as td:
        tmp = Path(td)
        crm, old = cc.start_old(tmp, a.snapshot, None, cc.LineLog())
        compare_clean(rep, crm, tmp, a.fuzz)
        snap2 = tmp / "start.sqlite"
        with sqlite3.connect(tmp / "crm.sqlite") as src, sqlite3.connect(snap2) as dst:
            src.backup(dst)
        if migrate_sqlite.run(a.dsn, snap2, None, replace=True) != 0:
            raise SystemExit("搬到比對資料庫失敗")
        from core.db import make_pool
        pool = make_pool(a.dsn, "eval")
        pool.open(wait=True)
        gw = cw.Gateway(a.dsn, cc.free_port())           # 個案計畫不經過 core
        try:
            run_all(rep, crm, old, gw, pool)
        finally:
            gw.stop()
            pool.close()
    print(f"\n比對 {rep.ok + len(rep.bad)} 項：相同 {rep.ok}、不同 {len(rep.bad)}")
    if rep.bad:
        print("不同的項目：" + "；".join(rep.bad[:40]))
    return 1 if rep.bad else 0


def run_all(rep, crm, old, gw, pool):
    with crm.db() as c:
        staff = [dict(r) for r in c.execute("SELECT id, role, demo, email FROM staff ORDER BY id")]
        plans = [dict(r) for r in c.execute("SELECT p.id, p.case_id, x.owner_id, length(p.body) AS size FROM plans p "
                                            "JOIN cases x ON x.id=p.case_id WHERE p.deleted=0 ORDER BY p.id")]
        cases = [dict(r) for r in c.execute("SELECT id, owner_id FROM cases ORDER BY id")]
    with pool.connection() as c:
        for s in staff:
            if not s["email"]:
                s["email"] = f"staff{s['id']}@eval.test"
                c.execute("UPDATE app.staff SET email=%s WHERE id=%s", (s["email"], s["id"]))
        c.execute("UPDATE app.staff SET active=true")
        c.execute("INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true') ON CONFLICT (key) DO UPDATE SET value='true'")
    with crm.db() as c:
        c.execute("UPDATE staff SET active=1")
        c.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('demo_enabled', 'true')")
    admin = next(s for s in staff if s["role"] == "admin" and not s["demo"])
    managers = [s for s in staff if s["role"] == "manager" and s["demo"] != 1]
    demo = next((s for s in staff if s["demo"] == 1), None)
    people = [admin, *managers] + ([demo] if demo else [])
    # 第一位「有個案計畫」的個管師當主角；另一位個管師沒有這些個案的權限
    m = next(s for s in managers if any(p["owner_id"] == s["id"] for p in plans))
    other = next((s for s in managers if s["id"] != m["id"]), admin)
    mine = [p for p in plans if p["owner_id"] == m["id"]]
    p_full = next((p for p in mine if p["size"]), mine[0])          # 有內容的舊計畫（存檔會留版本）
    m_case = next(c["id"] for c in cases if c["owner_id"] == m["id"])
    not_mine = next(c["id"] for c in cases if c["owner_id"] not in (m["id"], None))
    cc.clear_audit(crm, pool)
    ctx = {"new": None, "sessions": {}}

    def at(when):
        freeze(crm, when)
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

    def call(label, s, method, path, body=None):
        ro, rn = req(s, method, path, body)
        if not rep.same(f"{label} 狀態碼", ro.status_code, rn.status_code):
            print(f"    舊：{ro.text[:200]}\n    新：{rn.text[:200]}")
            return None
        o, n = ro.json(), rn.json()
        if ro.status_code >= 400 and isinstance(o, dict):
            o = {("error" if k == "detail" else k): v for k, v in o.items()}
        rep.same(label, o, n)
        return n

    # ---- T0：清單、權限、新增、第一次存檔、衝突、錯誤
    at(TIMES[0])
    for s in people:
        call(f"清單（{s['id']}）", s, "GET", "/api/plans")
    for q in ("計畫", "%", "_", "a", "  個案計畫  "):
        call(f"搜尋 {q!r}", admin, "GET", f"/api/plans?q={q}")
    call("只看一位個案", m, "GET", f"/api/plans?case={m_case}")
    call("只看別人的個案", m, "GET", f"/api/plans?case={not_mine}")
    for s in people:
        call(f"讀計畫（{s['id']}）", s, "GET", f"/api/plans/{p_full['id']}")
    call("讀不存在的計畫", m, "GET", "/api/plans/999999")
    new = call("新增", m, "POST", "/api/plans", {"case_id": m_case, "title": "  "})
    call("新增（標題）", m, "POST", "/api/plans", {"case_id": str(m_case), "title": "評估與計畫" * 20})
    call("新增：個案編號錯", m, "POST", "/api/plans", {"case_id": "x"})
    call("新增：沒有個案", m, "POST", "/api/plans", {})
    call("新增：別人的個案", m, "POST", "/api/plans", {"case_id": not_mine})
    if demo:
        call("新增：展示帳號", demo, "POST", "/api/plans", {"case_id": m_case})
    pid = new["id"] if new else 0
    call("存檔：空白計畫第一次存", m, "POST", f"/api/plans/{pid}",
         {"title": " 計畫 ", "body": '<h1>評估</h1><p onclick="x">一<script>y</script></p><ol><li>甲<li>乙</ol>', "version": 1})
    call("存檔：內容相同", m, "POST", f"/api/plans/{pid}", {"title": "計畫", "body": "<h2>評估</h2><p>一</p><ol><li>甲</li><li>乙</li></ol>", "version": 2})
    call("存檔：舊計畫（有內容）", m, "POST", f"/api/plans/{p_full['id']}", {"title": "舊計畫改", "body": "<p>改了</p>", "version": None})
    p_ver = call("讀舊計畫", m, "GET", f"/api/plans/{p_full['id']}")
    pv = p_ver["version"] if p_ver else 1
    call("存檔：舊計畫", m, "POST", f"/api/plans/{p_full['id']}", {"title": "舊計畫改", "body": "<p>改了</p>", "version": pv})
    call("存檔：衝突（管理員拿舊版本）", admin, "POST", f"/api/plans/{pid}", {"title": "計畫", "body": "<p>管理員</p>", "version": 1})
    call("存檔：同一人補送相同內容", m, "POST", f"/api/plans/{pid}", {"title": "計畫", "body": "<h2>評估</h2><p>一</p><ol><li>甲</li><li>乙</li></ol>", "version": 1})
    call("存檔：太長", m, "POST", f"/api/plans/{pid}", {"title": "計畫", "body": "字" * 300_001, "version": 2})
    call("存檔：剛好 30 萬", m, "POST", f"/api/plans/{pid}", {"title": "計畫", "body": "<p>" + "字" * 299_993 + "</p>", "version": 2})
    call("存檔：版本格式錯", m, "POST", f"/api/plans/{pid}", {"body": "", "version": "v"})
    call("存檔：版本 null", m, "POST", f"/api/plans/{pid}", {"body": "", "version": None})
    call("存檔：別人的計畫", other, "POST", f"/api/plans/{pid}", {"body": "", "version": 3})
    if demo:
        call("存檔：展示帳號", demo, "POST", f"/api/plans/{pid}", {"body": "", "version": 3})
    call("還原：沒有這個版本", m, "POST", f"/api/plans/{pid}/restore", {"rev_id": 999999})
    call("還原：格式錯", m, "POST", f"/api/plans/{pid}/restore", {"rev_id": "x"})
    call("讀計畫（存檔後）", m, "GET", f"/api/plans/{pid}")

    # ---- 5 分鐘後：再存不留版本；11 分鐘後：留版本
    at(TIMES[1])
    call("存檔：5 分鐘後", m, "POST", f"/api/plans/{pid}", {"title": "計畫", "body": "<p>五分鐘</p>", "version": 4})
    at(TIMES[2])
    call("存檔：11 分鐘後", m, "POST", f"/api/plans/{pid}", {"title": "計畫", "body": "<p>十一分鐘</p>", "version": 5})
    call("版本清單", m, "GET", f"/api/plans/{pid}/revisions")

    # ---- 12 分鐘：衝突後覆蓋（對方內容一定留版本）、還原、刪除
    at(TIMES[3])
    call("衝突", admin, "POST", f"/api/plans/{pid}", {"title": "管理員版", "body": "<p>管理員</p>", "version": 3})
    call("用我的覆蓋", admin, "POST", f"/api/plans/{pid}", {"title": "管理員版", "body": "<p>管理員</p>", "version": 6, "overwrite": 1})
    revs = call("版本清單（覆蓋後）", m, "GET", f"/api/plans/{pid}/revisions") or {"revisions": []}
    for v in revs["revisions"][:3]:
        call(f"讀版本 #{v['id']}", m, "GET", f"/api/plans/{pid}/revisions/{v['id']}")
        call(f"讀版本 #{v['id']}（別人）", other, "GET", f"/api/plans/{pid}/revisions/{v['id']}")
    call("讀版本：不存在", m, "GET", f"/api/plans/{pid}/revisions/999999")
    if revs["revisions"]:
        call("還原", m, "POST", f"/api/plans/{pid}/restore", {"rev_id": revs["revisions"][-1]["id"]})
        call("還原（字串編號）", m, "POST", f"/api/plans/{pid}/restore", {"rev_id": str(revs["revisions"][0]["id"])})
    call("版本清單（還原後）", m, "GET", f"/api/plans/{pid}/revisions")
    call("刪除：別人", other, "POST", f"/api/plans/{pid}/delete", {})
    call("刪除", m, "POST", f"/api/plans/{pid}/delete", {})
    call("刪除後讀", m, "GET", f"/api/plans/{pid}")
    call("刪除後再刪", m, "POST", f"/api/plans/{pid}/delete", {})
    call("刪除後清單", m, "GET", "/api/plans")

    # ---- 31 分鐘後：查看／編輯的稽核重新記一次
    at(TIMES[4])
    call("讀舊計畫（31 分鐘後）", m, "GET", f"/api/plans/{p_full['id']}")
    call("存舊計畫（31 分鐘後）", m, "POST", f"/api/plans/{p_full['id']}", {"title": "舊計畫改", "body": "<p>又改了</p>", "version": pv + 1})
    at(TIMES[5])
    for s in people:
        call(f"清單（最後，{s['id']}）", s, "GET", "/api/plans")
    compare_tables(rep, crm, pool)


def compare_tables(rep, crm, pool):
    q = {
        "plans": ("SELECT id, case_id, title, body, version, deleted, created_by, updated_by, created_at, updated_at FROM plans ORDER BY id",
                  "SELECT id, case_id, title, body, version, deleted::int AS deleted, created_by, updated_by, "
                  "to_char(created_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD\"T\"HH24:MI:SS') AS created_at, "
                  "to_char(updated_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD\"T\"HH24:MI:SS') AS updated_at FROM app.plans ORDER BY id"),
        "plan_revisions": ("SELECT id, plan_id, title, body, staff_id, created_at FROM plan_revisions ORDER BY id",
                           "SELECT id, plan_id, title, body, staff_id, "
                           "to_char(created_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD\"T\"HH24:MI:SS') AS created_at "
                           "FROM app.plan_revisions ORDER BY id"),
        "稽核": ("SELECT staff_id, action, case_id, detail, ip, created_at FROM audit ORDER BY id",
               "SELECT staff_id, action, case_id, detail, host(ip) AS ip, "
               "to_char(created_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD\"T\"HH24:MI:SS') AS created_at FROM app.audit ORDER BY id"),
    }
    for k, (qo, qn) in q.items():
        with crm.db() as c:
            o = [dict(r) for r in c.execute(qo)]
        with pool.connection() as c:
            n = [dict(r) for r in c.execute(qn)]
        rep.same(f"寫入後：{k}", o, n)


if __name__ == "__main__":
    sys.exit(main())
