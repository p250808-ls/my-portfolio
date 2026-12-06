"""資料庫連線（psycopg 3 連線池）。只用標準 PostgreSQL，不綁平台 SDK。

- app：Railway Postgres（業務資料、care 參考資料），DATABASE_URL
- kb： Supabase（知識庫，只讀），SUPABASE_DB_URL

prepare_threshold=None：經 Supabase pooler 等連線池時不使用伺服器端 prepared statement，避免相容問題。
"""
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool


def _configure(conn) -> None:
    conn.execute("SET TIME ZONE 'Asia/Taipei'")
    conn.commit()


def make_pool(url: str, name: str, min_size: int = 1, max_size: int = 4) -> ConnectionPool:
    if not url:
        raise RuntimeError(f"沒有設定 {name} 的連線字串")
    return ConnectionPool(
        url, name=name, min_size=min_size, max_size=max_size, open=False, configure=_configure,
        kwargs={"row_factory": dict_row, "prepare_threshold": None, "connect_timeout": 10},
    )
