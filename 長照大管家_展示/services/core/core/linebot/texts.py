"""LINE Bot 的固定回覆文字與「【長照試算結果】」解析。

**原樣擷取自舊專案 line_bot.py**（2026-11-25 版，commit c632b35）；tests/test_linebot_parity.py 檢查和舊版相同。
"""
import re

FALLBACK = "系統暫時忙碌，請稍後再試一次。急需協助請撥長照專線 1966。"
CLEAR_WORDS = ("清除我的資料", "刪除我的資料", "忘記我")
HELP_TEXT = ("您好，我是長照小幫手。\n"
             "・有問題請點下方選單「問題詢問」留言，個管師會在上班時間回覆您。\n"
             "・「費用試算」可以算每月大約要自付多少；「家訪紀錄」可以查看歷年訪視紀錄。\n"
             "・直接在聊天室打字也會轉給個管師。\n\n"
             "輸入「清除我的資料」可刪除記住的資訊。")
# 民眾在聊天室直接打字：不查法規，訊息已轉給個管師；一天只提示一次
FAMILY_HINT = ("已收到您的訊息，會轉給負責的個管師，上班時間會盡快回覆您。\n\n"
               "也可以點下方選單「問題詢問」留言；費用試算、家訪紀錄也都在選單裡。")
# 個管師在聊天室打字：聊天室不做法規查詢，請改用圖文選單或後台的「法規查詢」（附按鈕）
STAFF_CHAT_HINT = ("聊天室只用來和個案溝通，不提供法規查詢等功能；其他功能請使用下方圖文選單或是「⚖️ 法規查詢」頁籤。\n\n"
                   "「⚖️ 法規查詢」在手機圖文選單和電腦後台都有，會比對機構裡問過的相似問題、可以追問，查詢紀錄手機與後台共用。")
HELP_WORDS = ("說明", "help", "?", "？", "使用說明")

# ---- 以下是新系統新增（不是舊系統的文字）----
# 試算網頁按「確認」：聊天室只傳這一行短句，明細只在機器人的字卡裡（2026-11-27 使用者要求，避免文字和字卡重複）
CALC_SHARE_RE = re.compile(r"^📊 我的試算結果（([A-Z2-9]{6})）$")
CALC_SHARE_FMT = "📊 我的試算結果（{code}）"
CALC_SHARE_MISSING = "找不到這次的試算結果（可能已超過 1 天）。請重新開啟選單的「費用試算」，按「確認」再傳一次。"
CALC_NO_ITEMS = "這次試算沒有加入服務項目，所以沒有費用明細。請在「費用試算」加入服務或輔具後，再按「確認」。"


def parse_calc_summary(text: str):
    """解析試算網頁傳來的「【長照試算結果】」文字（格式見 calc.html 的 summaryText）。"""
    m = re.search(r"長照等級第\s*(\d)\s*級", text)
    if not m:
        return None
    ident = re.search(r"第([一二三])類", text)
    loc = re.search(r"居住地：([一-鿿]{2}[縣市])([一-鿿]*)", text)
    group = re.search(r"輔具組別：第([一二])組", text)
    items, ef_items = [], []
    for line in text.splitlines():
        line = line.strip()
        e = re.match(r"^・([EF][A-Z]\d{2})\b.*?×\s*(\d+)（(購置|租賃\s*(\d+)\s*個月)）", line)
        if e:
            rent = e.group(3).startswith("租賃")
            ef_items.append({"code": e.group(1), "qty": int(e.group(2)), "mode": "rent" if rent else "buy",
                             "months": int(e.group(4)) if rent else None, "actual_price": None})
            continue
        s = re.match(r"^・([A-Z]{2}\d{2}[a-z0-9]*)\b.*?×\s*(\d+)\s*次", line)
        if s:
            items.append({"code": s.group(1), "times": int(s.group(2))})
    return {"level": int(m.group(1)), "identity": {"一": 1, "二": 2, "三": 3}[ident.group(1)] if ident else 3,
            "foreign": "聘僱外籍看護" in text, "county": loc.group(1) if loc else "",
            "district": loc.group(2) if loc else "", "remote": "原民區或離島" in text, "items": items,
            "ef_group": {"一": 1, "二": 2}[group.group(1)] if group else None, "ef_items": ef_items}
