"""LINE Bot 新舊比對：同一批 webhook 事件分別交給舊專案 line_bot（create_app 的 /callback）與新版 Bot.handle，
比對「要送給 LINE 的內容」與「記進後台的對話」完全相同。

舊程式只讀執行：DATA_DIR 指到暫存資料夾（建立暫存的 crm.sqlite、bot_state.sqlite），LINE API 全部攔截不連線。
"""
import base64
import hashlib
import hmac
import json
from datetime import datetime, timedelta

import pytest

from core.care import CareDB
from core.linebot import defaults as new_defaults
from core.linebot import flex as new_flex
from core.linebot import texts as new_texts
from core.linebot.bot import Bot
from core.linebot.client import LineClient, LineConfig
from core.linebot.store import TZ, Store

FAMILY, STAFF, VISITOR = "U" + "1" * 32, "U" + "2" * 32, "U" + "3" * 32
CALC_TEXT = ("【長照試算結果】\n長照等級第 5 級｜第三類（一般戶）\n居住地：桃園市桃園區\n"
             "・BA07 協助沐浴及洗頭 × 8 次／月\n・GA09 居家喘息服務 × 10 次／年\n輔具組別：第二組\n"
             "・FA22 固定式扶手 × 30（購置）\n試算僅供參考，實際以照管專員核定為準。")


def ev(uid, kind, n, **m):
    """組一個 webhook 事件；n 讓 replyToken、webhookEventId、message id 都不重複。"""
    base = {"source": {"type": "user", "userId": uid}, "replyToken": f"rt-{n}", "webhookEventId": f"ev-{n}",
            "timestamp": 1764000000000 + n, "mode": "active"}
    if kind in ("follow", "unfollow"):
        if kind == "unfollow":
            base.pop("replyToken")
        return {**base, "type": kind}
    return {**base, "type": "message", "message": {"id": str(900000 + n), **m}}


SCRIPT = [
    ev(FAMILY, "follow", 1),
    ev(FAMILY, "message", 2, type="text", text="你好，想請問居家服務"),
    ev(FAMILY, "message", 3, type="text", text="再問一次"),                       # 當天第二則：不再提示
    ev(FAMILY, "message", 4, type="text", text="說明"),
    ev(FAMILY, "message", 5, type="text", text="我的資料"),
    ev(FAMILY, "message", 6, type="location", title="家", address="330桃園市桃園區中正路1號"),
    ev(FAMILY, "message", 7, type="text", text="我的資料"),
    ev(FAMILY, "message", 8, type="text", text=CALC_TEXT),
    ev(FAMILY, "message", 9, type="sticker", packageId="1", stickerId="13"),
    ev(FAMILY, "message", 10, type="image", contentProvider={"type": "line"}),
    ev(FAMILY, "message", 11, type="file", fileName="診斷書.pdf", fileSize=100),
    ev(FAMILY, "message", 12, type="location", title="?", address="somewhere"),
    ev(FAMILY, "message", 13, type="text", text="訪視時間"),
    ev(FAMILY, "message", 14, type="text", text="清除我的資料"),
    ev(FAMILY, "message", 15, type="text", text="我的資料"),
    ev(STAFF, "message", 20, type="text", text="你好"),
    ev(STAFF, "message", 21, type="text", text="我的資料"),
    ev(STAFF, "message", 22, type="text", text="說明"),
    ev(STAFF, "message", 23, type="text", text=CALC_TEXT),
    ev(VISITOR, "message", 30, type="text", text="訪視時間"),
    ev(FAMILY, "unfollow", 40),
]


