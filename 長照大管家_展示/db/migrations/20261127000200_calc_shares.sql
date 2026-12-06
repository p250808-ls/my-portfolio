-- 費用試算「確認」：試算網頁先把試算條件暫存在這裡，聊天室只傳一行短句（「📊 我的試算結果（編號）」），
-- 機器人收到後用編號取回條件、回明細字卡。使用者只存 HMAC 雜湊（同 bot.profiles）；超過 1 天的會被清掉。

-- migrate:up
CREATE TABLE bot.calc_shares (
  code        text PRIMARY KEY,
  user_hash   text NOT NULL,
  summary     text NOT NULL CHECK (length(summary) <= 5000),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_calc_shares_time ON bot.calc_shares (created_at);

-- migrate:down
DROP TABLE bot.calc_shares;
