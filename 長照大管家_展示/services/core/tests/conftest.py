import os
import sys
from pathlib import Path

import pytest

sys.dont_write_bytecode = True            # 載入舊專案模組時不要在舊專案產生 __pycache__

from core.config import load_dotenv  # noqa: E402
from core.db import make_pool  # noqa: E402

load_dotenv()
OLD_PROJECT = Path(os.environ.get("OLD_PROJECT", r"<舊專案路徑>"))
TEST_DB = os.environ.get("TEST_DATABASE_URL", "")


@pytest.fixture(scope="session")
def app_pool():
    if not TEST_DB:
        pytest.skip("沒有設定 TEST_DATABASE_URL（本機測試用的 Postgres，已套用 db/migrations）")
    pool = make_pool(TEST_DB, "test-app")
    pool.open(wait=True)
    yield pool
    pool.close()


@pytest.fixture(scope="session")
def old_care():
    """舊專案的 care_calc.CareDB（只讀開啟 care.sqlite）。"""
    if not (OLD_PROJECT / "care_calc.py").is_file():
        pytest.skip("找不到舊專案，略過新舊比對")
    sys.path.insert(0, str(OLD_PROJECT))
    try:
        import care_calc
    finally:
        sys.path.pop(0)
    return care_calc.CareDB(OLD_PROJECT / "output" / "care.sqlite")


TEST_KB = os.environ.get("TEST_KB_URL", "")


@pytest.fixture(scope="session")
def kb_pool():
    if not TEST_KB:
        pytest.skip("沒有設定 TEST_KB_URL（本機測試知識庫，已用 tools/kb_import.py 匯入）")
    pool = make_pool(TEST_KB, "test-kb")
    pool.open(wait=True)
    yield pool
    pool.close()


@pytest.fixture(scope="session")
def old_line_bot(tmp_path_factory):
    """舊專案的 line_bot 模組。DATA_DIR 指到暫存目錄，避免寫入舊專案。"""
    if not (OLD_PROJECT / "line_bot.py").is_file():
        pytest.skip("找不到舊專案，略過新舊比對")
    os.environ["DATA_DIR"] = str(tmp_path_factory.mktemp("old_data"))
    os.environ.setdefault("LINE_DRY_RUN", "1")
    sys.path.insert(0, str(OLD_PROJECT))
    try:
        import line_bot
    finally:
        sys.path.pop(0)
    return line_bot
