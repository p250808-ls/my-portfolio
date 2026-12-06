"""費用試算「確認」（2026-11-27 使用者要求的改動）：試算條件暫存 → 聊天室只傳一行短句 → 機器人回明細字卡；
後台對話紀錄存完整的試算條件；別人的編號、過期、沒有服務項目各有提示；不分上班時間都回覆。"""
import json

import pytest

from core.care import CareDB
from core.linebot.bot import Bot
from core.linebot.client import LineClient, LineConfig
from core.linebot.store import Store
from core.linebot.texts import CALC_NO_ITEMS, CALC_SHARE_FMT, CALC_SHARE_MISSING, CALC_SHARE_RE

A, B = "U" + "a" * 32, "U" + "b" * 32
FULL = ("【長照試算結果】\n長照等級第 5 級｜第三類（一般戶）\n居住地：桃園市桃園區\n"
        "・BA01 基本身體清潔 × 8 次／月\n照顧及專業服務：試算 2,080 元\n試算僅供參考，實際以照管專員核定為準。")
EMPTY = "【長照試算結果】\n長照等級第 7 級｜第二類（中低收入老人生活津貼或身障生活補助）\n居住地：桃園市"


@pytest.fixture()
def env(app_pool):
    with app_pool.connection() as c:
        c.execute("TRUNCATE bot.history, bot.profiles, bot.calc_shares")
        c.execute("TRUNCATE app.messages, app.appointments, app.law_queries, app.audit, app.work_snooze RESTART IDENTITY CASCADE")
        c.execute("TRUNCATE app.cases, app.staff CASCADE")      # 連同其他測試留下的計畫、流程等（不依賴執行順序）
        c.execute("DELETE FROM app.settings")
        c.execute("""INSERT INTO app.settings (key, value) VALUES ('bot_mode', '"record_only"')""")   # 只記錄也照樣回字卡
    line = LineClient(LineConfig(secret="s", token="t", liff_id="1234-abcd", dry_run=True))
    bot = Bot(Store(app_pool), CareDB(app_pool), line)
    return bot, line, app_pool


def ev(uid, text, n):
    return {"type": "message", "replyToken": f"r{n}", "webhookEventId": f"e{n}", "source": {"type": "user", "userId": uid},
            "message": {"type": "text", "id": f"m{n}", "text": text}}


def short(bot, uid, text):
    code = bot.store.calc_share_put(bot.user_key(uid), text)
    s = CALC_SHARE_FMT.format(code=code)
    assert CALC_SHARE_RE.match(s)
    return s


def test_short_line_replies_card_and_records_full_text(env):
    bot, line, pool = env
    bot.handle(ev(A, short(bot, A, FULL), 1))
    sent = json.dumps(line.sent, ensure_ascii=False)
    assert "長照費用試算結果" in sent and "以上是這次試算的明細" in sent
    with pool.connection() as c:
        rows = c.execute("SELECT direction, text FROM app.messages ORDER BY id").fetchall()
    assert rows[0] == {"direction": "in", "text": FULL}              # 後台看得到完整的試算條件
    assert rows[1]["direction"] == "bot" and rows[1]["text"].startswith("[附 1 張試算明細卡]")
    with pool.connection() as c:
        assert c.execute("SELECT count(*) AS n FROM bot.calc_shares WHERE user_hash = %s", (A,)).fetchone()["n"] == 0  # 只存雜湊


def test_wrong_user_expired_and_no_items(env):
    bot, line, pool = env
    s = short(bot, A, FULL)
    bot.handle(ev(B, s, 2))                                           # 別人的編號 → 當作找不到
    assert CALC_SHARE_MISSING in json.dumps(line.sent, ensure_ascii=False)
    line.sent.clear()
    with pool.connection() as c:
        c.execute("UPDATE bot.calc_shares SET created_at = now() - interval '25 hours'")
    bot.handle(ev(A, s, 3))                                           # 超過 1 天
    assert CALC_SHARE_MISSING in json.dumps(line.sent, ensure_ascii=False)
    line.sent.clear()
    bot.handle(ev(A, short(bot, A, EMPTY), 4))                        # 沒有服務項目
    out = json.dumps(line.sent, ensure_ascii=False)
    assert CALC_NO_ITEMS in out and '"type": "flex"' in out


def test_share_put_cleans_old_rows(env):
    bot, _, pool = env
    short(bot, A, FULL)
    with pool.connection() as c:
        c.execute("UPDATE bot.calc_shares SET created_at = now() - interval '2 days'")
    short(bot, A, FULL)
    with pool.connection() as c:
        assert c.execute("SELECT count(*) AS n FROM bot.calc_shares").fetchone()["n"] == 1
