"""SupabasePgKB：用 Postgres 連線字串＋SQL 存取 Supabase 上的知識庫（pgvector），不使用 Supabase SDK。

資料表見 db/kb/。新系統只讀。

audiences：只查哪些對象的文件（kb.documents.audience；public＝民眾與個管師、staff＝只有個管師）。
None＝全部（個管師法規查詢）；民眾使用的功能要傳 ("public",)（2026-11-28 知識庫加入衛福部法規，見 docs/16）。
origins：只查哪些來源（kb.documents.origin）。個管師法規查詢分兩組查：長照文件（DOC_ORIGINS）、法規條文（LAW_ORIGINS）。
"""
import re
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor

from psycopg_pool import ConnectionPool

from .. import timing
from .base import Hit, Passage, normalize_keyword, strip_header
from .topics import TOPIC_BOOST, topic_categories

Embedder = Callable[[str], list[float]]

# 字串查詢先在資料庫用「整段去空白後包含關鍵字」粗篩（一定是精確結果的超集合），再在程式裡逐行比對，
# 規則和舊專案 KeywordIndex 完全相同。　 是全形空白（PostgreSQL 的 \s 不一定涵蓋）。
_NORM_SQL = "lower(translate(regexp_replace(c.text, '[\\s\\u3000]+', '', 'g'), '台', '臺'))"


def vector_literal(v: list[float]) -> str:
    return "[" + ",".join(f"{x:.7g}" for x in v) + "]"


# 知識庫的來源（kb.documents.origin）：
#   old＝舊專案的 PDF 文件、tycg_pdf＝桃園長照網的函釋與會議紀錄（同樣是 PDF 清理後的段落，出處「名稱 第 N 頁」）
#   moj＝全國法規資料庫、tycg_law＝桃園市法規（一條一段，出處「法規名稱 第 N 條」）
DOC_ORIGINS = ("old", "tycg_pdf")
LAW_ORIGINS = ("moj", "tycg_law")

# 檢索用的 embedding 模型 → kb.chunks 的向量欄位（db/kb/）
EMBED_COLUMNS = {"text-embedding-3-small": "embedding", "text-embedding-3-large": "embedding_large"}


# 關鍵字檢索：問題切成中文雙字詞（英數字整段），每個詞的權重＝IDF（越少段落出現越重要），
# 段落分數＝含有的詞的 IDF 總和，再對長段落略為降權。全部用標準 SQL（LIKE），不需要中文斷詞套件。
# 法規條文（LAW_ORIGINS）比對時連出處「法規名稱 第 N 條」一起算：條文本身通常不含法規名稱
# （例：全民健康保險法第 43 條沒有「全民健康保險」幾個字），問題提到法規名稱時才找得到（2026-11-29）。
# 比對的文字是 kb.chunks.kw（轉大寫、台→臺、法規前面加出處；觸發器維護，db/kb/20261129000300），不必每次重算；
# 每個詞和每段只比對一次（m），出現段數（df）和段落分數都從 m 算。詞不含 % 或 _，strpos 和 LIKE '%詞%' 結果相同。
# pg_trgm 不適用：詞是兩個字一組，pg_trgm 要三個字以上才用得到索引（2026-11-29 實測）。
KEYWORD_STOP = frozenset("長照 服務 申請 可以 什麼 怎麼 多少 哪些 需要 是否".split())
# 口語詞 → 法規、公文的用語（2026-11-29）：問題出現左邊的詞時，關鍵字檢索另外加上右邊的詞
# （例：問「健保的部分負擔」，全民健康保險法第 43 條寫的是「自行負擔」）。只影響關鍵字那一邊，語意檢索不變。
KEYWORD_ALIASES = {
    "健保": "全民健康保險",
    "部分負擔": "自行負擔",
}
KEYWORD_SQL = """
WITH g AS (SELECT DISTINCT unnest(%(g)s::text[]) AS b),
     t AS MATERIALIZED (SELECT c.id, c.kw AS u, length(c.text) AS len FROM kb.chunks c
            WHERE (%(aud)s::text[] IS NULL OR c.audience = ANY(%(aud)s::text[]))
              AND (%(org)s::text[] IS NULL OR c.origin = ANY(%(org)s::text[]))),
     n AS (SELECT count(*)::float AS total FROM t),
     m AS MATERIALIZED (SELECT t.id, t.len, g.b FROM t JOIN g ON strpos(t.u, g.b) > 0),
     df AS (SELECT m.b, ln((n.total + 1) / (count(*) + 1)) AS idf FROM m CROSS JOIN n GROUP BY m.b, n.total)
SELECT m.id, sum(df.idf) / (1 + 0.15 * ln(1 + m.len / 400.0)) AS s
  FROM m JOIN df ON df.b = m.b
 GROUP BY m.id, m.len ORDER BY s DESC, m.id LIMIT %(k)s
"""