# ---------------------------------------------------------------- 舊系統
@pytest.fixture(scope="module")
def old_env(old_line_bot):
    lb = old_line_bot
    import crm_store as crm
    sent = []
    cfg = lb.Config()
    line = lb.Line(cfg)
    line._post = lambda path, body: sent.append((path, body)) or {}
    line._call = lambda method, path, body=None: sent.append((f"{method} {path}", body or {})) or {}
    line.profile = lambda uid: {}
    def no_content(_mid):
        raise OSError("測試不下載檔案")
    line.content = no_content
    bot = lb.Bot(cfg)
    app = lb.create_app(bot, line)

    class Now:          # 背景執行緒改成立刻執行，事件依序處理
        def submit(self, fn, *a):
            fn(*a)
    app.state.pool = Now()
    from fastapi.testclient import TestClient
    client = TestClient(app)

    def post(events):
        body = json.dumps({"destination": "x", "events": events}, ensure_ascii=False).encode()
        sig = base64.b64encode(hmac.new(cfg.secret.encode(), body, hashlib.sha256).digest()).decode()
        r = client.post("/callback", content=body, headers={"x-line-signature": sig, "content-type": "application/json"})
        assert r.status_code == 200, r.text

    return {"lb": lb, "crm": crm, "cfg": cfg, "sent": sent, "post": post}


def old_setup(o, mode):
    crm = o["crm"]
    with crm.db() as c:
        for t in ("messages", "appointments", "sessions"):
            c.execute(f"DELETE FROM {t}")
        c.execute("UPDATE staff SET line_case_id=NULL")
        c.execute("DELETE FROM cases")
        c.execute("DELETE FROM staff")
    crm.save_settings({"bot_mode": mode})
    staff_case = crm.upsert_case(STAFF, "個管師", "")
    sid = crm.create_staff("cm01", "個管師甲", "manager", password="Password-12345")
    crm.bind_staff_line(sid, staff_case)
    visitor = crm.upsert_case(VISITOR, "訪客", "")
    for days, status in ((-40, "done"), (-10, "confirmed"), (5, "confirmed"), (8, "cancelled")):
        # 用台灣時間（railway run 的環境是 UTC：台灣凌晨 0～8 點時，datetime.now() 會差一天，和新系統對不上）
        t = (datetime.now(TZ).replace(tzinfo=None) + timedelta(days=days)).replace(hour=10, minute=30, second=0, microsecond=0)
        with crm.db() as c:
            c.execute("INSERT INTO appointments (case_id, kind, starts_at, duration, place, note, status, created_by, "
                      "staff_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                      (visitor, "home", t.strftime("%Y-%m-%d %H:%M"), 60, "到府訪視", "請準備健保卡", status, "staff",
                       sid, crm.now(), crm.now()))
    o["sent"].clear()


def old_messages(o):
    crm = o["crm"]
    with crm.db() as c:
        return [(r["line_user_id"], r["direction"], r["kind"], r["text"], r["delivery"]) for r in c.execute(
            "SELECT x.line_user_id, m.direction, m.kind, m.text, m.delivery FROM messages m JOIN cases x ON x.id=m.case_id "
            "ORDER BY m.id")]


# ---------------------------------------------------------------- 新系統
@pytest.fixture(scope="module")
def new_env(app_pool, old_env):
    cfg = LineConfig(secret=old_env["cfg"].secret, token="t", liff_id=old_env["cfg"].liff_id, dry_run=True)
    line = LineClient(cfg)
    bot = Bot(Store(app_pool), CareDB(app_pool), line)
    return {"bot": bot, "line": line, "pool": app_pool}


