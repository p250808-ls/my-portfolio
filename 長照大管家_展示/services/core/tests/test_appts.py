"""訪談行程碰 LINE 的部分：通知卡、到期提醒、家屬看自己的行程。規則同舊系統 appt_notify.py／line_bot.py／crm_store.py。"""
import json
from dataclasses import replace
from datetime import datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from core import main
from core.appts import ApptLine, NoticeError
from core.cases import CaseLine
from core.config import Settings
from core.linebot.store import TZ, now

from test_cases import UID, FakeLine, rows

H = {"x-internal-token": "tok"}


def tw(s: str) -> datetime:
    return datetime.fromisoformat(s).replace(tzinfo=TZ)


@pytest.fixture()
def db(app_pool):
    with app_pool.connection() as c:
        c.execute("TRUNCATE app.staff, app.cases, app.messages, app.appointments, app.audit RESTART IDENTITY CASCADE")
        c.execute("INSERT INTO app.staff (username, display_name, role) VALUES ('a','管理員','admin')")
        c.execute("INSERT INTO app.cases (line_user_id, display_name, followed) VALUES (%s,'王小明', true)", (UID,))
    return app_pool


def add_appt(pool, starts, status="confirmed", r1_at=None, r2_at=None, case_id=1, **kw):
    with pool.connection() as c:
        return c.execute(
            "INSERT INTO app.appointments (case_id, kind, starts_at, duration, place, note, status, created_by, staff_id, "
            "remind1, remind1_at, remind2, remind2_at, remind1_sent, remind1_skipped) "
            "VALUES (%s,'review',%s,60,'到府訪視','帶健保卡',%s,'staff',1,%s,%s,%s,%s,%s,%s) RETURNING id",
            (case_id, tw(starts), status, 1440 if r1_at else None, r1_at and tw(r1_at), 60 if r2_at else None,
             r2_at and tw(r2_at), kw.get("sent"), kw.get("skipped", False))).fetchone()["id"]


def appts(pool, line, enabled=True):
    return ApptLine(pool, line, CaseLine(pool, line), enabled)


def test_notice_reply_then_push(db):
    fl = FakeLine()
    a = add_appt(db, "2026-12-03 14:00")
    with db.connection() as c:
        c.execute("INSERT INTO app.messages (case_id, direction, kind, text, reply_token) VALUES (1,'in','text','好','rt-9')")
    ap = appts(db, fl.client())
    assert ap.send_notice(a, "created", 1) == {"delivery": "reply"}
    method, path, body = fl.calls[0]
    assert path == "/message/reply" and body["replyToken"] == "rt-9"
    m = body["messages"][0]
    assert m["type"] == "flex" and m["altText"] == "【已為您安排訪談】12/3（四）14:00"
    assert ap.send_notice(a, "updated", 1) == {"delivery": "push"}          # 憑證用過就作廢
    assert fl.calls[1][1] == "/message/push" and fl.calls[1][2]["to"] == UID
    got = rows(db, "SELECT direction, text, staff_id, delivery FROM app.messages WHERE direction='staff' ORDER BY id")
    assert got == [{"direction": "staff", "text": "[訪談通知卡] 【已為您安排訪談】12/3（四）14:00", "staff_id": 1, "delivery": "reply"},
                   {"direction": "staff", "text": "[訪談通知卡] 【訪談時間已更新】12/3（四）14:00", "staff_id": 1, "delivery": "push"}]


def test_notice_errors(db):
    a = add_appt(db, "2026-12-03 14:00")
    with pytest.raises(NoticeError) as e:
        appts(db, None).send_notice(a, "created", 1)
    assert e.value.status == 503
    with pytest.raises(NoticeError) as e:
        appts(db, FakeLine().client()).send_notice(a, "remind", 1)
    assert e.value.status == 400
    with pytest.raises(NoticeError) as e:
        appts(db, FakeLine().client()).send_notice(999, "created", 1)
    assert e.value.status == 404
    with pytest.raises(NoticeError) as e:
        appts(db, FakeLine(fail={"/message/push": 403}).client()).send_notice(a, "cancelled", 1)
    assert (e.value.status, e.value.detail) == (502, {"line_status": 403})
    assert rows(db, "SELECT count(*) AS n FROM app.messages")[0]["n"] == 0


