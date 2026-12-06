"""把舊專案已切好的知識庫段落（output/*/chunks.jsonl＋chunks/*.md）匯入 Supabase 的 kb schema。

- **不重做清理、切塊**：只讀舊專案的產出（只讀，不寫入舊專案）。
- 一段一個向量（同舊系統的 OpenAI 向量庫：一段一個檔案），embedding 用 chunks/NNNN.md 的全文。
- 增量：用內容雜湊判斷，只替新增／變動的段落算 embedding；舊專案已移除的段落從知識庫刪除。
- 出處格式同舊系統：「文件名稱 第 N 頁」。
- 只管舊專案來源的文件（kb.documents.origin='old'）：比對、刪除都不碰全國法規資料庫匯入的法規（tools/kb_laws.py，origin='moj'）。

    # 先看會匯入多少、估計 token（不呼叫 API、不寫資料庫）
    uv run --directory tools python kb_import.py --old "<舊專案資料夾>" --dry-run
    # 正式匯入（SUPABASE_DB_URL 要用可寫入的帳號）
    uv run --directory tools python kb_import.py --old "<舊專案資料夾>"

本機測試可加 --fake-embed（不呼叫 OpenAI，用雜湊產生假向量；只能測流程與字串查詢，語意檢索沒有意義）。
"""
import argparse
import hashlib
import json
import math
import os
import sys
import time
from dataclasses import dataclass
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

ROOT = Path(__file__).resolve().parent.parent
DIM = 1536
BATCH = 100                     # 每次送 embedding 的段數（API 上限 2048 段／30 萬 token）
FAKE_MODEL = "fake-hash-test"


def load_dotenv(path: Path = ROOT / ".env") -> None:
    if path.is_file():
        for line in path.read_text(encoding="utf-8-sig").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


@dataclass
class Chunk:
    folder: str
    chunk_no: int
    line_no: int
    doc: str
    page: int
    path: str
    kind: str
    ocr: bool
    text: str
    body: str
    sha1: str

    @property
    def source(self) -> str:
        # 舊系統向量庫的出處：docSource「{doc}（第 N 頁）」把（換成空白、）去掉
        return f"{self.doc}（第 {self.page} 頁）".replace("（", " ").replace("）", "")


def collect(output: Path) -> tuple[dict[str, dict], dict[str, Chunk]]:
    """讀舊專案 output/。回傳（文件 {folder: meta}, 段落 {sha1: Chunk}）。
    規則同舊專案 upload_kb.collect：用 chunks.jsonl 的 id 對應 chunks/NNNN.md；同內容只留一份（後讀到的蓋前面）。"""
    docs, chunks = {}, {}
    for jl in sorted(output.glob("*/chunks.jsonl")):
        d = jl.parent
        if d.name.startswith("_"):
            continue
        meta_file = d / "meta.json"
        meta = json.loads(meta_file.read_text(encoding="utf-8")) if meta_file.is_file() else {}
        mds = {p.name[:4]: p for p in (d / "chunks").glob("*.md")}
        first_doc = None
        for line_no, line in enumerate(jl.read_text(encoding="utf-8").splitlines()):
            if not line.strip():
                continue
            r = json.loads(line)
            md = mds.get(f"{r['id']:04d}")
            if not md:
                continue
            body = md.read_text(encoding="utf-8")
            sha1 = hashlib.sha1(body.encode()).hexdigest()
            first_doc = first_doc or r["doc"]
            chunks[sha1] = Chunk(folder=d.name, chunk_no=int(r["id"]), line_no=line_no, doc=r["doc"],
                                 page=int(r.get("page") or 0), path=r.get("path") or "", kind=r.get("kind") or "text",
                                 ocr=bool(r.get("ocr")), text=r.get("text") or "", body=body, sha1=sha1)
        docs[d.name] = {"title": meta.get("title") or first_doc or d.name, "source_file": meta.get("source", ""),
                        "source_sha1": meta.get("source_sha1", ""), "meta": meta}
    return docs, chunks


def fake_embed(texts: list[str]) -> list[list[float]]:
    out = []
    for t in texts:
        h = hashlib.sha256(t.encode()).digest()
        v = [((h[i % 32] + i * 7) % 255) / 127.0 - 1.0 for i in range(DIM)]
        n = math.sqrt(sum(x * x for x in v))
        out.append([x / n for x in v])
    return out


