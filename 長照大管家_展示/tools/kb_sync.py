"""知識庫（kb schema）的增量同步，給各來源的匯入工具共用（kb_laws.py、kb_tycg_laws.py、kb_tycg_pdf.py）。

- 每個來源一個 origin（kb.documents.origin），只比對、刪除自己 origin 的文件與段落，不碰別的來源。
- 用內容雜湊（content_sha1）判斷：只替新增、變動的段落算 embedding。
- prune=True：這次沒出現的文件從知識庫刪除（整份清單每次都完整的來源，例如法規）；
  prune=False：只新增、更新，不刪除（每次只處理新檔案的來源，例如 PDF 函釋、會議紀錄）。

段落物件需要的屬性：folder、chunk_no、doc、page、path、source、text、body、sha1；
可選：line_no（預設同 chunk_no）、kind（預設 text）、ocr（預設 False）。
文件：{folder: {"title", "source_file", "source_sha1", "meta"}}。
"""
import json
import sys
import time

import psycopg
from psycopg.rows import dict_row

from kb_import import BATCH, FAKE_MODEL, fake_embed, openai_embedder, vec


def sync(docs: dict, chunks: dict, *, origin: str, dsn: str, model: str, dry_run: bool, fake: bool, audience: str,
         prune: bool = True, meta_key: str = "", label: str = "段落") -> dict:
    """回傳 {"new", "gone", "same"} 段數；dry_run 不寫資料庫。"""
    model = FAKE_MODEL if fake else model
    with psycopg.connect(dsn, prepare_threshold=None, row_factory=dict_row, autocommit=False) as conn:
        other_models = {r["embed_model"] for r in conn.execute("SELECT DISTINCT embed_model FROM kb.chunks")} - {model}
        if other_models:
            sys.exit(f"✘ 知識庫裡的向量是用 {', '.join(other_models)} 算的，不能混用 {model}")
        existing = {r["content_sha1"]: r["folder"] for r in conn.execute(
            "SELECT c.content_sha1, d.folder FROM kb.chunks c JOIN kb.documents d ON d.id = c.document_id "
            "WHERE d.origin = %s", (origin,))}
        new = [c for k, c in chunks.items() if k not in existing]
        if prune:
            gone = [k for k in existing if k not in chunks]
        else:                               # 只處理這次有出現的文件：同一份文件裡不見的段落才刪
            gone = [k for k, f in existing.items() if f in docs and k not in chunks]
        new_chars = sum(len(c.body) for c in new)
        print(f"新增 {len(new)} 段（{new_chars:,} 字）、刪除 {len(gone)} 段、不變 {len(chunks) - len(new)} 段")
        stats = {"new": len(new), "gone": len(gone), "same": len(chunks) - len(new)}
        if dry_run:
            print(f"估計 embedding token：約 {new_chars:,}～{int(new_chars * 1.4):,}")
            return stats

        doc_ids = {}
        for folder, d in docs.items():
            doc_ids[folder] = conn.execute(
                "INSERT INTO kb.documents (folder, title, source_file, source_sha1, meta, origin, audience) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s) ON CONFLICT (folder) DO UPDATE SET title=EXCLUDED.title, "
                "source_file=EXCLUDED.source_file, source_sha1=EXCLUDED.source_sha1, meta=EXCLUDED.meta, "
                "audience=EXCLUDED.audience, imported_at=now() RETURNING id",
                (folder, d["title"], d["source_file"], d["source_sha1"], json.dumps(d["meta"], ensure_ascii=False),
                 origin, audience)).fetchone()["id"]
        if gone:
            conn.execute("DELETE FROM kb.chunks WHERE content_sha1 = ANY(%s)", (gone,))
        for c in new:                       # 重新切段後 chunk_no 可能重排：先刪掉這次要新增的 (document_id, chunk_no)
            conn.execute("DELETE FROM kb.chunks WHERE document_id=%s AND chunk_no=%s", (doc_ids[c.folder], c.chunk_no))
        if prune:                           # 這次沒出現的文件（廢止、移出範圍）
            conn.execute("DELETE FROM kb.chunks c USING kb.documents d WHERE d.id = c.document_id AND d.origin = %s "
                         "AND NOT (d.folder = ANY(%s))", (origin, list(docs)))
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
                    [(doc_ids[c.folder], c.chunk_no, getattr(c, "line_no", c.chunk_no), c.doc, c.page, c.path,
                      getattr(c, "kind", "text") or "text", bool(getattr(c, "ocr", False)), c.source, c.body, c.text,
                      c.sha1, vec(v), model) for c, v in zip(part, vectors)])
            conn.commit()
            print(f"\r  已匯入 {min(i + BATCH, len(new))}／{len(new)} 段（{time.time() - t0:.0f} 秒）", end="", flush=True)
        if new:
            print()
        conn.execute("DELETE FROM kb.documents d WHERE d.origin = %s "
                     "AND NOT EXISTS (SELECT 1 FROM kb.chunks c WHERE c.document_id = d.id)", (origin,))
        n = conn.execute("SELECT count(*) AS n FROM kb.chunks").fetchone()["n"]
        now = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        for k, v in (("chunks", str(n)), ("imported_at", now), *(((meta_key, now),) if meta_key else ())):
            conn.execute("INSERT INTO kb.meta (key, value) VALUES (%s,%s) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
                         (k, v))
        conn.commit()
        mine = conn.execute("SELECT count(*) AS n FROM kb.chunks c JOIN kb.documents d ON d.id = c.document_id "
                            "WHERE d.origin = %s", (origin,)).fetchone()["n"]
        print(f"✔ 完成：知識庫共 {n} 段（其中{label} {mine} 段，embedding 模型 {model}）")
    return stats


def skip_same_as_old(conn_dsn: str, docs: dict, date_of) -> list[str]:
    """舊知識庫（origin=old）已有同名、同日期的文件 → 不匯入（避免同一份內容出現兩次）。回傳略過的 folder。
    date_of(doc) 回傳「115年06月25日」格式（同舊知識庫 meta.json 的 date，去掉空白與「民國」比較）。"""
    import re
    with psycopg.connect(conn_dsn, prepare_threshold=None, row_factory=dict_row) as conn:
        olds = {r["title"]: re.sub(r"\s|民國|中華", "", r["date"] or "") for r in conn.execute(
            "SELECT title, meta->>'date' AS date FROM kb.documents WHERE origin = 'old'")}
    return sorted(f for f, d in docs.items() if olds.get(d["title"]) and olds[d["title"]] == date_of(d))
