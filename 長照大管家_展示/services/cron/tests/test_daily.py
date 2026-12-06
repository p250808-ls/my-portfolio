import io
import json
import urllib.error

from cron import daily


class Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_retention_calls_core_with_token():
    seen = {}

    def opener(req, timeout):
        seen.update(url=req.full_url, token=req.get_header("X-internal-token"), method=req.get_method())
        return Resp(json.dumps({"files": 2, "messages": 0}).encode())

    assert daily.retention("http://core.railway.internal:8000/", "tok", opener=opener) == 0
    assert seen == {"url": "http://core.railway.internal:8000/internal/retention/run", "token": "tok", "method": "POST"}


def test_retention_retries_while_core_wakes_up():
    calls, waits = [], []

    def opener(req, timeout):
        calls.append(1)
        if len(calls) < 3:
            raise urllib.error.URLError("connection refused")
        return Resp(b"{}")

    assert daily.retention("http://core", "tok", sleep=waits.append, opener=opener) == 0
    assert waits == [10, 30]


def test_retention_fails_after_retries(caplog):
    def opener(req, timeout):
        raise urllib.error.HTTPError(req.full_url, 503, "down", {}, None)

    assert daily.retention("http://core", "tok", sleep=lambda s: None, opener=opener) == 1
    assert "保存期限清理失敗（第 4/4 次）" in caplog.text


def test_retention_skipped_without_config():
    assert daily.retention("", "") == 0


def test_holiday_import_calls_core_and_logs(caplog):
    seen = []

    def opener(req, timeout):
        seen.append(req.full_url)
        body = {"due": True, "ok": False, "year": 2027, "fails": 2, "error": "連不上"} if len(seen) == 1 else {"due": False}
        return Resp(json.dumps(body).encode())

    caplog.set_level("INFO")
    assert daily.holiday_import("http://core/", "tok", opener=opener) == 0      # 匯入失敗由 core 記錄、隔天再試，不算 cron 失敗
    assert seen == ["http://core/internal/holidays/auto"]
    assert "國定假日匯入 2027 年失敗（第 2 次）：連不上" in caplog.text
    assert daily.holiday_import("http://core", "tok", opener=opener) == 0
    assert daily.holiday_import("", "") == 0


def test_holiday_import_core_down():
    def opener(req, timeout):
        raise urllib.error.URLError("refused")

    assert daily.holiday_import("http://core", "tok", sleep=lambda s: None, opener=opener) == 1