def openai_embedder(model: str):
    from openai import OpenAI
    client = OpenAI(timeout=60, max_retries=5)

    def embed(texts: list[str]) -> list[list[float]]:
        r = client.embeddings.create(model=model, input=texts)
        return [d.embedding for d in sorted(r.data, key=lambda d: d.index)]
    return embed


def vec(v: list[float]) -> str:
    return "[" + ",".join(f"{x:.7g}" for x in v) + "]"


def run(old: Path, dsn: str, model: str, dry_run: bool, fake: bool, limit: int | None) -> None:
    output = old / "output"
    if not output.is_dir():
        sys.exit(f"✘ 找不到 {output}")
    docs, chunks = collect(output)
    if limit:
        keep = list(chunks)[:limit]
        chunks = {k: chunks[k] for k in keep}
        docs = {f: m for f, m in docs.items() if any(c.folder == f for c in chunks.values())}
    chars = sum(len(c.body) for c in chunks.values())
    print(f"舊專案段落：{len(docs)} 份文件、{len(chunks)} 段、{chars:,} 字")
    if dry_run and not dsn:
        print(f"估計 embedding token：約 {chars:,}～{int(chars * 1.4):,}（中文約 1～1.4 token／字）")
        return
    if not dsn:
        sys.exit("✘ 沒有設定 SUPABASE_DB_URL")
    model = FAKE_MODEL if fake else model

    with psycopg.connect(dsn, prepare_threshold=None, row_factory=dict_row, autocommit=False) as conn:
        existing = {r["content_sha1"]: r for r in conn.execute(
            "SELECT c.content_sha1, c.embed_model FROM kb.chunks c JOIN kb.documents d ON d.id = c.document_id "
            "WHERE d.origin = 'old'")}
        other_models = {r["embed_model"] for r in conn.execute("SELECT DISTINCT embed_model FROM kb.chunks")} - {model}
        if other_models:
            sys.exit(f"✘ 知識庫裡已有用其他模型（{', '.join(other_models)}）算的向量，不能混用；請先清空 kb.chunks 再匯入")
        new = [c for k, c in chunks.items() if k not in existing]
        gone = [k for k in existing if k not in chunks]
        new_chars = sum(len(c.body) for c in new)
        print(f"新增 {len(new)} 段（{new_chars:,} 字）、刪除 {len(gone)} 段、不變 {len(chunks) - len(new)} 段")
        if dry_run:
            print(f"估計 embedding token：約 {new_chars:,}～{int(new_chars * 1.4):,}")
            return

        doc_ids = {}
        for folder, d in docs.items():
            r = conn.execute(
                "INSERT INTO kb.documents (folder, title, source_file, source_sha1, meta) VALUES (%s,%s,%s,%s,%s) "
                "ON CONFLICT (folder) DO UPDATE SET title=EXCLUDED.title, source_file=EXCLUDED.source_file, "
                "source_sha1=EXCLUDED.source_sha1, meta=EXCLUDED.meta, imported_at=now() RETURNING id",
                (folder, d["title"], d["source_file"], d["source_sha1"], json.dumps(d["meta"], ensure_ascii=False)),
            ).fetchone()
            doc_ids[folder] = r["id"]
        if gone:
            conn.execute("DELETE FROM kb.chunks WHERE content_sha1 = ANY(%s)", (gone,))
        # 同一份文件重新切塊時 chunk_no 會重複：先刪掉這次要新增的 (document_id, chunk_no)
        for c in new:
            conn.execute("DELETE FROM kb.chunks WHERE document_id=%s AND chunk_no=%s", (doc_ids[c.folder], c.chunk_no))
        conn.commit()                       # 文件與刪除先提交；新增段落每批提交，中斷可續傳

        embed = fake_embed if fake else openai_embedder(model)
        t0 = time.time()
        for i in range(0, len(new), BATCH):
            part = new[i:i + BATCH]
            vectors = embed([c.body for c in part])
            with conn.cursor() as cur:
                cur.executemany(
                    "INSERT INTO kb.chunks (document_id, chunk_no, line_no, doc, page, path, kind, ocr, source, body, "
                    "text, content_sha1, embedding, embed_model) "
                    "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s::vector,%s)",
                    [(doc_ids[c.folder], c.chunk_no, c.line_no, c.doc, c.page, c.path, c.kind, c.ocr, c.source, c.body,
                      c.text, c.sha1, vec(v), model) for c, v in zip(part, vectors)])
            conn.commit()
            print(f"\r  已匯入 {min(i + BATCH, len(new))}／{len(new)} 段（{time.time() - t0:.0f} 秒）", end="", flush=True)
        if new:
            print()
        conn.execute("DELETE FROM kb.documents d WHERE d.origin = 'old' "
                     "AND NOT EXISTS (SELECT 1 FROM kb.chunks c WHERE c.document_id=d.id)")
        n = conn.execute("SELECT count(*) AS n FROM kb.chunks").fetchone()["n"]
        for k, v in (("embed_model", model), ("chunks", str(n)), ("imported_at", time.strftime("%Y-%m-%dT%H:%M:%S%z"))):
            conn.execute("INSERT INTO kb.meta (key, value) VALUES (%s,%s) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
                         (k, v))
        conn.commit()
        print(f"✔ 完成：知識庫共 {n} 段（embedding 模型 {model}）")