def query_bigrams(q: str) -> list[str]:
    """關鍵字檢索用的詞：中文每兩字一組、英數字整段（轉大寫），去掉到處都有的詞。"""
    q = q.replace("台", "臺")
    q += "".join(" " + v for k, v in KEYWORD_ALIASES.items() if k in q)
    out = set()
    for seg in re.findall(r"[一-鿿]+|[A-Za-z]+\d*|\d+", q):
        if re.match(r"[一-鿿]", seg):
            out |= {seg[i:i + 2] for i in range(len(seg) - 1)}
        elif len(seg) >= 2:
            out.add(seg.upper())
    return sorted(b for b in out if b not in KEYWORD_STOP)


def _grams(t: str) -> set[str]:
    t = re.sub(r"\s+", "", t)
    return {t[i:i + 2] for i in range(len(t) - 1)} or {t}


def near_dup(a: set[str], b: set[str]) -> bool:
    """兩段內容幾乎相同（字元雙字組的 Jaccard ≥ DUP_JACCARD）：例如每季會議資料與紀錄重複的段落。"""
    return len(a & b) >= DUP_JACCARD * len(a | b)


DUP_JACCARD = 0.9


def rrf_scores(*rankings: list[int], k: int = 60) -> dict[int, float]:
    """倒數排名合併（Reciprocal Rank Fusion）的分數：Σ 1/(k＋名次)。"""
    score: dict[int, float] = {}
    for ranking in rankings:
        for rank, i in enumerate(ranking):
            score[i] = score.get(i, 0.0) + 1.0 / (k + rank)
    return score


def rank_by(score: dict[int, float]) -> list[int]:
    """分數高的在前，同分依 id。"""
    return [i for i, _ in sorted(score.items(), key=lambda x: (-x[1], x[0]))]


def rrf(*rankings: list[int], k: int = 60) -> list[int]:
    """倒數排名合併後的順序，同分依 id。"""
    return rank_by(rrf_scores(*rankings, k=k))


def boost_topics(score: dict[int, float], category_of: dict[int, str | None], wanted: frozenset[str],
                 boost: float = TOPIC_BOOST) -> dict[int, float]:
    """主題加分：分類在 wanted 裡的段落分數乘上 (1＋boost)，其他不變（core/kb/topics.py）。"""
    return {i: s * (1 + boost) if category_of.get(i) in wanted else s for i, s in score.items()}


# 向量查詢用 HNSW 索引（db/kb/20261129000200、20261129000300；2026-11-29 實測沒有索引時每組 4～8 秒）。
# 索引是近似搜尋：ef_search＝每次在圖上保留的候選數（要 ≥ CANDIDATES，否則最多只回傳 ef_search 筆）；
# 依來源、對象篩選是在索引找完之後，pgvector 0.8 以上另外開 iterative_scan，篩選後不夠 LIMIT 筆會繼續往下找。
# iterative_scan 用 relaxed_order（找到的順序不保證照距離）再在外層依距離重排：2026-11-29 正式知識庫 8 題×2 組實測，
# strict_order 中位數 603ms、和逐段精確比對前 100 名重疊（召回率）平均 95.1%、最低 74%；
# relaxed_order＋重排 117ms、平均 97.6%、最低 90%（都含約 80ms 網路）。不開 iterative 時篩選後可能一筆都不剩。
# 正式知識庫的索引是 halfvec（半精度，約一半大小）：排序要寫成和索引相同的運算式才用得到索引；
# 回傳給模型的分數（取回段落時算）仍用完整精度。資料庫裡有哪個索引由 _index_settings 判斷。
EF_SEARCH = 200
HALF_INDEX = "ix_kb_chunks_embedding_half"
VECTOR_SQL = """
WITH r AS MATERIALIZED (
  SELECT c.id, {order} AS d FROM kb.chunks c
   WHERE c.{col} IS NOT NULL
     AND (%(aud)s::text[] IS NULL OR c.audience = ANY(%(aud)s::text[]))
     AND (%(org)s::text[] IS NULL OR c.origin = ANY(%(org)s::text[]))
   ORDER BY d LIMIT %(k)s)
SELECT id FROM r ORDER BY d, id
"""


