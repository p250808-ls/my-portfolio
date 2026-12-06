-- 加一組用 text-embedding-3-large 算的向量（2026-11-25：小模型的檢索比舊系統差，見 docs/06）
-- 不改既有欄位：原本的 embedding（3-small，1536 維）保留，core 用 KB_EMBED_MODEL 決定查哪一欄。
-- 用一般的 vector(3072)（約 67 MB，仍在 Supabase 免費 500 MB 內）；不用 halfvec，舊版 pgvector 也能搬。
-- 不建索引（pgvector 的 HNSW 最多 2000 維）；5,500 段全表精確搜尋即可。

-- migrate:up
ALTER TABLE kb.chunks ADD COLUMN embedding_large vector(3072);
ALTER TABLE kb.chunks ADD COLUMN embed_model_large text;

-- migrate:down
ALTER TABLE kb.chunks DROP COLUMN embed_model_large;
ALTER TABLE kb.chunks DROP COLUMN embedding_large;
