"""LINE 對話邏輯（移植自舊專案 line_bot.py 的 Bot.answer／answer_family／answer_calc_summary／answer_location
與 create_app 裡的 handle()、crm_record_in()、crm_record_bot()，規則與回覆完全照舊）。

2026-11-21 起聊天室不做 LLM 法規問答：民眾打字一律轉給個管師（每天提示一次）；個管師打字回「請用法規查詢」。
機器人只處理固定指令、試算結果重算（不經過模型）、位置記憶、訪視時間字卡。
"""
import hashlib
import hmac
import logging
import re
import threading
import time
from collections.abc import Callable

from ..care import CareDB
from ..law.text import describe_profile
from . import flex
from .client import LineClient
from .store import Store
from .texts import (CALC_NO_ITEMS, CALC_SHARE_MISSING, CALC_SHARE_RE, CLEAR_WORDS, FAMILY_HINT, HELP_TEXT, HELP_WORDS,
                    STAFF_CHAT_HINT, parse_calc_summary)

log = logging.getLogger("core.linebot")

# 個案傳來的圖片／檔案：回傳存放位置（Firebase Storage 物件路徑）或 None。由 main 注入，沒設定時不存檔。
SaveContent = Callable[[int, dict], str | None]


def is_family_command(text: str) -> bool:
    t = (text or "").strip()
    return (t in CLEAR_WORDS or t in ("我的資料", "查看我的資料") or t.lower() in HELP_WORDS
            or t.startswith("【長照試算結果】"))


