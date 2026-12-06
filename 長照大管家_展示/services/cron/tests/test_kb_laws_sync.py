"""每週法規同步（cron/kb_laws_sync.py）：只在台灣時間星期六跑、全國與桃園市法規各跑一次、缺設定或失敗回傳 1、不記進度列。"""
import subprocess
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from cron import kb_laws_sync as S

ENV = {"SUPABASE_DB_URL": "postgresql://x", "OPENAI_API_KEY": "k"}
TW = timezone(timedelta(hours=8))


def runner_ok(calls):
    def run(cmd, **kw):
        calls.append((cmd, kw))
        return SimpleNamespace(returncode=0, stdout="範圍內法規：430 部\n  已匯入 100／200 段\r  已匯入 200／200 段\n✔ 完成\n", stderr="")
    return run


def test_only_on_taiwan_saturday():
    calls = []
    assert S.weekly(datetime(2026, 11, 27, 2, 0, tzinfo=TW), ENV, runner_ok(calls)) == 0   # 週五
    assert calls == []
    # 台灣週六 02:00＝UTC 週五 18:00（Railway 的排程時間）：要以台灣時間判斷
    assert S.weekly(datetime(2026, 11, 27, 18, 0, tzinfo=timezone.utc), ENV, runner_ok(calls)) == 0
    assert len(calls) == 2
    (c1, k1), (c2, k2) = calls
    assert c1[1].endswith("kb_laws.py") and c1[2:] == ["--download"] and k1["timeout"] == S.TIMEOUT
    assert c2[1].endswith("kb_tycg_laws.py") and c2[2:] == []


def test_logs_without_progress_lines(caplog):
    caplog.set_level("INFO")
    assert S.sync(ENV, runner_ok([])) == 0
    msgs = [r.getMessage() for r in caplog.records]
    assert msgs == ["法規同步：範圍內法規：430 部", "法規同步：✔ 完成",
                    "桃園市法規同步：範圍內法規：430 部", "桃園市法規同步：✔ 完成"]


def test_missing_config_or_failure(caplog):
    assert S.sync({"SUPABASE_DB_URL": "x"}, runner_ok([])) == 1
    assert "沒有設定 OPENAI_API_KEY" in caplog.text
    fail = lambda cmd, **kw: SimpleNamespace(returncode=1, stdout="", stderr="✘ 下載失敗")  # noqa: E731
    assert S.sync(ENV, fail) == 1
    assert "法規同步失敗（代碼 1）：✘ 下載失敗" in caplog.text

    def slow(cmd, **kw):
        raise subprocess.TimeoutExpired(cmd, kw["timeout"])
    assert S.sync(ENV, slow) == 1


def test_one_failure_does_not_skip_the_other(caplog):
    caplog.set_level("INFO")
    calls = []

    def first_fails(cmd, **kw):
        calls.append(cmd)
        ok = not cmd[1].endswith("kb_laws.py")
        return SimpleNamespace(returncode=0 if ok else 1, stdout="✔ 完成\n" if ok else "", stderr="" if ok else "✘ 下載失敗")
    assert S.sync(ENV, first_fails) == 1
    assert len(calls) == 2 and "桃園市法規同步：✔ 完成" in caplog.text