def vector_order(col: str, half: bool) -> str:
    """向量查詢的排序運算式：有 halfvec 索引時用 halfvec（只有 1536 維的 embedding 有索引）。"""
    if half and col == "embedding":
        return "(c.embedding::halfvec(1536)) <=> (%(v)s::halfvec(1536))"
    return f"c.{col} <=> %(v)s::vector"


class SupabasePgKB:
    VERSION_TTL = 600          # 知識庫版本快取 10 分鐘（同舊系統）
    CANDIDATES = 100           # 語意、關鍵字各取前幾名再合併

    def __init__(self, pool: ConnectionPool, embed: Embedder, model: str = "text-embedding-3-small",
                 hybrid: bool = True):
        if model not in EMBED_COLUMNS:
            raise ValueError(f"知識庫沒有 {model} 的向量欄位（可用：{', '.join(EMBED_COLUMNS)}）")
        self.pool = pool
        self.embed = embed
        self.column = EMBED_COLUMNS[model]
        self.model = model
        self.hybrid = hybrid
        self._ver = (0.0, "")
        self._lock = threading.Lock()
        # 資料庫的 pgvector 支不支援 iterative_scan、有沒有 halfvec 索引（每 VERSION_TTL 秒重新判斷一次，
        # 套 migration 換索引後不必重啟服務）
        self._index = (0.0, False, False)        # (判斷時間, iterative, half)

    def _vector(self, query: str) -> str:
        with timing.stage("知識庫.問題轉向量"):
            return vector_literal(self.embed(query))

    def _index_settings(self, conn) -> bool:
        """這次交易的 HNSW 參數（SET LOCAL：連線還回連線池時就失效）。回傳有沒有 halfvec 索引。"""
        t, iterative, half = self._index
        if time.time() - t > self.VERSION_TTL:
            r = conn.execute("SELECT (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS ver, "
                             "EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'kb' AND indexname = %s) AS half",
                             (HALF_INDEX,)).fetchone()
            ver = tuple(int(x) for x in re.findall(r"\d+", r["ver"] or "0")[:2])
            iterative, half = ver >= (0, 8), bool(r["half"])
            self._index = (time.time(), iterative, half)
        conn.execute(f"SET LOCAL hnsw.ef_search = {int(EF_SEARCH)}")
        if iterative:
            conn.execute("SET LOCAL hnsw.iterative_scan = relaxed_order")
        return half

    def search_many(self, query: str, threshold: float, groups: list[tuple[int, tuple[str, ...] | None]],
                    audiences: tuple[str, ...] | None = None) -> list[list[Passage]]:
        """同一個問題查好幾組來源（groups＝[(top_n, origins), …]）：問題只轉一次向量，各組同時查（各用一條連線）。"""
        vec = self._vector(query)
        if len(groups) == 1:
            return [self.search(query, groups[0][0], threshold, audiences, groups[0][1], _vec=vec)]
        run = timing.run_in_context(self.search)
        with ThreadPoolExecutor(max_workers=len(groups)) as ex:
            futs = [ex.submit(run, query, n, threshold, audiences, org, _vec=vec) for n, org in groups]
            return [f.result() for f in futs]

    def search(self, query: str, top_n: int, threshold: float, audiences: tuple[str, ...] | None = None,
               origins: tuple[str, ...] | None = None, _vec: str | None = None) -> list[Passage]:
        """語意＋關鍵字混合檢索（2026-11-25 實測：只用語意，口語題的命中率明顯低於舊系統的 OpenAI 向量庫）。
        兩邊各取前 CANDIDATES 名，用 RRF（倒數排名加總）合併後取前 top_n；回傳的 score 仍是語意相似度，
        門檻 threshold 也照舊套在語意相似度上。_vec：已算好的問題向量（search_many 用）。"""
        vec = _vec or self._vector(query)
        top_n = max(1, min(int(top_n), 50))
        col = self.column              # 只會是 EMBED_COLUMNS 裡的固定欄名，不是使用者輸入
        grams = query_bigrams(query) if self.hybrid else []
        aud = list(audiences) if audiences else None
        org = list(origins) if origins else None
        # 計時：「向量查詢」含從連線池取得連線的時間
        t0 = time.perf_counter()
        with self.pool.connection() as conn:
            half = self._index_settings(conn)
            vec_ids = [r["id"] for r in conn.execute(
                VECTOR_SQL.format(col=col, order=vector_order(col, half)),
                {"v": vec, "k": self.CANDIDATES, "aud": aud, "org": org})]
            timing.since("知識庫.向量查詢", t0)
            with timing.stage("知識庫.關鍵字查詢"):
                kw_ids = [r["id"] for r in conn.execute(KEYWORD_SQL, {"g": grams, "k": self.CANDIDATES, "aud": aud,
                                                                      "org": org})] \
                    if grams else []
            score = rrf_scores(vec_ids, kw_ids)
            # 主題加分：只有查的範圍含法規（有分類）且問題提到主題時才做
            wanted = topic_categories(query) if TOPIC_BOOST and (origins is None or set(origins) & set(LAW_ORIGINS)) \
                else frozenset()
            if wanted and score:
                with timing.stage("知識庫.主題加分"):
                    cat = {r["id"]: r["cat"] for r in conn.execute(
                        "SELECT c.id, d.meta->>'category' AS cat FROM kb.chunks c JOIN kb.documents d "
                        "ON d.id = c.document_id WHERE c.id = ANY(%s)", (list(score),))}
                score = boost_topics(score, cat, wanted)
            # 多取一些，去掉內容幾乎相同的段落後再取前 top_n（同一段內容只留排名最前的那段）
            ids = rank_by(score)[:top_n * 3]
            if not ids:
                return []
            with timing.stage("知識庫.取回段落"):
                rows = {r["id"]: r for r in conn.execute(
                    f"SELECT c.id, c.source, c.body, 1 - (c.{col} <=> %(v)s::vector) AS score "
                    f"FROM kb.chunks c WHERE c.id = ANY(%(ids)s)", {"v": vec, "ids": ids})}
        out, kept = [], []
        for i in ids:
            if i not in rows:
                continue
            text = strip_header(rows[i]["body"])
            g = _grams(text)
            if any(near_dup(g, k) for k in kept):
                continue
            kept.append(g)
            out.append((rows[i], text))
            if len(out) == top_n:
                break
        return [Passage(source=r["source"], score=round(float(r["score"]), 3), text=text)
                for r, text in out if float(r["score"]) >= threshold]

    def keyword(self, keywords: list[str], limit: int = 12,
                audiences: tuple[str, ...] | None = None) -> tuple[int, list[Hit]]:
        """回傳 (符合的總行數, 前 limit 筆)。出處：舊文件「名稱 第 N 頁」（同舊系統 KeywordIndex）；法規用段落的 source「名稱 第 N 條」。"""
        kws = [normalize_keyword(k) for k in keywords if isinstance(k, str) and len(normalize_keyword(k)) >= 2][:3]
        if not kws:
            return 0, []
        where = " AND ".join(f"{_NORM_SQL} LIKE %s" for _ in kws)
        params: list = ["%" + k.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%" for k in kws]
        if audiences:
            where += " AND d.audience = ANY(%s::text[])"
            params.append(list(audiences))
        with self.pool.connection() as conn:
            rows = conn.execute(
                f"SELECT c.doc, c.page, c.source, c.text, d.origin FROM kb.chunks c JOIN kb.documents d ON d.id = c.document_id "
                f"WHERE {where} ORDER BY d.folder COLLATE \"C\", c.line_no", params).fetchall()
        hits, seen = [], set()
        for r in rows:
            src = r["source"] if r["origin"] in LAW_ORIGINS else f"{r['doc']} 第 {r['page']} 頁"
            for ln in r["text"].splitlines():
                if not ln.strip():
                    continue
                n = normalize_keyword(ln)
                if all(k in n for k in kws) and (n, src) not in seen:
                    seen.add((n, src))
                    hits.append(Hit(line=ln.strip()[:300], source=src))
        return len(hits), hits[:limit]

    def version(self) -> str:
        t, v = self._ver
        if v and time.time() - t < self.VERSION_TTL:
            return v
        with self._lock:
            with self.pool.connection() as conn:
                r = conn.execute("SELECT count(*) AS n, max(created_at) AS at FROM kb.chunks").fetchone()
            # 換檢索模型也算知識庫版本改變（舊的快取答案不再推薦）
            v = f"{r['n']}@{r['at'].isoformat(timespec='seconds') if r['at'] else '-'}#{self.column}"
            self._ver = (time.time(), v)
        return v

    def probe(self) -> dict:
        with self.pool.connection() as conn:
            r = conn.execute("SELECT c.id, c.source, (SELECT count(*) FROM kb.chunks) AS chunks "
                             "FROM kb.chunks c ORDER BY c.id LIMIT 1").fetchone()
        if not r:
            raise RuntimeError("知識庫沒有任何段落（kb.chunks 是空的）")
        return {"id": r["id"], "source": r["source"], "chunks": r["chunks"]}