def test_reminders(db):
    fl = FakeLine()
    a = add_appt(db, "2026-12-03 14:00", r1_at="2026-12-02 14:00", r2_at="2026-12-03 13:00")
    b = add_appt(db, "2026-12-03 15:00", r1_at="2026-12-02 09:00")               # 錯過超過 3 小時 → 不補送
    add_appt(db, "2026-12-03 16:00", status="requested", r1_at="2026-12-02 14:00")  # 還沒確認
    add_appt(db, "2026-12-02 14:00", r1_at="2026-12-02 14:00")                  # 行程已經開始
    add_appt(db, "2026-12-04 14:00", r1_at="2026-12-02 14:00", sent=now(), skipped=True)  # 已略過
    ap = appts(db, fl.client())
    assert ap.run_reminders(tw("2026-12-02 07:59")) == {"enabled": True, "sent": 0}   # 夜間不送
    assert ap.run_reminders(tw("2026-12-02 14:00:30")) == {"enabled": True, "sent": 1}
    assert [c[2]["to"] for c in fl.calls] == [UID]
    assert fl.calls[0][2]["messages"][0]["altText"] == "【訪談提醒】12/3（四）14:00"
    assert ap.run_reminders(tw("2026-12-02 14:05")) == {"enabled": True, "sent": 0}   # 同一筆不重複送
    got = rows(db, "SELECT id, remind1_sent IS NOT NULL AS s1, remind1_skipped AS k1 FROM app.appointments WHERE id IN (%s,%s) "
                   "ORDER BY id", a, b)
    assert got == [{"id": a, "s1": True, "k1": False}, {"id": b, "s1": True, "k1": True}]
    assert ap.run_reminders(tw("2026-12-03 13:00")) == {"enabled": True, "sent": 1}   # 第二次提醒
    m = rows(db, "SELECT direction, text, delivery FROM app.messages ORDER BY id")
    assert m == [{"direction": "bot", "text": "[訪談提醒卡] 【訪談提醒】12/3（四）14:00", "delivery": "push"}] * 2


def test_demo_case_no_notice_no_reminder(db):
    """新系統新增：虛擬個案的 LINE 帳號是假的 → 不送通知卡、不送提醒、不記對話（2026-11-27 使用者實測回報 HTTP 400）。"""
    fl = FakeLine()
    with db.connection() as c:
        c.execute("INSERT INTO app.cases (line_user_id, display_name, followed, demo) VALUES ('demo-001-abcdef','黃文雄', true, 1)")
    a = add_appt(db, "2026-12-03 14:00", r1_at="2026-12-02 14:00", case_id=2)
    ap = appts(db, fl.client())
    assert ap.send_notice(a, "created", 1) == {"delivery": "demo"}
    assert ap.run_reminders(tw("2026-12-02 14:00:30")) == {"enabled": True, "sent": 0}
    assert fl.calls == []
    assert rows(db, "SELECT count(*) AS n FROM app.messages")[0]["n"] == 0


def test_reminders_window_and_switch(db):
    fl = FakeLine()
    add_appt(db, "2026-12-03 08:00", r1_at="2026-12-02 20:00")
    assert appts(db, fl.client(), enabled=False).run_reminders(tw("2026-12-02 20:00")) == {"enabled": False, "sent": 0}
    assert appts(db, fl.client()).run_reminders(tw("2026-12-02 20:01")) == {"enabled": True, "sent": 0}  # 超過 20:00 不送
    assert appts(db, fl.client()).run_reminders(tw("2026-12-02 20:00:59")) == {"enabled": True, "sent": 1}
    with db.connection() as c:
        c.execute("UPDATE app.cases SET followed=false")
    add_appt(db, "2026-12-05 09:00", r1_at="2026-12-04 09:00")
    assert appts(db, fl.client()).run_reminders(tw("2026-12-04 09:00")) == {"enabled": True, "sent": 0}  # 已封鎖


