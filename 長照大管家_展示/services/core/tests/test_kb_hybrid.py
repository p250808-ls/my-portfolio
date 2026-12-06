"""語意＋關鍵字混合檢索：切詞、同義詞、RRF 合併、去掉重複段落，以及對本機測試知識庫實際跑一次 SQL。"""
import hashlib
import math

from core.kb.pg import (DOC_ORIGINS, KEYWORD_SQL, LAW_ORIGINS, VECTOR_SQL, SupabasePgKB, _grams, boost_topics,
                        near_dup, query_bigrams, rrf, vector_order)
from core.kb.topics import topic_categories
from core.timing import track


def hash_vec(text: str) -> list[float]:
    h = hashlib.sha256(text.encode()).digest()
    v = [((h[i % 32] + i) % 97) / 48.0 - 1.0 for i in range(1536)]
    n = math.sqrt(sum(x * x for x in v))
    return [x / n for x in v]


def test_query_bigrams():
    assert query_bigrams("台北 BA07 居家喘息") == sorted({"臺北", "BA07", "居家", "家喘", "喘息"})
    assert "長照" not in query_bigrams("長照服務")          # 到處都有的詞去掉
    assert query_bigrams("？！") == []


def test_query_aliases():
    g = query_bigrams("健保的部分負擔")
    assert {"健保", "部分", "全民", "康保", "自行", "負擔"} <= set(g)   # 口語詞加上法規用語
    assert "自行" not in query_bigrams("居家喘息")


def test_near_dup():
    a = "（五）申請長照服務管道：目前本市申請長照服務的管道共有三種，分別為照管中心、A單位及出院準備。"
    assert near_dup(_grams(a), _grams(a.replace("三種", "三 種")))     # 只差空白
    assert near_dup(_grams(a), _grams(a + "。"))                       # 幾乎相同
    assert not near_dup(_grams(a), _grams("第二條 因身心失能，且符合下列資格之一者，得申請長照服務。"))


def test_rrf_merges_and_breaks_ties_by_id():
    # 3：1/62＋1/60 ＝ 0.03280 ＞ 2：1/61＋1/61 ＝ 0.03279
    assert rrf([1, 2, 3], [3, 2, 9]) == [3, 2, 1, 9]
    assert rrf([1, 2], [2, 1]) == [1, 2]                   # 完全同分時 id 小的在前
    assert rrf([], []) == []
    assert rrf([5], []) == [5]


def test_hybrid_search_runs_on_local_kb(kb_pool):
    kb = SupabasePgKB(kb_pool, embed=lambda q: [0.01] * 1536)
    ps = kb.search("出院準備銜接長照服務的醫院名單", top_n=8, threshold=-1)
    assert len(ps) == 8
    assert any("出院準備" in p.source for p in ps)          # 關鍵字那一路找得到（假向量時語意沒有意義）
    gs = [_grams(p.text) for p in ps]
    assert not any(near_dup(gs[i], gs[j]) for i in range(8) for j in range(i))   # 沒有內容幾乎相同的段落
    plain = SupabasePgKB(kb_pool, embed=lambda q: [0.01] * 1536, hybrid=False)
    assert len(plain.search("出院準備", top_n=8, threshold=-1)) == 8


