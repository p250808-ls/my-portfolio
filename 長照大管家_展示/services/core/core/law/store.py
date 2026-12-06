"""法規查詢紀錄（app.law_queries）。移植自舊專案 crm_store.py 的 law_* 函式，規則不變，改用 Postgres。"""
import json
import re
from datetime import timedelta

from psycopg_pool import ConnectionPool

LAW_MAX_LEN = 500                 # 問題最多 500 字
LAW_DAILY = 100                   # 每人每天最多查 100 次（避免誤觸或濫用造成費用暴增）
LAW_TURNS = 5                     # 追問時帶入同一串最近幾輪問答
LAW_TURN_CHARS = 2000             # 帶入的每則答案最多幾字
LAW_CACHE_DAYS = 90               # 超過 90 天的舊答案不推薦
PUBLIC_COLS = ("id, staff_id, thread_id, question, std_question, answer, sources, via, reused_from, flagged, "
               "to_char(created_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD\"T\"HH24:MI:SS') AS created_at")


def clean_law_question(q) -> str:
    q = re.sub(r"[ \t]+", " ", str(q or "")).strip()
    if not q:
        raise ValueError("請輸入要查詢的問題")
    if len(q) > LAW_MAX_LEN:
        raise ValueError(f"問題最多 {LAW_MAX_LEN} 字")
    return q


class LawStore:
    def __init__(self, pool: ConnectionPool):
        self.pool = pool

    def quota_left(self, staff_id: int) -> int:
        """今天（台灣時間）自己查的次數；沿用別人答案的不算。"""
        with self.pool.connection() as conn:
            n = conn.execute("SELECT count(*) AS n FROM app.law_queries WHERE staff_id=%s AND created_at >= current_date "
                             "AND reused_from IS NULL", (staff_id,)).fetchone()["n"]
        return max(0, LAW_DAILY - n)

    def add(self, staff_id: int, question: str, answer: str, sources: list, via: str = "crm", thread_id=None,
            std=None, embedding=None, kb_ver=None, keys=None, reused_from=None) -> dict:
        """thread_id：追問時是那一串第一題的 id；新問題留空（存檔後設成自己的 id）。"""
        with self.pool.connection() as conn:
            row = conn.execute(
                "INSERT INTO app.law_queries (staff_id, question, answer, sources, via, thread_id, std_question, "
                "embedding, kb_ver, keys, reused_from) VALUES (%s,%s,%s,%s,%s,%s,%s,%s::real[],%s,%s,%s) RETURNING id",
                (staff_id, question, answer, json.dumps(sources[:12], ensure_ascii=False),
                 "line" if via == "line" else "crm", thread_id, std, embedding, kb_ver, keys, reused_from)).fetchone()
            qid = row["id"]
            if not thread_id:
                conn.execute("UPDATE app.law_queries SET thread_id=%s WHERE id=%s", (qid, qid))
            return conn.execute(f"SELECT {PUBLIC_COLS} FROM app.law_queries WHERE id=%s", (qid,)).fetchone()

    def history(self, staff_id: int, thread_id: int):
        """追問用：同一串最近 LAW_TURNS 輪 [{"q","a"}]，舊的在前；不是本人的或不存在回傳 None。"""
        with self.pool.connection() as conn:
            rows = conn.execute("SELECT question, answer FROM app.law_queries WHERE thread_id=%s AND staff_id=%s "
                                "ORDER BY id DESC LIMIT %s", (int(thread_id), staff_id, LAW_TURNS)).fetchall()
        if not rows:
            return None
        return [{"q": r["question"], "a": r["answer"][:LAW_TURN_CHARS]} for r in reversed(rows)]

    def list(self, staff_id: int, limit: int = 100) -> list:
        with self.pool.connection() as conn:
            return conn.execute(f"SELECT {PUBLIC_COLS} FROM app.law_queries WHERE staff_id=%s ORDER BY id DESC LIMIT %s",
                                (staff_id, limit)).fetchall()

    def delete_thread(self, staff_id: int, qid: int) -> int:
        """刪除這筆所在的整串問答（只刪中間一題，後面的追問會接不起來）；回傳刪除筆數。"""
        with self.pool.connection() as conn:
            row = conn.execute("SELECT thread_id FROM app.law_queries WHERE id=%s AND staff_id=%s",
                               (int(qid), staff_id)).fetchone()
            if not row:
                raise LookupError("找不到這筆查詢紀錄")
            return conn.execute("DELETE FROM app.law_queries WHERE thread_id=%s AND staff_id=%s",
                                (row["thread_id"], staff_id)).rowcount

    def candidates(self, keys: str, kb_ver: str, limit: int = 300) -> list:
        """相似問題候選（全機構）：關鍵詞完全相同、同一個知識庫版本、90 天內、自己查的（不是沿用的）、有語意向量。"""
        with self.pool.connection() as conn:
            return conn.execute(
                "SELECT id, std_question, answer, sources, embedding, "
                "to_char(created_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD\"T\"HH24:MI:SS') AS created_at "
                "FROM app.law_queries WHERE keys=%s AND kb_ver=%s AND created_at >= now() - %s "
                "AND reused_from IS NULL AND embedding IS NOT NULL AND answer<>'' AND NOT flagged "
                "ORDER BY id DESC LIMIT %s", (keys, kb_ver, timedelta(days=LAW_CACHE_DAYS), limit)).fetchall()

    def flag(self, qid: int) -> int:
        """標記答案有誤：這一筆（若是沿用的，連同它的來源）以後不再推薦。回傳實際標記的來源 id。"""
        with self.pool.connection() as conn:
            r = conn.execute("SELECT id, reused_from FROM app.law_queries WHERE id=%s", (int(qid),)).fetchone()
            if not r:
                raise LookupError("找不到這筆查詢紀錄")
            src = r["reused_from"] or r["id"]
            conn.execute("UPDATE app.law_queries SET flagged=true WHERE id IN (%s, %s)", (r["id"], src))
            return src

    def source(self, qid: int):
        """沿用答案的來源（可以是別人的；只取標準問題與答案，不含原始問題）。"""
        with self.pool.connection() as conn:
            return conn.execute(
                "SELECT id, std_question, answer, sources, kb_ver, keys, "
                "to_char(created_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD\"T\"HH24:MI:SS') AS created_at "
                "FROM app.law_queries WHERE id=%s AND reused_from IS NULL AND NOT flagged", (int(qid),)).fetchone()
