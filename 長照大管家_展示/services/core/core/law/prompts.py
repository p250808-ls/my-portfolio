"""法規查詢的提示詞、工具定義與常數。

展示版：提示詞內容已換成範例，實際內容不公開。要調整回答方式時，先用 eval/ 的新舊比對確認沒有退步，再同步更新測試。
"""
import re

from ..care import TOOLS as CARE_TOOLS

BOT_TOOLS = CARE_TOOLS + [
    {"type": "function", "name": "ask_knowledge_base",
     "description": "查詢長照法規知識庫（長照服務法、給付辦法、長照 2.0/3.0 計畫、A 單位手冊、聯繫會議問答等），"
                    "用於資格、申請流程、服務內容、規定與函釋等問題。回傳相關的文件段落與出處（文件名稱 第 N 頁）。",
     "parameters": {"type": "object", "properties": {
         "question": {"type": "string", "description": "完整、獨立可理解的問題（把代名詞換成具體名稱）"}},
         "required": ["question"], "additionalProperties": False}},
    {"type": "function", "name": "search_keyword",
     "description": "在知識庫原文中找特定名稱或字串，回傳含有這些字的那一行與出處。用於：某家醫院、機構、A 單位、據點"
                    "是否在名單上（例如出院準備銜接長照的各縣市核定醫院名單）、某個碼別或公文字號出現在哪裡。"
                    "語意性的問題（資格、流程、規定）用 ask_knowledge_base。",
     "parameters": {"type": "object", "properties": {
         "keywords": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 3,
                      "description": "要同時出現的字串，盡量短而有辨識度，例如 [\"林口長庚\"]、[\"亞東\"]、[\"BA07\"]；"
                                     "不要放「醫院」「長照」這類到處都有的字"}},
         "required": ["keywords"], "additionalProperties": False}},
    {"type": "function", "name": "remember_user_info",
     "description": "記住使用者的居住地、長照需要等級與身分別，下次試算不必重問。只有在使用者明確同意記住後才能呼叫。",
     "parameters": {"type": "object", "properties": {
         "county": {"type": ["string", "null"]}, "district": {"type": ["string", "null"]},
         "level": {"type": ["integer", "null"], "description": "長照需要等級 2~8"},
         "identity": {"type": ["integer", "null"], "description": "1 低收/中低收、2 中低老人津貼或身障補助、3 一般戶"}},
         "required": ["county", "district", "level", "identity"], "additionalProperties": False}},
    {"type": "function", "name": "request_location",
     "description": "在回覆附上 LINE「傳送位置」按鈕，請使用者分享位置以判斷交通分區。只在需要地點、且使用者沒說也沒記住時使用。",
     "parameters": {"type": "object", "properties": {}, "required": [], "additionalProperties": False}},
]


LAW_REWRITE_PROMPT = """（展示版：實際提示詞不公開）把使用者的法規問題改寫成一句完整、可以單獨理解的問題，去掉個人資料，只輸出改寫後的問題。"""
LAW_TYPE_WORDS = ("居家", "社區", "住宿", "機構", "日間", "夜間", "交通", "輔具", "無障礙", "失智", "原住民", "身障",
                  "身心障礙", "低收", "中低收", "外籍", "喘息", "營養", "專業服務", "照顧服務", "家庭醫師", "出院準備")
LAW_FULL_REF = re.compile(r"第\s*[一二三四五六七八九十\d]+\s*[點項條]|剛剛|剛才|上面|前面[說提講]|你說")

# 舊系統 line_bot.py 的原文（tests/test_law_parity.py 檢查一字不差）。2026-11-29 起回答改用下面的 LAW_NOTE_V4。
LAW_NOTE = """

（展示版：實際提示詞不公開）提問者是個案管理師，請用專業用語回答並附出處。"""

# 個管師法規查詢的回答規則（2026-11-29 使用者實測後同意不沿用舊系統 LAW_NOTE，見 docs/16「法規查詢回答調整」）：
#   V2：先一兩句直接回答、只寫相關重點、300 字 → 「第一次都是法規式的回覆，不熟悉的人看不懂，都要再追問」。
#   V3：白話說明在前、「【法規依據】」在下 → 「還是太瑣碎；我的問題是要解決我的疑問，不是想要查法規依據」。
#   V4：像資深個管師當面說明（口語、直接解決疑問、250 字內、「有哪些」只列 3～5 項），答案不寫法規與出處；
#       出處由程式拿掉（text.strip_citations），改列在答案下方可點開的「參考資料」。問「依據、出處、哪一條」時才列規定與出處。
# 追問只是要求「說清楚一點、看不懂、白話」時，改寫前一題的答案、不重新查詢（engine 另外會帶上前面的問答）。
# 舊答案（V3）裡的「【法規依據】」：前端（apps/web/src/law/logic.ts 的 splitBasis）照樣分兩段顯示。
LAW_BASIS_MARK = "【法規依據】"
# 問的是依據、出處：這時答案保留規定與出處（不拿掉）
LAW_ASK_BASIS = re.compile(r"依據|法源|出處|哪一?條|哪條|規定在哪|條文")
LAW_NOTE_V4 = """

（展示版：實際提示詞不公開）提問者是個案管理師，請用口語直接回答疑問，內容要根據 ask_knowledge_base 查到的資料。"""

# 回答規則的版本：接在知識庫版本後面一起存進 law_queries.kb_ver。規則改了，舊規則寫的答案就不再當相似問題推薦
# （2026-11-29 第一次改回答規則時，使用者追問被推薦了改版前那篇瑣碎的答案）。之後再改回答規則時要換版本。
LAW_ANSWER_VER = "v4"

# 追問只是要求把前一題講清楚、講白話（2026-11-29）：用原問題＋前面的問答，讓模型改寫前一題的答案、不重新查詢。
LAW_REEXPLAIN = re.compile(r"看不懂|不懂|聽不懂|說清楚|講清楚|說明清楚|解釋清楚|白話|淺顯|簡單(說|講|一點)|再說明|解釋一下")

# 新系統新增（2026-11-28，docs/16）：知識庫加入衛福部主管的社福、醫療法規後，個管師法規查詢的範圍說明。
# 和舊系統一字不差的 LAW_NOTE 分開放，回答時接在 LAW_NOTE 後面。
LAW_SCOPE_NOTE = """
・（展示版：實際提示詞不公開）查詢範圍包含長照、醫療、社會福利法規。"""

SYSTEM_PROMPT = """你是「長照小幫手」，透過 LINE 回答台灣長期照顧服務的問題。今天是 {today}。
（展示版：實際的回答規則不公開。）
法規問題呼叫 ask_knowledge_base；金額一律用工具計算，不可自己計算。
試算網頁：{calc_url}
已記住的使用者資料：{profile}
預設縣市：{default_area}"""
