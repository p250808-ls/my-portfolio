-- 知識庫新增兩個來源（2026-11-29，見 docs/16 階段 B、C、D）：
--   tycg_law＝桃園市法規查詢系統的社會類、衛生類法規（tools/kb_tycg_laws.py）
--   tycg_pdf＝桃園市政府衛生局長期照護網的衛生福利部函釋、A單位聯繫會議（tools/kb_tycg_pdf.py）
-- 只放寬 origin 允許的值，不改既有欄位與資料。

-- migrate:up
ALTER TABLE kb.documents DROP CONSTRAINT documents_origin_check;
ALTER TABLE kb.documents ADD CONSTRAINT documents_origin_check CHECK (origin IN ('old', 'moj', 'tycg_law', 'tycg_pdf'));

-- migrate:down
ALTER TABLE kb.documents DROP CONSTRAINT documents_origin_check;
ALTER TABLE kb.documents ADD CONSTRAINT documents_origin_check CHECK (origin IN ('old', 'moj'));
