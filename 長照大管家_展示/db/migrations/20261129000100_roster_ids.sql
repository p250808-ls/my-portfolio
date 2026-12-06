-- 照管名冊匯入比對、未加 LINE 的個案（2026-11-29 使用者要求）
--   照管系統匯出的名冊（姓名、主責個管師、出生日期、身分證字號）匯入後比對，有不同以名冊為準。
--   未加 LINE 的長者（家屬不願加或不會用）也是正式個案：line_user_id 留空，追蹤工作照做，只是不能傳 LINE。
--   身分證字號：id_enc 是加密後的內容（AES-GCM，金鑰只在 core 的 ID_SECRET_KEY），id_hash 是比對用的 HMAC，
--   id_mask 是畫面上顯示的遮蔽字（例：A1******89）。資料庫裡沒有明文。

-- migrate:up
ALTER TABLE app.cases ALTER COLUMN line_user_id DROP NOT NULL;
ALTER TABLE app.cases
  ADD COLUMN id_enc     text,
  ADD COLUMN id_hash    text,
  ADD COLUMN id_mask    text NOT NULL DEFAULT '',
  ADD COLUMN roster_at  timestamptz;          -- 最後一次由照管名冊確認（新增或更新）的時間
CREATE INDEX ix_cases_id_hash ON app.cases (id_hash) WHERE id_hash IS NOT NULL;

-- migrate:down
DROP INDEX app.ix_cases_id_hash;
ALTER TABLE app.cases
  DROP COLUMN id_enc,
  DROP COLUMN id_hash,
  DROP COLUMN id_mask,
  DROP COLUMN roster_at;
ALTER TABLE app.cases ALTER COLUMN line_user_id SET NOT NULL;
