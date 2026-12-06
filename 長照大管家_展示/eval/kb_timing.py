"""法規查詢各階段耗時量測（2026-11-29，docs/16「測試紀錄」）：本機用目前的 core 程式跑完整的法規查詢
（改寫 → 問題轉向量 → 回答模型與工具），印出 core/timing.py 的各階段時間；另外量資料庫往返與資料庫端的執行時間
（EXPLAIN ANALYZE，不含網路）。不寫入任何資料（不用 LawStore），會呼叫回答模型（OpenAI 費用很少）。

    railway run -e production -s core -- uv run --directory services/core python ../../eval/kb_timing.py

- 本機連不到正式的業務資料庫（Railway 內網），所以費用、額度類工具（get_quota 等）會失敗並寫 log，只影響用到它們的題目。
- 時間含本機到 Supabase、OpenAI 的網路；Supabase 免費方案連續跑太多次會被 CPU 限速，數字會變大。
  正式環境的實際時間看 core log 的「法規查詢耗時」那一行。
"""
import os
import statistics
import sys
import time

QUESTIONS = ["居家喘息服務一年可以用幾天？", "誰可以申請長照服務？", "全民健保的部分負擔怎麼規定？",
             "桃園市中低收入老人生活津貼怎麼申請？", "長照交通接送的補助額度是多少？", "失智症的長輩可以申請哪些服務？"]


def main():
    from core import timing
    from core.config import Settings
    from core.db import make_pool
    from core.deps import _openai_embedder
    from core.kb.pg import DOC_ORIGINS, KEYWORD_SQL, LAW_ORIGINS, VECTOR_SQL, SupabasePgKB, query_bigrams, \
        vector_literal, vector_order
    from core.law.engine import LawEngine

    s = Settings.from_env()
    pool = make_pool(os.environ["SUPABASE_DB_URL"], "kb-timing")
    pool.open(wait=True)
    emb = _openai_embedder(s.embed_model)
    kb = SupabasePgKB(pool, emb, s.embed_model, s.kb_hybrid)
    eng = LawEngine(s, kb, None, None)

    with pool.connection() as c:
        rtt = []
        for _ in range(5):
            t0 = time.perf_counter()
            c.execute("SELECT 1").fetchone()
            rtt.append((time.perf_counter() - t0) * 1000)
    print(f"資料庫往返（SELECT 1）中位數 {statistics.median(rtt):.0f}ms")
    v = vector_literal(emb(QUESTIONS[0]))
    for label, org in (("長照文件組", list(DOC_ORIGINS)), ("法規組", list(LAW_ORIGINS))):
        with pool.connection() as c:
            half = kb._index_settings(c)
            pv = c.execute("EXPLAIN (ANALYZE, FORMAT JSON) " + VECTOR_SQL.format(col="embedding", order=vector_order("embedding", half)),
                           {"v": v, "k": 100, "aud": None, "org": org}).fetchone()
            pk = c.execute("EXPLAIN (ANALYZE, FORMAT JSON) " + KEYWORD_SQL,
                           {"g": query_bigrams(QUESTIONS[0]), "k": 100, "aud": None, "org": org}).fetchone()
        tv, tk = (list(p.values())[0][0]["Execution Time"] for p in (pv, pk))
        print(f"資料庫執行時間（{label}，第 1 題）：向量 {tv:.0f}ms、關鍵字 {tk:.0f}ms")
    for q in QUESTIONS:
        with timing.track() as t:
            std = eng.rewrite(q)
            eng.embed(std)
            with timing.stage("回答（含工具）"):
                r = eng.answer_law(std)
        print(f"\n[{q}] 工具 {len(r['tools'])} 次：{t.summary()}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