def test_chunks_carry_document_origin_and_audience(kb_pool):
    """kb.chunks 的 origin、audience 由觸發器從 kb.documents 帶入、同步（db/kb/20261129000200）。"""
    with kb_pool.connection() as conn:
        bad = conn.execute("SELECT count(*) AS n FROM kb.chunks c JOIN kb.documents d ON d.id = c.document_id "
                           "WHERE c.origin <> d.origin OR c.audience <> d.audience").fetchone()["n"]
        assert bad == 0
        with conn.transaction(force_rollback=True):
            d = conn.execute("INSERT INTO kb.documents (folder, title, source_file, source_sha1, origin, audience) "
                             "VALUES ('test:trg', 't', 't', 't', 'tycg_law', 'staff') RETURNING id").fetchone()["id"]
            emb = "[" + ",".join(["0.01"] * 1536) + "]"
            conn.execute("INSERT INTO kb.chunks (document_id, chunk_no, line_no, doc, page, path, source, text, body, "
                         "content_sha1, embedding, embed_model) "
                         "VALUES (%s, 1, 1, 't', 1, '', 't 第 1 條', 'x', 'x', 'trg-test', %s::vector, 'x')", (d, emb))
            assert conn.execute("SELECT origin, audience FROM kb.chunks WHERE document_id = %s", (d,)).fetchone() == \
                {"origin": "tycg_law", "audience": "staff"}
            conn.execute("UPDATE kb.documents SET origin = 'moj' WHERE id = %s", (d,))
            assert conn.execute("SELECT origin FROM kb.chunks WHERE document_id = %s", (d,)).fetchone()["origin"] == "moj"


def test_vector_query_uses_hnsw_index(kb_pool):
    kb = SupabasePgKB(kb_pool, embed=hash_vec)
    with kb_pool.connection() as conn:
        kb._index_settings(conn)
        v = "[" + ",".join(f"{x:.6f}" for x in hash_vec("居家喘息")) + "]"
        half = kb._index_settings(conn)
        plan = "\n".join(r["QUERY PLAN"] for r in conn.execute(
            "EXPLAIN " + VECTOR_SQL.format(col="embedding", order=vector_order("embedding", half)),
            {"v": v, "k": 100, "aud": None, "org": list(DOC_ORIGINS)}))
    assert ("ix_kb_chunks_embedding_half" if half else "ix_kb_chunks_embedding_hnsw") in plan


def test_search_many_same_as_search_and_embeds_once(kb_pool):
    calls = []

    def embed(q):
        calls.append(q)
        return hash_vec(q)
    kb = SupabasePgKB(kb_pool, embed=embed)
    groups = [(8, DOC_ORIGINS), (4, LAW_ORIGINS), (3, None)]
    with track() as t:
        many = kb.search_many("居家喘息服務一年幾天", -1, groups)
    assert len(calls) == 1 and t.stages["知識庫.向量查詢"][0] == 3      # 只轉一次向量；三組都記到同一個計時器
    single = [kb.search("居家喘息服務一年幾天", n, -1, origins=org) for n, org in groups]
    assert [[p.source for p in g] for g in many] == [[p.source for p in g] for g in single]
    assert len(many[0]) == 8


# 2026-11-29 以前的關鍵字查詢（每次重算正規化文字、每個詞比對兩次）：新寫法的結果要完全相同
OLD_KEYWORD_SQL = """
WITH g AS (SELECT DISTINCT unnest(%(g)s::text[]) AS b),
     t AS (SELECT c.id, upper(translate(CASE WHEN c.origin = ANY(%(laws)s::text[]) THEN c.source || ' ' || c.text
                                              ELSE c.text END, '台', '臺')) AS u, length(c.text) AS len
             FROM kb.chunks c
            WHERE (%(aud)s::text[] IS NULL OR c.audience = ANY(%(aud)s::text[]))
              AND (%(org)s::text[] IS NULL OR c.origin = ANY(%(org)s::text[]))),
     n AS (SELECT count(*)::float AS total FROM t),
     df AS (SELECT g.b, ln((n.total + 1) / (count(t.id) + 1)) AS idf
              FROM g CROSS JOIN n LEFT JOIN t ON t.u LIKE '%%' || g.b || '%%' GROUP BY g.b, n.total)
SELECT t.id, sum(df.idf) / (1 + 0.15 * ln(1 + t.len / 400.0)) AS s
  FROM t JOIN df ON t.u LIKE '%%' || df.b || '%%'
 GROUP BY t.id, t.len ORDER BY s DESC, t.id LIMIT %(k)s
"""


