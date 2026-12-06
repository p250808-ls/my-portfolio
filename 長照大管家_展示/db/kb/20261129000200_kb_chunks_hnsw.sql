-- 知識庫檢索加速（2026-11-29，見 docs/16「回應時間量測」）：
--   向量查詢每組要 4～8 秒（沒有向量索引，Supabase 免費方案 CPU 很少，每次都要逐段算距離）。
--   1. kb.chunks 新增 origin、audience（和 kb.documents 相同的值）：向量查詢不必 join documents，才能直接用索引。
--      由觸發器自動帶入、同步，匯入工具不用改；kb.documents 的既有欄位不變。
--   2. HNSW 向量索引（cosine，只建 text-embedding-3-small 的 embedding；3-large 3072 維超過 HNSW 上限，維持逐段比對）。
--      查詢時 core 會設 hnsw.ef_search，pgvector 0.8 以上另外開 iterative_scan（篩選後不夠會繼續找），見 core/kb/pg.py。

-- migrate:up
SET LOCAL statement_timeout = 0;              -- 建索引在低 CPU 的主機上可能要幾分鐘
-- Supabase 免費方案記憶體很少：128MB＋平行建索引會「could not resize shared memory segment」失敗（2026-11-29 實測）。
-- 改成不平行、64MB（只在這個交易有效；圖放不下時 pgvector 會繼續建，只是比較慢）。
SET LOCAL maintenance_work_mem = '64MB';
SET LOCAL max_parallel_maintenance_workers = 0;

ALTER TABLE kb.chunks ADD COLUMN origin text, ADD COLUMN audience text;
UPDATE kb.chunks c SET origin = d.origin, audience = d.audience FROM kb.documents d WHERE d.id = c.document_id;
ALTER TABLE kb.chunks ALTER COLUMN origin SET NOT NULL, ALTER COLUMN audience SET NOT NULL;

-- 新增段落：從所屬文件帶入（BEFORE 觸發器在 NOT NULL 檢查之前執行，匯入時不必給這兩欄）
CREATE FUNCTION kb.chunks_fill_from_document() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT d.origin, d.audience INTO NEW.origin, NEW.audience FROM kb.documents d WHERE d.id = NEW.document_id;
  RETURN NEW;
END $$;
CREATE TRIGGER chunks_fill_from_document BEFORE INSERT OR UPDATE OF document_id ON kb.chunks
  FOR EACH ROW EXECUTE FUNCTION kb.chunks_fill_from_document();

-- 文件改了來源或對象：同步到它的段落
CREATE FUNCTION kb.documents_sync_chunks() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE kb.chunks SET origin = NEW.origin, audience = NEW.audience WHERE document_id = NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER documents_sync_chunks AFTER UPDATE OF origin, audience ON kb.documents
  FOR EACH ROW WHEN (OLD.origin IS DISTINCT FROM NEW.origin OR OLD.audience IS DISTINCT FROM NEW.audience)
  EXECUTE FUNCTION kb.documents_sync_chunks();

CREATE INDEX ix_kb_chunks_embedding_hnsw ON kb.chunks USING hnsw (embedding vector_cosine_ops);
-- 新欄位要有統計資料，查詢規劃才知道依來源篩選後還有多少段、會選用向量索引（沒有時會誤判成逐段掃描）
ANALYZE kb.chunks;

-- migrate:down
DROP INDEX kb.ix_kb_chunks_embedding_hnsw;
DROP TRIGGER documents_sync_chunks ON kb.documents;
DROP FUNCTION kb.documents_sync_chunks();
DROP TRIGGER chunks_fill_from_document ON kb.chunks;
DROP FUNCTION kb.chunks_fill_from_document();
ALTER TABLE kb.chunks DROP COLUMN audience, DROP COLUMN origin;
