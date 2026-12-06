-- 個案流程進度圖（docs/18，2026-12-02 使用者要求）：日期自動帶入，也可以手動修改。
-- 有原始欄位的步驟（派案日、送出日、生效日、各項派案日、出院日、完成日）直接改原欄位，不存這裡；
-- 這裡只存沒有原始欄位的步驟手動填的日期（約家訪、撰寫計畫、等待照專、電話聯繫）。
-- track：流程的識別（new_case:<流程 id>、discharge:<流程 id>、home:<起算日>、review:<起算日>）；step：步驟代號。

-- migrate:up
CREATE TABLE app.progress_dates (
  case_id     bigint NOT NULL REFERENCES app.cases (id),
  track       text NOT NULL CHECK (length(track) BETWEEN 1 AND 40),
  step        text NOT NULL CHECK (length(step) BETWEEN 1 AND 20),
  on_date     date NOT NULL,
  staff_id    bigint REFERENCES app.staff (id),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (case_id, track, step)
);

-- migrate:down
DROP TABLE app.progress_dates;
