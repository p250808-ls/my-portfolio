-- 知識庫索引與關鍵字查詢再調整（2026-11-29，見 docs/16「檢索再調整」）：
--   1. 向量索引改成 halfvec（半精度）：索引約一半大小（正式知識庫 390 MB，免費額度 500 MB）。
--      pgvector 0.7 以上才有 halfvec；以下（本機測試用的 0.6）照舊建一般 vector 的索引。
--      core 依資料庫裡實際有哪個索引決定查詢寫法（core/kb/pg.py），排名用的分數仍用完整精度的向量計算。
--   2. kb.chunks 新增 kw：關鍵字查詢用的正規化文字（轉大寫、台→臺；法規條文前面加上出處「法規名稱 第 N 條」）。
--      原本每次查詢都要把每段重算一次（長照文件組約 200ms）。
--      不用 generated column：加入時會重寫整張表（含每段約 18KB 的向量），暫時多用約 300MB，會超過免費額度。
--      改成一般欄位＋觸發器；觸發器原本就在帶入 origin、audience，一起算。
--      法規來源（'moj','tycg_law'）要和 core/kb/pg.py 的 LAW_ORIGINS 相同（tests/test_kb_hybrid.py 會檢查）。
--   pg_trgm 不適用：關鍵字是兩個字一組，pg_trgm 要三個字以上才用得到索引（2026-11-29 在正式資料庫的交易裡實測後 rollback）。
--
-- 執行順序：先拿掉舊的向量索引再更新每一列（否則每列都要重寫進 HNSW 索引，非常慢），最後建新索引。
-- 執行期間（約 3 分鐘）知識庫的查詢會等待。

-- migrate:up
SET LOCAL statement_timeout = 0;
SET LOCAL maintenance_work_mem = '64MB';      -- Supabase 免費方案：128MB＋平行建索引會失敗（見 20261129000200）
SET LOCAL max_parallel_maintenance_workers = 0;

DROP INDEX kb.ix_kb_chunks_embedding_hnsw;

ALTER TABLE kb.chunks ADD COLUMN kw text;

-- 段落新增或修改時：從所屬文件帶入 origin、audience，並算關鍵字用的 kw
CREATE OR REPLACE FUNCTION kb.chunks_fill_from_document() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT d.origin, d.audience INTO NEW.origin, NEW.audience FROM kb.documents d WHERE d.id = NEW.document_id;
  NEW.kw := upper(translate(CASE WHEN NEW.origin IN ('moj', 'tycg_law') THEN NEW.source || ' ' || NEW.text
                                 ELSE NEW.text END, '台', '臺'));
  RETURN NEW;
END $$;
DROP TRIGGER chunks_fill_from_document ON kb.chunks;
CREATE TRIGGER chunks_fill_from_document BEFORE INSERT OR UPDATE ON kb.chunks
  FOR EACH ROW EXECUTE FUNCTION kb.chunks_fill_from_document();

-- 文件改了來源或對象：碰一下它的段落，由上面的觸發器重新帶入（kw 也一起重算）
CREATE OR REPLACE FUNCTION kb.documents_sync_chunks() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE kb.chunks SET origin = NEW.origin WHERE document_id = NEW.id;
  RETURN NEW;
END $$;

UPDATE kb.chunks SET kw = kw;                 -- 觸發器算出每一段的 kw
ALTER TABLE kb.chunks ALTER COLUMN kw SET NOT NULL;

DO $$
BEGIN
  IF (SELECT string_to_array(extversion, '.')::int[] FROM pg_extension WHERE extname = 'vector') >= ARRAY[0, 7] THEN
    CREATE INDEX ix_kb_chunks_embedding_half ON kb.chunks USING hnsw ((embedding::halfvec(1536)) halfvec_cosine_ops);
  ELSE
    CREATE INDEX ix_kb_chunks_embedding_hnsw ON kb.chunks USING hnsw (embedding vector_cosine_ops);
  END IF;
END $$;
ANALYZE kb.chunks;

-- migrate:down
SET LOCAL statement_timeout = 0;
SET LOCAL maintenance_work_mem = '64MB';
SET LOCAL max_parallel_maintenance_workers = 0;
DROP INDEX IF EXISTS kb.ix_kb_chunks_embedding_half;
DROP INDEX IF EXISTS kb.ix_kb_chunks_embedding_hnsw;
CREATE OR REPLACE FUNCTION kb.chunks_fill_from_document() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT d.origin, d.audience INTO NEW.origin, NEW.audience FROM kb.documents d WHERE d.id = NEW.document_id;
  RETURN NEW;
END $$;
DROP TRIGGER chunks_fill_from_document ON kb.chunks;
CREATE TRIGGER chunks_fill_from_document BEFORE INSERT OR UPDATE OF document_id ON kb.chunks
  FOR EACH ROW EXECUTE FUNCTION kb.chunks_fill_from_document();
CREATE OR REPLACE FUNCTION kb.documents_sync_chunks() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE kb.chunks SET origin = NEW.origin, audience = NEW.audience WHERE document_id = NEW.id;
  RETURN NEW;
END $$;
ALTER TABLE kb.chunks DROP COLUMN kw;
CREATE INDEX ix_kb_chunks_embedding_hnsw ON kb.chunks USING hnsw (embedding vector_cosine_ops);
ANALYZE kb.chunks;