class Bot:
    def __init__(self, store: Store, care: CareDB, line: LineClient, save_content: SaveContent | None = None):
        self.store = store
        self.care = care
        self.line = line
        self.save_content = save_content
        self.salt = (line.cfg.secret or "local-test").encode()
        self._locks: dict[str, threading.Lock] = {}
        self._guard = threading.Lock()

    def user_key(self, line_user_id: str) -> str:
        return hmac.new(self.salt, line_user_id.encode(), hashlib.sha256).hexdigest()[:32]

    def lock_for(self, user: str) -> threading.Lock:
        with self._guard:
            return self._locks.setdefault(user, threading.Lock())

    # ---------- 回答（只有固定指令；不經過語言模型） ----------
    def answer(self, user: str, text: str) -> dict:
        text = text.strip()
        if text in CLEAR_WORDS:
            self.store.clear(user)
            return {"text": "已刪除我記住的您的資料與對話紀錄。", "ask_location": False, "tools": [], "plain": True}
        if text in ("我的資料", "查看我的資料"):
            return {"text": "目前記住的資料：" + describe_profile(self.store.profile(user)) +
                            "\n輸入「清除我的資料」可全部刪除。", "ask_location": False, "tools": [], "plain": True}
        if text.lower() in HELP_WORDS:
            return {"text": HELP_TEXT, "ask_location": False, "tools": [], "help": True}
        if text.startswith("【長照試算結果】"):
            r = self.answer_calc_summary(user, text)
            if r:
                return r
        # 舊系統這裡會交給語言模型回答；2026-11-21 起聊天室不做法規問答，只會走到上面的指令
        return {"text": FAMILY_HINT, "tools": [], "menu": "family"}

    def answer_family(self, user: str, text: str):
        """民眾在聊天室打字：只處理指令（說明、我的資料、清除資料、試算結果），其餘回傳 None（轉給個管師）。"""
        t = text.strip()
        if t in CLEAR_WORDS or t in ("我的資料", "查看我的資料") or t.lower() in HELP_WORDS:
            return self.answer(user, t)
        if t.startswith("【長照試算結果】"):
            return self.answer_calc_summary(user, t)
        return None

    def answer_calc_summary(self, user: str, text: str):
        """試算網頁「傳到聊天室」的訊息 → 解析條件、重算，回傳明細卡片（不經過語言模型）。"""
        args = parse_calc_summary(text)
        if not args:
            return None
        res = self.care.calculate(**args)
        cards, said = [], []
        care, assist = res.get("care"), res.get("assist")
        if care and not care.get("error") and care.get("summary"):
            cards.append(("estimate_cost", {**care, "transport": res.get("transport")}))
            said += [f"{s['item']}自付 {s['user_pay']:,} 元／{s['period']}" for s in care["summary"]]
        if assist and not assist.get("error") and assist.get("lines"):
            cards.append(("estimate_assistive", assist))
            said.append(f"輔具及居家無障礙三年內自付 {assist['user_pay_total']:,} 元")
        if not cards:
            return None
        reply = "以上是這次試算的明細。\n想進一步了解服務內容、怎麼申請，或比較其他方案，都可以直接問我。"
        self.store.add_history(user, "user", text)
        self.store.add_history(user, "assistant", "已顯示試算明細卡片：" + "；".join(said))
        return {"text": reply, "ask_location": False, "tools": [c[0] for c in cards], "cards": cards}

    def answer_location(self, user: str, address: str) -> dict:
        """使用者傳送位置：從地址取出縣市與鄉鎮市區記下來（民眾版不接著查法規）。"""
        addr = (address or "").replace("台", "臺")
        m = re.search(r"([一-鿿]{2}[縣市])([一-鿿]{1,3}?[鄉鎮市區])", addr)
        if not m:
            return {"text": "抱歉，無法從位置判斷縣市，請直接輸入縣市與鄉鎮市區，例如「新北市烏來區」。",
                    "ask_location": False, "tools": []}
        county, district = m.group(1), m.group(2)
        self.store.save_profile(user, county=county, district=district)
        zone = self.care.zone_of(county, district)
        z = f"（交通分區：{zone['zone_name']}）" if "zone" in zone else ""
        return {"text": f"已記住居住地：{county}{district}{z}。費用試算會用這個地區計算交通接送。\n"
                        "輸入「清除我的資料」可刪除。", "plain": True, "tools": []}

    # ---------- 記錄進後台 ----------
    def record_in(self, ev: dict, uid: str, token: str | None):
        if not uid or ev.get("source", {}).get("type") != "user":
            return None
        try:
            et = ev["type"]
            if et == "unfollow":
                cid = self.store.upsert_case(uid, followed=False)
                self.store.add_message(cid, "system", "event", "封鎖或刪除了官方帳號")
                return cid
            if et not in ("follow", "message"):
                return None
            prof = {}
            if self.store.case_needs_profile(uid) or et == "follow":
                try:
                    prof = self.line.profile(uid)
                except Exception as e:
                    log.info("取得個案暱稱失敗：%s", e)
            cid = self.store.upsert_case(uid, prof.get("displayName", ""), prof.get("pictureUrl", ""),
                                         followed=True if et == "follow" else None)
            if et == "follow":
                self.store.add_message(cid, "system", "event", "加入好友")
            else:
                m = ev["message"]
                kind, text = m["type"], ""
                if kind == "text":
                    text = m.get("text", "")
                elif kind == "location":
                    text = m.get("address") or m.get("title") or ""
                elif kind == "file":
                    text = m.get("fileName", "")
                elif kind == "sticker":
                    text = str(m.get("stickerId", ""))   # 只存貼圖編號，後台用 LINE 貼圖網址顯示
                obj = None
                if kind in ("image", "file", "video", "audio") and self.save_content:
                    try:
                        obj = self.save_content(cid, m)
                    except Exception:
                        log.exception("儲存個案檔案失敗")
                self.store.add_message(cid, "in", kind, text, file_object=obj, line_message_id=m.get("id"),
                                       reply_token=token, read_token=m.get("markAsReadToken"))
            return cid
        except Exception:
            log.exception("記錄個案訊息失敗")
            return None

    def record_bot(self, case_id, result: dict, delivery: str) -> None:
        if not case_id:
            return
        try:
            self.store.mark_reply_token_used(case_id)
            text = result.get("text", "")
            cards = result.get("cards") or []
            if cards:
                text = f"[附 {len(cards)} 張試算明細卡]\n" + text
            if result.get("help"):
                text = "[使用說明卡]"
            # 機器人回答不標「已讀」：已讀只代表個管師真的看過（在後台打開對話時才標）
            self.store.add_message(case_id, "bot", "text", text, delivery=delivery or None)
        except Exception:
            log.exception("記錄機器人回覆失敗")

    def bot_replies(self) -> bool:
        try:
            return self.store.bot_should_reply()
        except Exception:
            log.exception("讀取回覆模式失敗，預設由機器人回覆")
            return True

    # ---------- 一個事件 ----------
    def calc_share(self, ev: dict, uid: str, user: str):
        """短句「📊 我的試算結果（編號）」→ (把文字換成完整試算條件的事件, 有沒有找到)；不是短句回傳 None。
        後台對話紀錄存的是完整條件，個管師看得到明細。"""
        msg = ev.get("message") or {}
        if ev.get("type") != "message" or msg.get("type") != "text":
            return None
        m = CALC_SHARE_RE.match(msg.get("text", "").strip())
        if not m or not uid:
            return None
        try:
            summary = self.store.calc_share_get(user, m.group(1))
        except Exception:
            log.exception("讀取試算暫存失敗")
            summary = None
        if not summary:
            return ev, False
        return {**ev, "message": {**msg, "text": summary}}, True

    def handle(self, ev: dict) -> None:
        uid = ev.get("source", {}).get("userId", "")
        token = ev.get("replyToken")
        user = self.user_key(uid or "anonymous")
        t0 = time.time()
        with self.lock_for(user):             # 同一個人的訊息依序處理
            share = self.calc_share(ev, uid, user)
            if share is not None:
                ev = share[0]
            case_id = self.record_in(ev, uid, token)
            msg = ev.get("message") or {}
            if share is not None:
                # 試算網頁按「確認」傳來的短句：回明細字卡（和「訪視時間」一樣，不分上班時間都回覆）
                found = share[1]
                if not found:
                    result = {"text": CALC_SHARE_MISSING}
                else:
                    result = self.answer_calc_summary(user, msg.get("text", "")) or {"text": CALC_NO_ITEMS}
                log.info("user=%s 試算確認 tools=%s", user[:8], result.get("tools", []))
                if token:
                    self.record_bot(case_id, result, self.line.reply(token, uid, result))
                return
            if (ev["type"] == "message" and msg.get("type") == "text" and case_id
                    and msg.get("text", "").strip() in flex.VISIT_WORDS):
                # 民眾選單「家訪紀錄」（舊版「訪視時間」也接受）：查資料庫回覆歷年訪視字卡（不經過模型；上班時間也照樣回覆）
                try:
                    rows, total = self.store.visit_history(case_id)
                    lines = [f"・{a['starts_at'][:10].replace('-', '/')} {a['starts_at'][11:16]}　{a['place'] or ''}　"
                             f"{a['status_label']}".rstrip() for a in rows]
                    result = {"visits": (rows, total), "tools": ["visit_history"], "plain": True,
                              "text": (f"歷年訪視時間（共 {total} 筆" + (f"，列出最近 {len(rows)} 筆）\n" if total > len(rows) else "）\n")
                                       + "\n".join(lines)) if rows else "目前沒有已確認的訪視紀錄。"}
                except Exception:
                    log.exception("讀取訪視紀錄失敗")
                    result = {"text": "暫時查不到訪視紀錄，請稍後再試，或直接留言給我們。"}
                log.info("user=%s tools=%s %.1fs", user[:8], result.get("tools", []), time.time() - t0)
                if token:
                    self.record_bot(case_id, result, self.line.reply(token, uid, result))
                return
            # 綁定 LINE 的個管師：聊天室不做法規查詢，回提示＋「法規查詢」按鈕（指令照常）
            staff = None
            if uid and ev["type"] == "message":
                try:
                    staff = self.store.staff_by_line_user(uid)
                except Exception:
                    log.exception("查詢個管師綁定失敗")
            if staff and msg.get("type") == "text":
                t = msg.get("text", "").strip()
                if is_family_command(t) and t.lower() not in HELP_WORDS:
                    result = self.answer(user, t)        # 我的資料、清除資料、試算結果
                else:
                    law_url = self.line.cfg.law_url
                    # 2026-11-27 起改成字卡（使用者要求；舊系統是純文字）
                    # 下方快速按鈕＝個管師版圖文選單的功能（LINE 不能替使用者打開圖文選單）
                    result = {"text": STAFF_CHAT_HINT, "menu": "staff",
                              "quick_uri": ("⚖️ 法規查詢", law_url) if law_url else None}
                log.info("staff=%s 聊天室打字，提示改用法規查詢", staff["id"])
                if token:
                    self.record_bot(case_id, result, self.line.reply(token, uid, result))
                return
            # 民眾在聊天室打字：不查法規（訊息已存進後台給個管師），一天提示一次改用選單
            if ev["type"] == "message" and msg.get("type") == "text" and not staff:
                if not is_family_command(msg.get("text", "")):
                    if token and case_id and not self.store.hinted_today(case_id, FAMILY_HINT[:12]):
                        result = {"text": FAMILY_HINT, "menu": "family"}   # 2026-11-27 起改成字卡＋選單按鈕（舊系統是純文字）
                        self.record_bot(case_id, result, self.line.reply(token, uid, result))
                    log.info("user=%s 民眾留言，轉給個管師", user[:8])
                    return
            if ev["type"] == "message" and not self.bot_replies():
                # 上班時間（或設定為只記錄）：機器人不回覆，回覆憑證留給個管師在後台使用
                log.info("user=%s 只記錄（上班時間）", user[:8])
                return
            try:
                if ev["type"] == "follow":
                    result = {"text": HELP_TEXT, "help": True}
                elif ev["type"] == "message":
                    if msg["type"] == "sticker":
                        # 貼圖多半是「收到」「讚」：只記錄，不回覆，也不標已讀
                        log.info("user=%s 貼圖不回覆", user[:8])
                        return
                    if uid:
                        self.line.loading(uid)
                    if msg["type"] == "text":
                        result = self.answer_family(user, msg["text"]) or {"text": FAMILY_HINT, "menu": "family"}
                    elif msg["type"] == "location":
                        result = self.answer_location(user, msg.get("address", ""))
                    else:
                        result = {"text": "目前只能看懂文字訊息和位置，請用文字輸入您的問題。"}
                else:
                    return
            except Exception:
                log.exception("處理訊息失敗")
                result = {"text": "系統暫時忙碌，請稍後再試一次。急需協助請撥長照專線 1966。"}
            log.info("user=%s tools=%s %.1fs", user[:8], result.get("tools", []), time.time() - t0)
            if token:
                self.record_bot(case_id, result, self.line.reply(token, uid, result))
