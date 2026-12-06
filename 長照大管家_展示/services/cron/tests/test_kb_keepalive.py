import logging
import os

import pytest

from cron import kb_keepalive


def test_no_url_logs_error(caplog):
    with caplog.at_level(logging.ERROR):
        assert kb_keepalive.run("") == 1
    assert "沒有設定 SUPABASE_DB_URL" in caplog.text


def test_failure_retries_and_logs(caplog):
    waits = []
    with caplog.at_level(logging.INFO):
        code = kb_keepalive.run("postgresql://nobody:x@127.0.0.1:1/none", sleep=waits.append)
    assert code == 1
    assert waits == [10, 30]
    assert caplog.text.count("知識庫查詢失敗") == 3
    assert "已重試 3 次" in caplog.text


@pytest.mark.skipif(not os.environ.get("TEST_KB_URL"), reason="沒有設定 TEST_KB_URL（已匯入資料的測試知識庫）")
def test_reads_real_row(caplog):
    with caplog.at_level(logging.INFO):
        assert kb_keepalive.run(os.environ["TEST_KB_URL"]) == 0
    assert "知識庫喚醒成功" in caplog.text
