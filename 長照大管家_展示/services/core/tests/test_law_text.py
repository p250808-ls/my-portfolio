"""新系統新增的文字處理（2026-11-29）：回答不寫出處，程式拿掉出處括號（core/law/text.py 的 strip_citations）。"""
from core.law.prompts import LAW_ASK_BASIS
from core.law.text import strip_citations


def test_strip_citations():
    s = ("可以繼續使用，由原照管中心轉介到臺北。（衛生福利部111年9月19日衛部顧字第1111962045號函 第1頁）\n"
         "・先通知原 A 單位（社區整合型服務中心(A)個案管理人員工作手冊 第 11 頁）。\n"
         "・輪椅最低使用年限 3 年（長期照顧服務申請及給付辦法 第 20 條；同辦法修正條文 第38～39頁）\n\n\n"
         "參考資料：衛生福利部111年9月19日函第1頁")
    assert strip_citations(s) == ("可以繼續使用，由原照管中心轉介到臺北。\n"
                                  "・先通知原 A 單位。\n"
                                  "・輪椅最低使用年限 3 年")


def test_strip_citations_keeps_ordinary_parentheses():
    s = "照管中心（負責安排長照評估的單位）會派人到家（約 1～2 週）。智慧輔具有 5 類（移動、移位等）。"
    assert strip_citations(s) == s


def test_ask_basis():
    assert all(LAW_ASK_BASIS.search(q) for q in ("那依據是什麼？", "出處在哪", "是哪一條規定", "法源依據"))
    assert not any(LAW_ASK_BASIS.search(q) for q in ("需要輪椅要怎麼辦？", "可以跟醫院租借嗎？"))
