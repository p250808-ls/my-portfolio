"""排程工作的執行狀態（app.job_state，docs/15 C4）：國定假日匯入進度、保存期限清理紀錄。

和 app.settings（設定）分開：設定是管理員改的，這裡是程式自己寫的執行結果。
"""
from psycopg import Connection
from psycopg.types.json import Jsonb

HOLIDAY_IMPORT = "holiday_import"
RETENTION_LAST = "retention_last"
KEYS = (HOLIDAY_IMPORT, RETENTION_LAST)


def get(c: Connection, key: str):
    r = c.execute("SELECT value FROM app.job_state WHERE key = %s", (key,)).fetchone()
    return r["value"] if r else None


def get_all(c: Connection) -> dict:
    """後台系統設定頁用：每個 key 都有（沒跑過＝None）。"""
    got = {r["key"]: r["value"] for r in c.execute("SELECT key, value FROM app.job_state")}
    return {k: got.get(k) for k in KEYS}


def put(c: Connection, key: str, value) -> None:
    c.execute("INSERT INTO app.job_state (key, value) VALUES (%s, %s) "
              "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", (key, Jsonb(value)))
