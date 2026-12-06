"""保存期限（移植自舊專案 crm_store.purge_old，規則不變）。每天由 Railway Cron 呼叫一次 /internal/retention/run。

- 圖片／檔案：超過 keep_files_days 就刪掉 Storage 裡的檔案，訊息留著並標示 file_expired（「已過保存期限」）。
- 文字：超過 keep_text_days 就刪掉整則訊息（連同附件）；記事本、個案計畫、行程、稽核紀錄不受影響。
  結案個案的訊息不刪（新系統新增，2026-11-28 使用者要求：結案紀錄永久保留；圖片／檔案仍照 keep_files_days）。
- 執行結果寫進 app.job_state 的 retention_last；有刪東西時記一筆稽核（action=retention）。

和舊版的差異：舊版刪檔失敗會略過、照樣標示過期；這裡 Storage 刪除失敗的那幾筆先不標示，隔天再試（避免檔案留著卻查不到）。
"""
from __future__ import annotations

import json
import logging
from datetime import datetime, timedelta

from psycopg_pool import ConnectionPool

from . import jobstate
from .files import FileStore
from .linebot.store import Store, now

log = logging.getLogger("core.retention")


def _remove(files: FileStore | None, name: str) -> bool:
    if files is None:
        return False
    try:
        files.delete(name)
        return True
    except Exception as e:
        log.warning("刪除過期檔案失敗（明天再試）：%s", type(e).__name__)
        return False


# 結案個案的訊息不刪（文字保存期限）
NOT_CLOSED = "case_id NOT IN (SELECT id FROM app.cases WHERE closed_at IS NOT NULL)"


def purge_old(pool: ConnectionPool, files: FileStore | None, t: datetime | None = None) -> dict:
    t = t or now()
    s = Store(pool).settings()
    file_cut = t - timedelta(days=int(s["keep_files_days"]))
    text_cut = t - timedelta(days=int(s["keep_text_days"]))
    with pool.connection() as c:
        olds = c.execute("SELECT id, file_object FROM app.messages WHERE file_object IS NOT NULL AND created_at<%s",
                         (file_cut,)).fetchall()
    done = [r["id"] for r in olds if _remove(files, r["file_object"])]
    with pool.connection() as c:
        if done:
            c.execute("UPDATE app.messages SET file_object=NULL, file_expired=true WHERE id = ANY(%s)", (done,))
        # 文字保存期限比檔案短時（後台可設定），附件也要一起刪
        keep = [r["id"] for r in c.execute("SELECT id, file_object FROM app.messages "
                                        f"WHERE file_object IS NOT NULL AND created_at<%s AND {NOT_CLOSED}",
                                        (text_cut,)).fetchall()
                if not _remove(files, r["file_object"])]
        texts = c.execute(f"DELETE FROM app.messages WHERE created_at<%s AND NOT (id = ANY(%s)) AND {NOT_CLOSED}",
                          (text_cut, keep)).rowcount
        result = {"at": t.strftime("%Y-%m-%d %H:%M"), "files": len(done), "messages": texts,
                  "keep_files_days": s["keep_files_days"], "keep_text_days": s["keep_text_days"]}
        if len(done) < len(olds):
            result["files_failed"] = len(olds) - len(done)
        jobstate.put(c, jobstate.RETENTION_LAST, result)
        if done or texts:
            c.execute("INSERT INTO app.audit (staff_id, action, detail) VALUES (NULL, 'retention', %s)",
                      (f"刪除圖片／檔案 {len(done)} 個、訊息 {texts} 則"
                       f"（保存 {s['keep_files_days']}／{s['keep_text_days']} 天）",))
    log.info("保存期限清理：%s", json.dumps(result, ensure_ascii=False))
    return result