def new_setup(n, mode):
    with n["pool"].connection() as c:
        c.execute("TRUNCATE bot.history, bot.profiles")
        c.execute("TRUNCATE app.messages, app.appointments, app.law_queries, app.audit, app.work_snooze RESTART IDENTITY CASCADE")
        c.execute("TRUNCATE app.cases, app.staff CASCADE")      # 連同其他測試留下的計畫、流程等（不依賴執行順序）
        c.execute("DELETE FROM app.settings")
        c.execute("INSERT INTO app.settings (key, value) VALUES ('bot_mode', %s)", (json.dumps(mode),))
        staff_case = c.execute("INSERT INTO app.cases (line_user_id, display_name) VALUES (%s,'個管師') RETURNING id",
                               (STAFF,)).fetchone()["id"]
        sid = c.execute("INSERT INTO app.staff (username, display_name, role, line_case_id) VALUES "
                        "('cm01','個管師甲','manager',%s) RETURNING id", (staff_case,)).fetchone()["id"]
        visitor = c.execute("INSERT INTO app.cases (line_user_id, display_name) VALUES (%s,'訪客') RETURNING id",
                            (VISITOR,)).fetchone()["id"]
        for days, status in ((-40, "done"), (-10, "confirmed"), (5, "confirmed"), (8, "cancelled")):
            t = (datetime.now(TZ) + timedelta(days=days)).replace(hour=10, minute=30, second=0, microsecond=0)
            c.execute("INSERT INTO app.appointments (case_id, kind, starts_at, duration, place, note, status, created_by, "
                      "staff_id) VALUES (%s,'home',%s,60,'到府訪視','請準備健保卡',%s,'staff',%s)", (visitor, t, status, sid))
    n["line"].sent.clear()


def new_messages(n):
    with n["pool"].connection() as c:
        return [(r["line_user_id"], r["direction"], r["kind"], r["text"], r["delivery"]) for r in c.execute(
            "SELECT x.line_user_id, m.direction, m.kind, m.text, m.delivery FROM app.messages m "
            "JOIN app.cases x ON x.id=m.case_id ORDER BY m.id")]


# ---------------------------------------------------------------- 比對
def old_words(v):
    """刻意和舊系統不同（2026-11-28 使用者要求）：民眾選單「訪視時間」改名「家訪紀錄」；字卡的綠色系改成藍染。
    比對時換回舊名稱、舊顏色。"""
    if isinstance(v, str):
        return v.replace(new_flex.RECORD_WORD, new_flex.VISIT_WORD)
    if isinstance(v, (dict, list)):
        s = json.dumps(v, ensure_ascii=False).replace(new_flex.RECORD_WORD, new_flex.VISIT_WORD)
        for n, o in new_flex.LEGACY_COLORS.items():
            s = s.replace(f'"{n}"', f'"{o}"')
        return json.loads(s)
    return v


def test_constants_identical(old_line_bot):
    import crm_store
    import line_flex
    for k in ("FALLBACK", "CLEAR_WORDS", "HELP_TEXT", "FAMILY_HINT", "STAFF_CHAT_HINT", "HELP_WORDS"):
        assert old_words(getattr(new_texts, k)) == getattr(old_line_bot, k), k
    assert new_defaults.DEFAULT_SETTINGS == crm_store.DEFAULT_SETTINGS
    assert new_flex.VISIT_WORD == line_flex.VISIT_WORD
    for text in (CALC_TEXT, "【長照試算結果】\n沒有等級", "【長照試算結果】\n長照等級第 3 級｜第一類（低收）"):
        assert new_texts.parse_calc_summary(text) == old_line_bot.parse_calc_summary(text)


def test_flex_cards_identical(old_line_bot):
    import line_flex as old
    url, ask = "https://liff.line.me/x-y", "https://liff.line.me/x-y/ask"
    assert old_words(new_flex.help_bubble(url)) == old.help_bubble(url)
    assert old_words(new_flex.family_help_bubble(url, ask)) == old.family_help_bubble(url, ask)
    assert old_words(new_flex.answer_bubble("第一行\n・條列\n\n出處：某辦法", ["estimate_cost"])) == \
        old.answer_bubble("第一行\n・條列\n\n出處：某辦法", ["estimate_cost"])
    assert new_flex.quick_reply(url, True, ask) == old.quick_reply(url, True, ask)
    a = {"starts_at": "2026-12-01 14:30", "duration": 60, "place": "到府訪視", "note": "備註", "status": "confirmed"}
    for kind in ("created", "confirmed", "updated", "cancelled", "remind"):
        assert old_words(new_flex.appt_bubble(kind, a)) == old.appt_bubble(kind, a)
    assert old_words(new_flex.visit_messages([a, {**a, "status": "done"}], 15)) == old.visit_messages([a, {**a, "status": "done"}], 15)
    assert old_words(new_flex.visit_messages([], 0)) == old.visit_messages([], 0)


