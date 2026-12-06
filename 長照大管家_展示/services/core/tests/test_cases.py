"""後台個案對話碰 LINE 的部分：回覆憑證、回覆／推送、已讀、訊息額度、檔案讀取 API。規則同舊系統 crm_server.py。"""
import json
from dataclasses import replace
from datetime import timedelta

import httpx
import pytest
from fastapi.testclient import TestClient

from core import main
from core.cases import PUSH_NEEDED, CaseLine, ReplyError
from core.config import Settings
from core.files import LocalFiles
from core.linebot.client import LineClient, LineConfig
from core.linebot.store import now

UID = "U" + "c" * 32
H = {"x-internal-token": "tok"}


class FakeLine:
    """記錄送到 LINE 的請求；fail＝{路徑: HTTP 狀態} 讓指定的呼叫失敗。"""

    def __init__(self, fail=None):
        self.calls, self.fail = [], dict(fail or {})

    def client(self) -> LineClient:
        def handler(req: httpx.Request) -> httpx.Response:
            path = req.url.path.removeprefix("/v2/bot")
            body = json.loads(req.content) if req.content else None
            self.calls.append((req.method, path, body))
            if path in self.fail:
                return httpx.Response(self.fail[path], json={"message": "Invalid reply token"})
            if path == "/message/quota":
                return httpx.Response(200, json={"type": "limited", "value": 200})
            if path == "/message/quota/consumption":
                return httpx.Response(200, json={"totalUsage": 37})
            return httpx.Response(200, json={})
        return LineClient(LineConfig("sec", "tok", "123-abc", False), http=httpx.Client(transport=httpx.MockTransport(handler)))


@pytest.fixture()
def db(app_pool):
    with app_pool.connection() as c:
        c.execute("TRUNCATE app.staff, app.cases, app.messages, app.audit RESTART IDENTITY CASCADE")
        c.execute("INSERT INTO app.staff (username, display_name, role) VALUES ('a','管理員','admin')")
        c.execute("INSERT INTO app.cases (line_user_id, display_name) VALUES (%s,'王小明')", (UID,))
    return app_pool


def add_in(pool, age_s=0, token="rt", read_token=None, text="你好"):
    with pool.connection() as c:
        return c.execute(
            "INSERT INTO app.messages (case_id, direction, kind, text, reply_token, read_token, created_at) "
            "VALUES (1,'in','text',%s,%s,%s,%s) RETURNING id",
            (text, token, read_token, now() - timedelta(seconds=age_s))).fetchone()["id"]


def rows(pool, sql, *args):
    with pool.connection() as c:
        return c.execute(sql, args).fetchall()


def test_take_reply_token_rules(db):
    cl = CaseLine(db, None)
    add_in(db, age_s=10, token="old-but-not-latest")
    add_in(db, age_s=5, token="rt-new")
    assert cl.take_reply_token(1) == "rt-new"
    assert cl.take_reply_token(1) is None                       # 取出即作廢（同個案全部作廢）
    assert rows(db, "SELECT count(*) AS n FROM app.messages WHERE reply_token IS NOT NULL")[0]["n"] == 0
    add_in(db, age_s=51, token="expired")
    assert cl.take_reply_token(1) is None                       # 超過 50 秒
    add_in(db, age_s=1, token="rt-a")
    add_in(db, age_s=0, token=None)                             # 最新一則沒有憑證 → 不往前找
    assert cl.take_reply_token(1) is None


def test_reply_uses_free_reply_then_records(db):
    fl = FakeLine()
    add_in(db, age_s=3, token="rt-1")
    r = CaseLine(db, fl.client()).reply(1, 1, "  好的，明天下午到府  ", allow_push=False)
    assert r["delivery"] == "reply"
    assert fl.calls == [("POST", "/message/reply", {"replyToken": "rt-1",
                                                     "messages": [{"type": "text", "text": "好的，明天下午到府"}]})]
    m = rows(db, "SELECT direction, kind, text, staff_id, delivery FROM app.messages ORDER BY id DESC LIMIT 1")[0]
    assert m == {"direction": "staff", "kind": "text", "text": "好的，明天下午到府", "staff_id": 1, "delivery": "reply"}
    assert rows(db, "SELECT last_preview FROM app.cases")[0]["last_preview"] == "👤 好的，明天下午到府"


