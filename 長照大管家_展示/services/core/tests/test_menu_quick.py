"""提示字卡下方的快速按鈕（2026-11-28 使用者要求）：民眾三個＝民眾版圖文選單；個管師六個＝個管師版圖文選單（第二顆「管理平台」＝圖文選單的「個案對話」格，打開後台個案頁）；
「家訪紀錄」（新名稱）和舊的「訪視時間」都回歷年訪視字卡。"""
import json

from core.care import CareDB
from core.linebot.bot import Bot
from core.linebot.client import LineClient, LineConfig
from core.linebot.store import Store

from test_calc_share import ev  # noqa: F401  共用事件格式

CFG = LineConfig(secret="s", token="t", liff_id="1234-abcd", dry_run=True)


def test_quick_buttons():
    line = LineClient(CFG)
    fam = line.menu_quick("family")["items"]
    assert [(x["action"]["label"], x["action"]["type"]) for x in fam] == [("費用試算", "uri"), ("問題詢問", "uri"), ("家訪紀錄", "message")]
    assert fam[1]["action"]["uri"].endswith("/ask") and fam[2]["action"]["text"] == "家訪紀錄"
    staff = line.menu_quick("staff")["items"]
    assert [x["action"]["label"] for x in staff] == ["今日待辦", "管理平台", "行事曆", "費用試算", "法規查詢", "通訊錄"]
    assert [x["action"]["uri"] for x in staff] == [
        "https://liff.line.me/1234-abcd/schedule?pane=work", "https://your-firebase-project.web.app/?openExternalBrowser=1#cases",
        "https://liff.line.me/1234-abcd/schedule", "https://liff.line.me/1234-abcd",
        "https://liff.line.me/1234-abcd/law", "https://liff.line.me/1234-abcd/contacts"]


def test_record_word_replies_visits(app_pool):
    with app_pool.connection() as c:
        c.execute("TRUNCATE bot.history, bot.profiles")
        c.execute("TRUNCATE app.messages, app.appointments RESTART IDENTITY CASCADE")
        c.execute("TRUNCATE app.cases, app.staff CASCADE")
        c.execute("DELETE FROM app.settings")
    line = LineClient(CFG)
    bot = Bot(Store(app_pool), CareDB(app_pool), line)
    uid = "U" + "c" * 32
    for n, word in enumerate(("家訪紀錄", "訪視時間"), 1):
        line.sent.clear()
        bot.handle(ev(uid, word, 100 + n))
        assert "目前沒有已確認的訪視紀錄" in json.dumps(line.sent, ensure_ascii=False), word


def test_text_fallback_keeps_menu():
    """Flex 被拒時的純文字備援也要帶快速按鈕（之前是 staticmethod 用到 self，會出錯）。"""
    msgs = LineClient(CFG).text_messages({"text": "提示", "menu": "family"})
    assert [i["action"]["label"] for i in msgs[-1]["quickReply"]["items"]] == ["費用試算", "問題詢問", "家訪紀錄"]
