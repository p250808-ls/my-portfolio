-- 刪除人員（2026-11-29 使用者要求）：人員有稽核、記事、行程等紀錄指向它，不能真的刪掉那一列，
-- 改成「已刪除」：從人員清單移除、清掉 Email／登入綁定／LINE 綁定（Email 可以再拿來新增人員），姓名留著讓過去的紀錄看得懂是誰。

-- migrate:up
ALTER TABLE app.staff ADD COLUMN deleted_at timestamptz;

-- migrate:down
ALTER TABLE app.staff DROP COLUMN deleted_at;