def test_push_failure_keeps_claim(db):
    """推送失敗：同舊系統，已搶占的不再重送（避免一直重試轟炸），只記 log。"""
    add_appt(db, "2026-12-03 14:00", r1_at="2026-12-02 14:00")
    ap = appts(db, FakeLine(fail={"/message/push": 500}).client())
    assert ap.run_reminders(tw("2026-12-02 14:00")) == {"enabled": True, "sent": 0}
    assert ap.run_reminders(tw("2026-12-02 14:05")) == {"enabled": True, "sent": 0}
    assert rows(db, "SELECT count(*) AS n FROM app.messages")[0]["n"] == 0


def test_user_appointments(db):
    old = (now() - timedelta(days=70)).strftime("%Y-%m-%d") + " 10:00"
    add_appt(db, old)
    a = add_appt(db, "2027-01-04 14:00", r1_at="2027-01-03 14:00")
    got = appts(db, None).user_appointments(1)
    assert got == [{"id": a, "starts_at": "2027-01-04 14:00", "duration": 60, "place": "到府訪視", "note": "帶健保卡",
                    "status": "confirmed", "status_label": "已確認", "label": "1/4（一）14:00", "created_by": "staff",
                    "remind1": 1440, "remind2": None, "remind1_at": "2027-01-03 14:00", "remind2_at": None}]


def test_internal_endpoints(db, monkeypatch):
    s = replace(Settings.from_env(), internal_token="tok", database_url="", supabase_db_url="")
    monkeypatch.setattr(main.state, "settings", s, raising=False)
    fl = FakeLine()
    monkeypatch.setattr(main.state, "appts", appts(db, fl.client()))
    client = TestClient(main.app)
    a = add_appt(db, "2026-12-03 14:00", r1_at="2026-12-02 14:00")
    assert client.post(f"/internal/appointments/{a}/notice", json={"kind": "created", "staff_id": 1}).status_code == 404
    r = client.post(f"/internal/appointments/{a}/notice", json={"kind": "created", "staff_id": 1}, headers=H)
    assert r.json() == {"delivery": "push"}
    monkeypatch.setattr(main.state, "appts", appts(db, FakeLine(fail={"/message/push": 403}).client()))
    r = client.post(f"/internal/appointments/{a}/notice", json={"kind": "created", "staff_id": 1}, headers=H)
    assert (r.status_code, r.json()["detail"]) == (502, {"line_status": 403})
    monkeypatch.setattr(main.state, "appts", appts(db, fl.client()))
    r = client.post("/internal/reminders/run", json={"at": "2026-12-02T14:00:00+08:00"}, headers=H)
    assert r.json() == {"enabled": True, "sent": 1}
    assert client.post("/internal/reminders/run", headers=H).json()["enabled"] is True


def test_calendar_days(db, monkeypatch):
    s = replace(Settings.from_env(), internal_token="tok", database_url="", supabase_db_url="")
    monkeypatch.setattr(main.state, "settings", s, raising=False)
    monkeypatch.setattr(main.state, "appts", appts(db, None))
    client = TestClient(main.app)
    with db.connection() as c:
        c.execute("DELETE FROM app.settings WHERE key IN ('holidays','holiday_names','makeup_days','makeup_names')")
    d = client.get("/internal/calendar/days", headers=H).json()
    assert d["holidays"]["2026-12-25"] == "行憲紀念日" and d["makeup_days"] == {}      # 沒存設定 → 預設清單
    with db.connection() as c:
        c.execute("""INSERT INTO app.settings VALUES ('holidays', '["2026-12-31"]'), ('makeup_days', '["2026-12-19"]')""")
    try:
        assert client.get("/internal/calendar/days", headers=H).json() == {
            "holidays": {"2026-12-31": "國定假日"}, "makeup_days": {"2026-12-19": "補班"}}
    finally:
        with db.connection() as c:
            c.execute("DELETE FROM app.settings WHERE key IN ('holidays','makeup_days')")


