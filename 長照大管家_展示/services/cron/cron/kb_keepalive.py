"""每日知識庫喚醒：真的讀一筆 Supabase 知識庫資料（kb.chunks），防止免費專案閒置 7 天被暫停。

Railway Cron 每天執行一次（railway.json 的 cronSchedule），跑完就結束：
- 成功：log 一行（段落 id、出處、總段數），結束代碼 0
- 失敗：重試 3 次（間隔 10、30 秒，暫停中的專案喚醒需要時間），仍失敗就 log 錯誤並以代碼 1 結束，
  Railway 會把這次執行標示為失敗

    uv run python -m cron.kb_keepalive
"""
import logging
import os
import sys
import time

import psycopg
from psycopg.rows import dict_row

log = logging.getLogger("kb_keepalive")
RETRY_WAITS = (10, 30)
QUERY = ("SELECT c.id, c.source, length(c.body) AS chars, (SELECT count(*) FROM kb.chunks) AS chunks "
         "FROM kb.chunks c ORDER BY c.id LIMIT 1")


def probe(url: str) -> dict:
    with psycopg.connect(url, connect_timeout=15, prepare_threshold=None, row_factory=dict_row) as conn:
        row = conn.execute(QUERY).fetchone()
    if not row:
        raise RuntimeError("kb.chunks 沒有任何資料")
    return row


def run(url: str, sleep=time.sleep) -> int:
    if not url:
        log.error("沒有設定 SUPABASE_DB_URL，無法喚醒知識庫")
        return 1
    attempts = len(RETRY_WAITS) + 1
    for i in range(attempts):
        try:
            r = probe(url)
            log.info("知識庫喚醒成功：讀到段落 id=%s（%s，%s 字），共 %s 段", r["id"], r["source"][:40], r["chars"], r["chunks"])
            return 0
        except Exception as e:      # 任何錯誤都要寫 log
            log.error("知識庫查詢失敗（第 %d/%d 次）：%s: %s", i + 1, attempts, type(e).__name__, str(e)[:300])
            if i < len(RETRY_WAITS):
                sleep(RETRY_WAITS[i])
    log.error("知識庫喚醒失敗：已重試 %d 次", attempts)
    return 1


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, stream=sys.stdout, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    return run(os.environ.get("SUPABASE_DB_URL", ""))


if __name__ == "__main__":
    sys.exit(main())