def as_old(call):
    """刻意和舊系統不同（2026-11-27 使用者要求）：民眾留言提示、個管師聊天室提示從純文字改成字卡，
    下方快速按鈕改成圖文選單的功能。比對時換回舊系統的純文字格式與按鈕，其餘 LINE 呼叫仍逐字比對。"""
    path, body = call
    msgs = []
    for m in body.get("messages", []):
        if m.get("type") == "flex" and m.get("altText") in (new_texts.FAMILY_HINT, new_texts.STAFF_CHAT_HINT):
            assert m["contents"] == new_flex.answer_bubble(m["altText"], []), "提示字卡用的是一般回答卡"
            t = {"type": "text", "text": m["altText"]}
            q = m.get("quickReply") or {"items": []}
            labels = [x["action"]["label"] for x in q["items"]]
            calc = next(x for x in q["items"] if x["action"]["label"] == "費用試算")
            if m["altText"] == new_texts.STAFF_CHAT_HINT:
                assert labels == ["今日待辦", "管理平台", "行事曆", "費用試算", "法規查詢", "通訊錄"], labels  # 同個管師版圖文選單（「個案對話」格的按鈕叫「管理平台」）
                assert q["items"][1]["action"]["uri"].endswith("/?openExternalBrowser=1#cases")  # 2026-11-28：用手機瀏覽器開後台個案頁
                law = {"type": "action", "action": {"type": "uri", "label": "⚖️ 法規查詢", "uri": calc["action"]["uri"] + "/law"}}
                t["quickReply"] = {"items": [law]}                                     # 舊系統只有這一顆
            else:
                assert labels == ["費用試算", "問題詢問", "家訪紀錄"], labels
                ask = next(x for x in q["items"] if x["action"]["label"] == "問題詢問")
                help_ = {"type": "action", "action": {"type": "message", "label": "使用說明", "text": "說明"}}
                t["quickReply"] = {"items": [ask, calc, help_]}                        # 舊系統的三顆
            m = t
        msgs.append(m)
    return path, old_words({**body, "messages": msgs}) if "messages" in body else body


@pytest.mark.parametrize("mode", ["auto", "record_only"])
def test_event_replay_identical(old_env, new_env, mode):
    old_setup(old_env, mode)
    new_setup(new_env, mode)
    for e in SCRIPT:                      # 一次一個事件，兩邊都依序處理
        e = {**e, "webhookEventId": f"{mode}-{e['webhookEventId']}"}   # 舊程式會略過處理過的事件編號
        old_env["post"]([e])
        new_env["bot"].handle(e)
    old_sent, new_sent = old_env["sent"], new_env["line"].sent
    assert len(new_sent) == len(old_sent), (mode, [p for p, _ in old_sent], [p for p, _ in new_sent])
    for i, (o, n) in enumerate(zip(old_sent, new_sent)):
        assert as_old(n) == o, f"第 {i} 個 LINE 呼叫不同（{mode}）"
    assert [tuple(old_words(x) for x in r) for r in new_messages(new_env)] == old_messages(old_env)


def test_duplicate_reply_paths_cover_all_branches(old_env, new_env):
    """保險：腳本確實走到每一種回覆（說明卡、純文字、試算卡、訪視卡、個管師提示），不是兩邊都沒送東西。"""
    new_setup(new_env, "auto")
    for e in SCRIPT:
        new_env["bot"].handle(e)
    kinds = json.dumps([b for _, b in new_env["line"].sent], ensure_ascii=False)
    for needle in ("長照小幫手使用說明", "長照費用試算結果", "歷年訪視時間", "⚖️ 法規查詢", "已記住居住地", "目前沒有已確認的訪視紀錄"):
        assert needle in kinds, needle
