"""向量查詢設定比較（2026-11-29，docs/16「測試紀錄」）：不同 hnsw.ef_search／iterative_scan 的速度、篩選後筆數，
以及和逐段精確比對（不用索引）前 100 名的重疊率（召回率）。只讀知識庫、不呼叫回答模型；embedding 用 OPENAI_API_KEY。

    # 指到要檢查的知識庫（例如正式知識庫）。時間含網路往返；Supabase 免費方案連續跑太多次會被限速，數字會變大。
    railway run -e production -s core -- uv run --directory services/core python ../../eval/kb_vector_bench.py
需要資料庫有 halfvec 索引（db/kb/20261129000300）與 pgvector 0.8 以上（iterative_scan）。結果只印在畫面上。
"""
import os
import statistics
import sys
import time

QUESTIONS = ["居家喘息服務一年可以用幾天？", "誰可以申請長照服務？", "全民健保的部分負擔怎麼規定？", "桃園市中低收入老人生活津貼怎麼申請？",
             "長照交通接送的補助額度是多少？", "失智症的長輩可以申請哪些服務？", "護理之家的設置標準有哪些規定？", "哪些人員知道老人受虐要通報？"]
HALF = "(c.embedding::halfvec(1536)) <=> (%(v)s::halfvec(1536))"
FILTER = "c.origin = ANY(%(org)s::text[])"
CONFIGS = {   # 名稱：(SET LOCAL 設定, 是否在外層依距離重排)
    "ef200＋strict_order": ("hnsw.ef_search = 200; hnsw.iterative_scan = strict_order", False),
    "ef200＋relaxed_order＋重排（採用）": ("hnsw.ef_search = 200; hnsw.iterative_scan = relaxed_order", True),
    "ef400 不 iterative": ("hnsw.ef_search = 400; hnsw.iterative_scan = off", False),
    "ef1000 不 iterative": ("hnsw.ef_search = 1000; hnsw.iterative_scan = off", False),
}


def main():
    from core.config import Settings
    from core.db import make_pool
    from core.deps import _openai_embedder
    from core.kb.pg import DOC_ORIGINS, LAW_ORIGINS, vector_literal

    s = Settings.from_env()
    pool = make_pool(os.environ["SUPABASE_DB_URL"], "kb-bench")
    pool.open(wait=True)
    emb = _openai_embedder(s.embed_model)
    vecs = {q: vector_literal(emb(q)) for q in QUESTIONS}
    groups = (DOC_ORIGINS, LAW_ORIGINS)
    exact = {}
    with pool.connection() as c:
        c.execute("SET LOCAL enable_indexscan = off")          # 逐段精確比對當基準
        for q in QUESTIONS:
            for org in groups:
                exact[(q, org)] = {r["id"] for r in c.execute(
                    f"SELECT c.id FROM kb.chunks c WHERE {FILTER} ORDER BY c.embedding <=> %(v)s::vector LIMIT 100",
                    {"v": vecs[q], "org": list(org)})}
    print(f"{len(QUESTIONS)} 題 × {len(groups)} 組（長照文件組、法規組），每次取 100 筆；時間含網路往返")
    for name, (setup, resort) in CONFIGS.items():
        sql = f"SELECT c.id FROM kb.chunks c WHERE {FILTER} ORDER BY {HALF} LIMIT 100"
        if resort:
            sql = (f"WITH r AS MATERIALIZED (SELECT c.id, {HALF} AS d FROM kb.chunks c WHERE {FILTER} ORDER BY d LIMIT 100) "
                   "SELECT id FROM r ORDER BY d")
        ms, rows, rec = [], [], []
        for q in QUESTIONS:
            for org in groups:
                with pool.connection() as c:
                    for st in setup.split(";"):
                        c.execute("SET LOCAL " + st.strip())
                    t0 = time.perf_counter()
                    ids = {r["id"] for r in c.execute(sql, {"v": vecs[q], "org": list(org)})}
                    ms.append((time.perf_counter() - t0) * 1000)
                rows.append(len(ids))
                rec.append(len(ids & exact[(q, org)]) / 100)
        print(f"{name:28s} 中位數 {statistics.median(ms):6.0f}ms 最慢 {max(ms):6.0f}ms｜篩選後筆數最少 {min(rows):3d}｜"
              f"召回率 平均 {statistics.mean(rec):.1%} 最低 {min(rec):.0%}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