def test_work_settings_and_push_texts(db, monkeypatch):
    """⑤：工作規則的設定（沒存用預設）、推播文字只送給在職且綁定 LINE 的人員。"""
    s = replace(Settings.from_env(), internal_token="tok", database_url="", supabase_db_url="")
    monkeypatch.setattr(main.state, "settings", s, raising=False)
    fl = FakeLine()
    monkeypatch.setattr(main.state, "appts", appts(db, fl.client()))
    client = TestClient(main.app)
    with db.connection() as c:
        c.execute("DELETE FROM app.settings WHERE key IN ('work_params','push_enabled','push_time','holidays','makeup_days')")
        c.execute("INSERT INTO app.staff (username, display_name, role, line_case_id) VALUES ('m','甲','manager',1), ('n','乙','manager',NULL)")
    w = client.get("/internal/settings/work", headers=H).json()
    assert (w["work_params"], w["push_enabled"], w["push_time"], w["makeup_days"]) == ({}, True, "08:30", [])
    assert "2026-12-25" in w["holidays"]
    body = {"messages": [{"staff_id": 2, "text": "⏰ 工作預警"}, {"staff_id": 3, "text": "x"}]}
    assert client.post("/internal/line/push_texts", json=body).status_code == 404
    r = client.post("/internal/line/push_texts", json=body, headers=H)
    assert r.json() == {"sent": 1, "failed": [], "unbound": [3]}
    assert fl.calls[-1][1] == "/message/push" and fl.calls[-1][2] == {"to": UID, "messages": [{"type": "text", "text": "⏰ 工作預警"}]}
    # 有字卡內容就送字卡（2026-11-30）；替代文字＝第一行＋摘要；字卡太大改送文字
    item = {"name": "王小明", "what": "本月電訪（AA02）未完成", "tail": "已逾期，期限 11/27", "overdue": True}
    card = {"date": "11/30", "lead": "全機構紅色預警 1 件（逾期 1 件）", "foot": "詳細內容請看後台。",
            "sections": [{"title": "甲", "note": "1 件", "items": [item], "more": ""},
                         {"title": "未指派負責人員", "note": "1 位", "more": "",
                          "items": [{"name": "林阿姨", "what": "", "tail": "11/22 加入", "overdue": False, "info": True}]}]}
    r = client.post("/internal/line/push_texts", json={"messages": [{"staff_id": 2, "text": "⏰ 工作預警（11/30）\n…", "card": card}]}, headers=H)
    assert r.json()["sent"] == 1
    msg = fl.calls[-1][2]["messages"][0]
    assert msg["type"] == "flex" and msg["altText"] == "⏰ 工作預警（11/30）：全機構紅色預警 1 件（逾期 1 件）"
    dump = json.dumps(msg, ensure_ascii=False)
    assert all(s in dump for s in ("王小明", "本月電訪（AA02）未完成", "已逾期，期限 11/27", "#B42318", "甲"))
    # 加入日只是資訊：灰字（2026-11-30 使用者要求，原本和期限一樣是褐色）
    assert '"text": "11/22 加入", "wrap": true, "size": "15px", "color": "#5E6266"' in dump
    big = {**card, "sections": [{"title": f"人{n}", "note": "8 件", "items": [item] * 8, "more": ""} for n in range(30)]}
    client.post("/internal/line/push_texts", json={"messages": [{"staff_id": 2, "text": "長文字", "card": big}]}, headers=H)
    assert fl.calls[-1][2]["messages"] == [{"type": "text", "text": "長文字"}]
    monkeypatch.setattr(main.state, "appts", appts(db, FakeLine(fail={"/message/push": 500}).client()))
    assert client.post("/internal/line/push_texts", json=body, headers=H).json() == {"sent": 0, "failed": [2], "unbound": [3]}
    monkeypatch.setattr(main.state, "appts", appts(db, None))
    assert client.post("/internal/line/push_texts", json=body, headers=H).status_code == 503