def test_reply_needs_push_confirmation(db):
    fl = FakeLine()
    add_in(db, age_s=60, token="rt-old")
    cl = CaseLine(db, fl.client())
    with pytest.raises(ReplyError) as e:
        cl.reply(1, 1, "嗨", allow_push=False)
    assert (e.value.status, str(e.value)) == (409, PUSH_NEEDED)
    assert fl.calls == [] and rows(db, "SELECT count(*) AS n FROM app.messages WHERE direction='staff'")[0]["n"] == 0
    assert cl.reply(1, 1, "嗨", allow_push=True)["delivery"] == "push"
    assert fl.calls == [("POST", "/message/push", {"to": UID, "messages": [{"type": "text", "text": "嗨"}]})]


def test_reply_token_rejected(db):
    fl = FakeLine(fail={"/message/reply": 400})
    add_in(db, age_s=1, token="rt-bad")
    cl = CaseLine(db, fl.client())
    with pytest.raises(ReplyError) as e:
        cl.reply(1, 1, "嗨", allow_push=False)
    assert e.value.status == 409
    add_in(db, age_s=1, token="rt-bad2")
    assert cl.reply(1, 1, "嗨", allow_push=True)["delivery"] == "push"
    assert [c[1] for c in fl.calls] == ["/message/reply", "/message/reply", "/message/push"]


def test_reply_errors(db):
    with pytest.raises(ReplyError) as e:
        CaseLine(db, None).reply(1, 1, "嗨", True)
    assert e.value.status == 503
    cl = CaseLine(db, FakeLine().client())
    for text in ("   ", "長" * 2001):
        with pytest.raises(ReplyError) as e:
            cl.reply(1, 1, text, True)
        assert e.value.status == 400
    with pytest.raises(ReplyError) as e:
        cl.reply(99, 1, "嗨", True)
    assert e.value.status == 404
    blocked = CaseLine(db, FakeLine(fail={"/message/push": 403}).client())
    with pytest.raises(ReplyError) as e:
        blocked.reply(1, 1, "嗨", True)
    assert e.value.status == 502 and "封鎖" in str(e.value)
    assert rows(db, "SELECT count(*) AS n FROM app.messages WHERE direction='staff'")[0]["n"] == 0


def test_mark_read(db):
    a = add_in(db, read_token="r1")
    b = add_in(db, read_token="r2")
    fl = FakeLine()
    r = CaseLine(db, fl.client()).mark_read(1)
    assert r["ids"] == [a, b] and fl.calls == [("POST", "/chat/markAsRead", {"markAsReadToken": "r2"})]
    got = rows(db, "SELECT id, read_at IS NOT NULL AS read, read_token FROM app.messages ORDER BY id")
    assert got == [{"id": a, "read": True, "read_token": None}, {"id": b, "read": True, "read_token": None}]
    assert CaseLine(db, fl.client()).mark_read(1)["ids"] == []           # 沒有待標的
    c = add_in(db, read_token="r3")
    bad = FakeLine(fail={"/chat/markAsRead": 500})
    assert CaseLine(db, bad.client()).mark_read(1)["ids"] == []         # LINE 失敗：有憑證的維持未讀，下次再試
    assert rows(db, "SELECT id FROM app.messages WHERE read_at IS NULL") == [{"id": c}]


def test_mark_read_without_token(db):
    """「問題詢問」表單與搬來的舊訊息沒有 LINE 已讀憑證：不呼叫 LINE，直接在新系統標已讀（家屬在問題詢問頁看到「個管師已讀」）。"""
    from core.linebot.store import Store
    ask = Store(db).add_ask(1, "下週可以改時間嗎")
    old = add_in(db, token=None, read_token=None)
    tok = add_in(db, read_token="r9")
    fl = FakeLine(fail={"/chat/markAsRead": 500})
    r = CaseLine(db, fl.client()).mark_read(1)
    assert r["ids"] == [ask, old]                                        # 有憑證的那則因 LINE 失敗維持未讀
    assert [x["read"] for x in Store(db).list_asks(1)] == [True]
    assert rows(db, "SELECT id FROM app.messages WHERE read_at IS NULL") == [{"id": tok}]
    assert CaseLine(db, None).mark_read(1)["ids"] == []                  # 沒設定 LINE：有憑證的不動


