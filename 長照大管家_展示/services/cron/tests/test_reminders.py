import json
import urllib.error

from cron import reminders
from test_daily import Resp


GW = "http://gateway.railway.internal:8080"


def ok_push(url):
    return {"due": False, "sent": 0}


def fake(replies, seen=None):
    def opener(req, timeout):
        if seen is not None:
            seen.append((req.full_url, req.get_header("X-internal-token"), req.get_method()))
        r = replies(req.full_url)
        if isinstance(r, Exception):
            raise r
        return Resp(json.dumps(r).encode())
    return opener


def test_calls_core_then_gateway(caplog):
    caplog.set_level("INFO")
    seen = []
    replies = lambda u: ({"enabled": True, "sent": 2} if "reminders" in u
                         else {"due": True, "new_cases": 1, "closed": 0, "discharge_new": 1} if "demo-daily" in u
                         else {"due": True, "sent": 3, "failed": [], "unbound": [5]})
    assert reminders.run("http://core.railway.internal:8000/", "tok", GW + "/", opener=fake(replies, seen)) == 0
    assert seen == [("http://core.railway.internal:8000/internal/reminders/run", "tok", "POST"),
                    (GW + "/internal/daily-push/run", "tok", "POST"),
                    (GW + "/internal/demo-daily/run", "tok", "POST")]
    assert "訪談提醒：送出 2 則" in caplog.text
    assert "工作預警推播：送出 3 則，失敗 0，未綁定 LINE 1" in caplog.text
    assert "虛擬資料每日模擬：新個案 1、結案 0、出院準備 1" in caplog.text


def test_demo_daily_quiet_and_failure(caplog):
    caplog.set_level("INFO")
    quiet = lambda u: {"enabled": True, "sent": 0} if "reminders" in u else {"due": False} if "demo-daily" in u else ok_push(u)
    assert reminders.run("http://core", "tok", GW, opener=fake(quiet)) == 0
    assert "虛擬資料" not in caplog.text
    skipped = lambda u: {"enabled": True, "sent": 0} if "reminders" in u else {"due": True, "skipped": "沒有虛擬資料"} if "demo-daily" in u else ok_push(u)
    assert reminders.run("http://core", "tok", GW, opener=fake(skipped)) == 0
    assert "虛擬資料" not in caplog.text
    failed = lambda u: {"enabled": True, "sent": 0} if "reminders" in u else {"due": True, "error": "模擬失敗"} if "demo-daily" in u else ok_push(u)
    assert reminders.run("http://core", "tok", GW, opener=fake(failed)) == 1
    assert "虛擬資料每日模擬失敗：模擬失敗" in caplog.text


def test_push_not_due_is_quiet(caplog):
    caplog.set_level("INFO")
    replies = lambda u: {"enabled": True, "sent": 0} if "reminders" in u else {"due": True, "already": True, "sent": 0}
    assert reminders.run("http://core", "tok", GW, opener=fake(replies)) == 0
    assert "工作預警" not in caplog.text


def test_push_failure_still_sends_reminders(caplog):
    waits = []
    replies = lambda u: {"enabled": True, "sent": 1} if "reminders" in u else urllib.error.URLError("refused")
    assert reminders.run("http://core", "tok", GW, sleep=waits.append, opener=fake(replies)) == 1
    # 推播與每日模擬都連不上 gateway，各自重試 3 次
    assert waits == [5, 15, 30, 5, 15, 30] and "呼叫工作預警推播失敗（第 4/4 次）" in caplog.text


def test_missing_gateway_url(caplog):
    assert reminders.run("http://core", "tok", "", opener=fake(lambda u: {"enabled": False})) == 1
    assert "GATEWAY_URL" in caplog.text


def test_disabled_is_ok(caplog):
    caplog.set_level("INFO")
    assert reminders.run("http://core", "tok", GW, opener=fake(lambda u: {"enabled": False, "sent": 0} if "reminders" in u else ok_push(u))) == 0
    assert "未開啟" in caplog.text


def test_no_line_is_failure():
    assert reminders.run("http://core", "tok", GW, opener=fake(lambda u: {"enabled": True, "error": "x"} if "reminders" in u else ok_push(u))) == 1


def test_retries_then_fails(caplog):
    waits = []

    def opener(req, timeout):
        raise urllib.error.URLError("connection refused")

    assert reminders.run("http://core", "tok", GW, sleep=waits.append, opener=opener) == 1
    assert waits == [5, 15, 30] * 3 and "呼叫訪談提醒失敗（第 4/4 次）" in caplog.text


def test_missing_config():
    assert reminders.run("", "tok") == 1