LARGE_MODEL = "text-embedding-3-large"


def fill_large(dsn: str, dry_run: bool, fake: bool) -> None:
    """補算 embedding_large（3-large，3072 維）：只處理還沒有、或模型不同的段落；本文直接讀資料庫，不需要舊專案。
    每批提交，中斷後重跑會從沒算完的地方繼續。"""
    if not dsn:
        sys.exit("✘ 沒有設定 SUPABASE_DB_URL")
    model = FAKE_MODEL if fake else LARGE_MODEL
    with psycopg.connect(dsn, prepare_threshold=None, row_factory=dict_row) as conn:
        todo = conn.execute("SELECT id, body FROM kb.chunks WHERE embedding_large IS NULL "
                            "OR embed_model_large IS DISTINCT FROM %s ORDER BY id", (model,)).fetchall()
        chars = sum(len(r["body"]) for r in todo)
        print(f"要補算 {len(todo)} 段（{chars:,} 字，估計 {chars:,}～{int(chars * 1.4):,} token，模型 {model}）")
        if dry_run or not todo:
            return
        embed = (lambda ts: [v + v for v in fake_embed(ts)]) if fake else openai_embedder(model)
        t0 = time.time()
        for i in range(0, len(todo), BATCH):
            part = todo[i:i + BATCH]
            vectors = embed([r["body"] for r in part])
            with conn.cursor() as cur:
                cur.executemany("UPDATE kb.chunks SET embedding_large=%s::vector, embed_model_large=%s WHERE id=%s",
                                [(vec(v), model, r["id"]) for r, v in zip(part, vectors)])
            conn.commit()
            print(f"  已補算 {min(i + BATCH, len(todo))}／{len(todo)} 段（{time.time() - t0:.0f} 秒）", flush=True)
        conn.execute("INSERT INTO kb.meta (key, value) VALUES ('embed_model_large', %s) "
                     "ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", (model,))
        conn.commit()
        print(f"✔ 完成：embedding_large 以 {model} 算好")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--fill-large", action="store_true", help="只補算 text-embedding-3-large 的向量（不需要 --old）")
    ap.add_argument("--old", help="舊專案資料夾（只讀）")
    ap.add_argument("--dsn", default=None, help="預設讀 SUPABASE_DB_URL")
    ap.add_argument("--model", default=None, help="embedding 欄（1536 維）用的模型，預設 text-embedding-3-small")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--fake-embed", action="store_true", help="本機測試：不呼叫 OpenAI")
    ap.add_argument("--limit", type=int, help="只匯入前 N 段（測試用）")
    a = ap.parse_args()
    load_dotenv()
    dsn = a.dsn if a.dsn is not None else os.environ.get("SUPABASE_DB_URL", "")
    if a.fill_large:
        return fill_large(dsn, a.dry_run, a.fake_embed)
    if not a.old:
        ap.error("需要 --old（或改用 --fill-large）")
    run(Path(a.old), dsn,
        a.model or "text-embedding-3-small", a.dry_run, a.fake_embed, a.limit)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
