-- 排程工作的執行狀態（docs/15 C4）：從 app.settings 分出來，app.settings 只放「設定」。
--   holiday_import：國定假日自動匯入的進度（年度、成功／失敗次數、最後一次時間）
--   retention_last：保存期限清理的最後一次結果
-- 後台「系統設定」畫面照舊看得到（core 讀這張表一起回傳）。

-- migrate:up
CREATE TABLE app.job_state (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO app.job_state (key, value)
  SELECT key, value FROM app.settings WHERE key IN ('holiday_import', 'retention_last');
DELETE FROM app.settings WHERE key IN ('holiday_import', 'retention_last');

-- migrate:down
INSERT INTO app.settings (key, value)
  SELECT key, value FROM app.job_state WHERE key IN ('holiday_import', 'retention_last')
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
DROP TABLE app.job_state;
