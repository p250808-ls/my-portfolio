-- 知識庫擴大到衛福部主管的社福、長照、醫療法規（2026-11-28，見 docs/16）
-- 不改既有欄位，只新增：
--   origin：資料來源。old＝舊專案 output/（tools/kb_import.py），moj＝全國法規資料庫公開資料（tools/kb_laws.py）。
--           兩支匯入工具各自只管自己來源的文件（重跑舊文件匯入不會刪掉法規，反之亦然）。
--   audience：誰查得到。public＝民眾與個管師都可以；staff＝只有管理平台允許的身分（個管師、管理員）。
--           既有文件＝public；新增的法規＝staff。民眾版 LINE 目前不查知識庫，日後若要查只能查 public。

-- migrate:up
ALTER TABLE kb.documents ADD COLUMN origin text NOT NULL DEFAULT 'old' CHECK (origin IN ('old', 'moj'));
ALTER TABLE kb.documents ADD COLUMN audience text NOT NULL DEFAULT 'public' CHECK (audience IN ('public', 'staff'));
CREATE INDEX ix_kb_documents_origin ON kb.documents (origin);

-- migrate:down
DROP INDEX kb.ix_kb_documents_origin;
ALTER TABLE kb.documents DROP COLUMN audience;
ALTER TABLE kb.documents DROP COLUMN origin;
