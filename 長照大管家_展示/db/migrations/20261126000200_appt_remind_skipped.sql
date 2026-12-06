-- migrate:up
-- 舊系統的 remind*_sent 是文字：送出時間或 'skipped'（設定時已過送出時間、停機錯過超過 3 小時）。
-- 新系統 remind*_sent 是 timestamptz：「已處理」一律填時間，略過的另外標 remind*_skipped，
-- 所以「還沒處理」仍是 remind*_sent IS NULL（同舊系統）。
ALTER TABLE app.appointments
  ADD COLUMN remind1_skipped boolean NOT NULL DEFAULT false,
  ADD COLUMN remind2_skipped boolean NOT NULL DEFAULT false;

-- migrate:down
ALTER TABLE app.appointments DROP COLUMN remind1_skipped, DROP COLUMN remind2_skipped;