def test_keyword_sql_same_as_before(kb_pool):
    qs = ["居家喘息服務一年可以用幾天？", "出院準備銜接長照服務的醫院名單", "BA07 到宅沐浴車", "台北市的交通接送", "健保的部分負擔"]
    with kb_pool.connection() as conn:
        for q in qs:
            for org in (None, list(DOC_ORIGINS), list(LAW_ORIGINS)):
                # 取全部結果比：同分（浮點加總順序不同，差在最後幾位）時先後可能不同，所以依四捨五入後的分數＋id 排序
                args = {"g": query_bigrams(q), "k": 100000, "aud": None, "org": org}
                key = lambda x: (-x[1], x[0])  # noqa: E731
                new = sorted(((r["id"], round(r["s"], 9)) for r in conn.execute(KEYWORD_SQL, args)), key=key)
                old = sorted(((r["id"], round(r["s"], 9)) for r in conn.execute(OLD_KEYWORD_SQL, {**args, "laws": list(LAW_ORIGINS)})),
                             key=key)
                assert new == old, (q, org)
                assert new or org == list(LAW_ORIGINS)


def test_kw_filled_by_trigger_and_law_origins_match(kb_pool):
    """kb.chunks.kw 由觸發器算（db/kb/20261129000300）；觸發器裡的法規來源要和 core 的 LAW_ORIGINS 相同。"""
    with kb_pool.connection() as conn:
        src = conn.execute("SELECT prosrc FROM pg_proc WHERE proname = 'chunks_fill_from_document'").fetchone()["prosrc"]
        assert "IN (" + ", ".join(f"'{o}'" for o in LAW_ORIGINS) + ")" in src
        with conn.transaction(force_rollback=True):
            d = conn.execute("INSERT INTO kb.documents (folder, title, source_file, source_sha1, origin, audience) "
                             "VALUES ('test:kw', 't', 't', 't', 'tycg_law', 'staff') RETURNING id").fetchone()["id"]
            emb = "[" + ",".join(["0.01"] * 1536) + "]"
            conn.execute("INSERT INTO kb.chunks (document_id, chunk_no, line_no, doc, page, path, source, text, body, "
                         "content_sha1, embedding, embed_model) VALUES (%s, 1, 1, 't', 1, '', '台中市測試辦法 第 1 條', "
                         "'本辦法適用於 abc。', 'x', 'kw-test', %s::vector, 'x')", (d, emb))
            kw = lambda: conn.execute("SELECT kw FROM kb.chunks WHERE document_id = %s", (d,)).fetchone()["kw"]  # noqa: E731
            assert kw() == "臺中市測試辦法 第 1 條 本辦法適用於 ABC。"
            conn.execute("UPDATE kb.documents SET origin = 'tycg_pdf' WHERE id = %s", (d,))   # 不是法規：不加出處
            assert kw() == "本辦法適用於 ABC。"


def test_topics_and_boost():
    assert topic_categories("全民健保的部分負擔怎麼規定？") == {"社會保險目", "中央健康保險目"}
    assert "長期照顧目" in topic_categories("臺北的喘息服務")
    assert topic_categories("今天天氣如何") == frozenset()
    score = {1: 0.030, 2: 0.029, 3: 0.028}
    out = boost_topics(score, {1: "醫事目", 2: "社會保險目", 3: None}, frozenset({"社會保險目"}), boost=0.1)
    assert out[1] == 0.030 and out[3] == 0.028 and abs(out[2] - 0.0319) < 1e-9
    assert max(out, key=out.get) == 2


def test_vector_order():
    assert vector_order("embedding", True) == "(c.embedding::halfvec(1536)) <=> (%(v)s::halfvec(1536))"
    assert vector_order("embedding", False) == "c.embedding <=> %(v)s::vector"
    assert vector_order("embedding_large", True) == "c.embedding_large <=> %(v)s::vector"   # 3-large 沒有索引