def test_quota(db):
    assert CaseLine(db, None).quota() == {"available": False}
    assert CaseLine(db, LineClient(LineConfig("s", "t", "", True))).quota() == {"available": False}
    assert CaseLine(db, FakeLine().client()).quota() == {"available": True, "type": "limited", "value": 200, "used": 37}
    assert CaseLine(db, FakeLine(fail={"/message/quota": 500}).client()).quota() == {"available": False}


def test_internal_endpoints(db, tmp_path, monkeypatch):
    files = LocalFiles(tmp_path)
    files.put("cases/1/123.jpg", b"\xff\xd8jpeg", "image/jpeg")
    s = replace(Settings.from_env(), internal_token="tok", database_url="", supabase_db_url="")
    monkeypatch.setattr(main.state, "settings", s, raising=False)
    monkeypatch.setattr(main.state, "files", files)
    fl = FakeLine()
    monkeypatch.setattr(main.state, "cases", CaseLine(db, fl.client()))
    client = TestClient(main.app)
    assert client.get("/internal/files?name=cases/1/123.jpg").status_code == 404        # 沒有內部權杖
    r = client.get("/internal/files?name=cases/1/123.jpg", headers=H)
    assert (r.status_code, r.content, r.headers["content-type"]) == (200, b"\xff\xd8jpeg", "image/jpeg")
    assert client.get("/internal/files?name=../x", headers=H).status_code == 400
    assert client.get("/internal/files?name=cases/1/none.jpg", headers=H).status_code == 404
    add_in(db, age_s=70, token="x")
    r = client.post("/internal/cases/1/reply", json={"staff_id": 1, "text": "嗨"}, headers=H)
    assert (r.status_code, r.json()["detail"]) == (409, PUSH_NEEDED)
    r = client.post("/internal/cases/1/reply", json={"staff_id": 1, "text": "嗨", "allow_push": True}, headers=H)
    assert r.status_code == 200 and r.json()["delivery"] == "push"
    assert client.post("/internal/cases/1/mark_read", headers=H).json()["ids"] == [1]   # 測試開頭那則沒有已讀憑證
    assert client.get("/internal/line/quota", headers=H).json()["used"] == 37


def test_no_line_case_cannot_reply_or_notify(db):
    """未加 LINE 的個案（照管名冊匯入，2026-11-29）：不能回覆、不能送通知卡、不送提醒；不呼叫 LINE。"""
    from datetime import datetime

    from core.appts import ApptLine, NoticeError, TZ
    fake = FakeLine()
    line = fake.client()
    with db.connection() as c:
        c.execute("INSERT INTO app.cases (line_user_id, display_name, followed) VALUES (NULL,'未加 LINE',false)")
        t = datetime.now(TZ) + timedelta(days=1)
        c.execute("INSERT INTO app.appointments (case_id, kind, starts_at, duration, status, created_by, staff_id, "
                  "remind1_at) VALUES (2,'home',%s,60,'confirmed','staff',1,%s)", (t, t - timedelta(hours=2)))
    cl = CaseLine(db, line)
    with pytest.raises(ReplyError) as e:
        cl.reply(2, 1, "你好", allow_push=True)
    assert (e.value.status, str(e.value)) == (409, "這位個案未加 LINE，無法傳送訊息")
    ap = ApptLine(db, line, cl, True)
    with pytest.raises(NoticeError) as e2:
        ap.send_notice(1, "created", 1)
    assert e2.value.status == 409
    assert ap.due_reminders(datetime.now(TZ).replace(hour=12)) == []
    assert fake.calls == []
