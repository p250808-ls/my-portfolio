"""LINE Messaging API（移植自舊專案 line_bot.Line，行為不變，HTTP 改用 httpx）。

dry_run＝True 時不呼叫 LINE，要送的內容記在 self.sent（新舊比對測試用）並寫進 log 的摘要。
"""
import hashlib
import logging
import os
import time
from dataclasses import dataclass

import httpx

from ..rules import STAFF_MENU_NAME
from . import flex

log = logging.getLogger("core.line")
LINE_API = "https://api.line.me/v2/bot"
LINE_DATA_API = "https://api-data.line.me/v2/bot"
# 後台網址（個管師提示字卡的「問題詢問」＝打開後台個案對話；2026-11-28 使用者要求）
WEB_URL = os.environ.get("WEB_URL", "https://your-firebase-project.web.app").rstrip("/")


@dataclass(frozen=True)
class LineConfig:
    secret: str
    token: str
    liff_id: str
    dry_run: bool

    @property
    def calc_url(self) -> str:
        return f"https://liff.line.me/{self.liff_id}" if self.liff_id else "（尚未設定）"

    @property
    def ask_url(self) -> str:
        return f"https://liff.line.me/{self.liff_id}/ask" if self.liff_id else ""

    @property
    def law_url(self) -> str:
        return f"https://liff.line.me/{self.liff_id}/law" if self.liff_id else ""

    @property
    def contacts_url(self) -> str:
        return f"https://liff.line.me/{self.liff_id}/contacts" if self.liff_id else ""

    @property
    def cases_url(self) -> str:
        # openExternalBrowser=1：LINE 改用手機的預設瀏覽器開（LINE 內建瀏覽器不能用 Google 登入，2026-11-28 使用者回報）
        return f"{WEB_URL}/?openExternalBrowser=1#cases"

    @property
    def schedule_url(self) -> str:
        return f"https://liff.line.me/{self.liff_id}/schedule" if self.liff_id else ""

    @property
    def today_url(self) -> str:
        """今日待辦：暫時打開行事曆的「本月工作」分頁（之後做好 /liff/today 再換；docs/ui-ux/圖文選單）。"""
        return f"{self.schedule_url}?pane=work" if self.liff_id else ""


class LineError(Exception):
    def __init__(self, status: int, detail: str):
        super().__init__(f"LINE API {status}: {detail[:200]}")
        self.status = status
        self.detail = detail


class LineClient:
    STAFF_MENU_NAME = STAFF_MENU_NAME  # 定義在 shared/rules.json

    def __init__(self, cfg: LineConfig, http: httpx.Client | None = None):
        self.cfg = cfg
        self.http = http or httpx.Client(timeout=20)
        self.sent: list[tuple[str, dict]] = []       # dry_run 時記下要送的內容
        self._liff_cache: dict[str, tuple[str, float]] = {}
        self._staff_menu: tuple[str | None, float] = (None, 0.0)

    # ---------- 低階 ----------
    def _headers(self) -> dict:
        return {"Authorization": f"Bearer {self.cfg.token}"}

    def _post(self, path: str, body: dict) -> dict:
        if self.cfg.dry_run:
            self.sent.append((path, body))
            log.info("[LINE dry-run %s] %s 則", path, len(body.get("messages", [])) or 1)
            return {}
        r = self.http.post(LINE_API + path, json=body, headers=self._headers())
        if r.status_code >= 400:
            raise LineError(r.status_code, r.text)
        return r.json() if r.content else {}

    def _call(self, method: str, path: str, body: dict | None = None) -> dict:
        if self.cfg.dry_run:
            self.sent.append((f"{method} {path}", body or {}))
            return {}
        r = self.http.request(method, LINE_API + path, json=body, headers=self._headers())
        if r.status_code >= 400:
            raise LineError(r.status_code, r.text)
        return r.json() if r.content else {}

    # ---------- 組訊息 ----------
    def text_messages(self, result: dict) -> list:
        """純文字版（Flex 被 LINE 拒絕時的備援）。"""
        text = result["text"]
        chunks = [text[i:i + 4900] for i in range(0, len(text), 4900)][:5]  # 單則上限 5000 字、最多 5 則
        msgs = [{"type": "text", "text": c} for c in chunks]
        if result.get("ask_location"):
            msgs[-1]["quickReply"] = {"items": [{"type": "action", "action": {"type": "location", "label": "傳送位置"}}]}
        if result.get("quick_uri"):              # 例：個管師提示訊息下方的「⚖️ 法規查詢」按鈕
            label, uri = result["quick_uri"]
            msgs[-1]["quickReply"] = {"items": [{"type": "action", "action": {"type": "uri", "label": label, "uri": uri}}]}
        if result.get("menu"):
            msgs[-1]["quickReply"] = self.menu_quick(result["menu"])
        return msgs

    def menu_quick(self, who: str) -> dict:
        """提示字卡下方的快速按鈕＝圖文選單的功能（LINE 不能替使用者打開圖文選單；2026-11-27 使用者要求）。"""
        c = self.cfg
        # 2026-11-28：個管師 6 個，和個管師版圖文選單同順序；民眾只有三個，同民眾版圖文選單。
        # 第二顆＝圖文選單的「個案對話」格（打開後台個案頁），按鈕名稱用「管理平台」（使用者要求）
        if who == "staff":
            pairs = [("今日待辦", c.today_url), ("管理平台", c.cases_url), ("行事曆", c.schedule_url),
                     ("費用試算", c.calc_url), ("法規查詢", c.law_url), ("通訊錄", c.contacts_url)]
            items = [{"type": "action", "action": {"type": "uri", "label": k, "uri": u}} for k, u in pairs if u.startswith("http")]
        else:
            items = [{"type": "action", "action": {"type": "uri", "label": k, "uri": u}}
                     for k, u in (("費用試算", c.calc_url), ("問題詢問", c.ask_url)) if u.startswith("http")]
            items.append({"type": "action", "action": {"type": "message", "label": flex.RECORD_WORD, "text": flex.RECORD_WORD}})
        return {"items": items}

    def messages(self, result: dict) -> list:
        """卡片版：說明卡／試算卡＋回答卡，最後一則附快速回覆按鈕。"""
        calc_url = self.cfg.calc_url
        if result.get("visits") is not None:
            msgs = flex.visit_messages(*result["visits"])
        elif result.get("help"):
            msgs = [flex.flex_message(flex.family_help_bubble(calc_url, self.cfg.ask_url), "長照小幫手使用說明")]
        elif result.get("plain"):
            msgs = self.text_messages(result)
        else:
            msgs = []
            for name, r in result.get("cards") or []:
                bubble = (flex.calc_bubble(r, calc_url, r.get("transport")) if name == "estimate_cost"
                          else flex.assist_bubble(r, calc_url))
                msgs.append(flex.flex_message(bubble, "長照費用試算結果"))
            msgs.append(flex.flex_message(flex.answer_bubble(result["text"], result.get("tools") or []), result["text"]))
        msgs = msgs[:5]
        if result.get("menu"):
            msgs[-1]["quickReply"] = self.menu_quick(result["menu"])
        elif result.get("quick_uri"):
            label, uri = result["quick_uri"]
            msgs[-1]["quickReply"] = {"items": [{"type": "action", "action": {"type": "uri", "label": label, "uri": uri}}]}
        else:
            msgs[-1]["quickReply"] = flex.quick_reply(calc_url, bool(result.get("ask_location")), self.cfg.ask_url)
        return msgs

    # ---------- 讀取 ----------
    def profile(self, user_id: str) -> dict:
        """個案的 LINE 暱稱與大頭貼（需為好友）。"""
        if self.cfg.dry_run:
            return {}
        r = self.http.get(f"{LINE_API}/profile/{user_id}", headers=self._headers(), timeout=10)
        if r.status_code >= 400:
            raise LineError(r.status_code, r.text)
        return r.json()

    def content(self, message_id: str) -> tuple[bytes, str]:
        """個案傳來的圖片／檔案（LINE 只保留一段時間，要即時下載）。回傳 (bytes, content_type)。"""
        r = self.http.get(f"{LINE_DATA_API}/message/{message_id}/content", headers=self._headers(), timeout=60)
        if r.status_code >= 400:
            raise LineError(r.status_code, r.text)
        return r.content, r.headers.get("content-type", "")

    def liff_user(self, id_token: str) -> str:
        """LIFF 網頁傳來的 ID token → 交給 LINE 驗證（簽章、期限、是不是發給我們的 LIFF），取得 userId（sub）。"""
        key = hashlib.sha256(id_token.encode()).hexdigest()
        hit = self._liff_cache.get(key)
        if hit and hit[1] > time.time():
            return hit[0]
        channel = (self.cfg.liff_id or "").split("-")[0]
        if not channel:
            raise PermissionError("尚未設定 LIFF")
        r = self.http.post("https://api.line.me/oauth2/v2.1/verify", data={"id_token": id_token, "client_id": channel},
                           timeout=10)
        if r.status_code == 400:                 # 過期、簽章不對、不是發給這個 channel
            raise PermissionError("登入已過期，請從選單重新開啟")
        if r.status_code >= 400:
            raise LineError(r.status_code, r.text)
        v = r.json()
        uid = str(v.get("sub", ""))
        if str(v.get("aud")) != channel or not uid.startswith("U"):
            raise PermissionError("不是本服務的登入憑證")
        if len(self._liff_cache) > 500:
            self._liff_cache.clear()
        self._liff_cache[key] = (uid, min(time.time() + 600, float(v.get("exp", 0))))
        return uid

    # ---------- 送出 ----------
    def push(self, user_id: str, msgs: list) -> dict:
        return self._post("/message/push", {"to": user_id, "messages": msgs})

    def mark_read(self, read_token: str) -> dict:
        return self._post("/chat/markAsRead", {"markAsReadToken": read_token})

    def loading(self, user_id: str) -> None:
        try:
            self._post("/chat/loading/start", {"chatId": user_id, "loadingSeconds": 30})
        except Exception as e:  # 載入動畫失敗不影響回答
            log.info("loading 動畫失敗：%s", e)

    def reply(self, reply_token: str, user_id: str, result: dict) -> str:
        """回傳實際送出方式：reply（免費）或 push（計入訊息則數）。"""
        try:
            msgs = self.messages(result)
        except Exception:                      # 卡片組不起來就用純文字，不能讓使用者收不到回答
            log.exception("組卡片失敗，改用純文字")
            msgs = self.text_messages(result)
        detail = ""
        try:
            self._post("/message/reply", {"replyToken": reply_token, "messages": msgs})
            return "reply"
        except LineError as e:
            detail = e.detail[:300]
            log.warning("reply 失敗（HTTP %s）：%s", e.status, detail)
        if "reply token" not in detail.lower():
            # 不是 token 過期，多半是卡片格式被拒 → 用同一個 token 改送純文字
            try:
                self._post("/message/reply", {"replyToken": reply_token, "messages": self.text_messages(result)})
                return "reply"
            except LineError as e:
                log.warning("純文字 reply 也失敗（HTTP %s）", e.status)
                msgs = self.text_messages(result)
        if user_id:                            # reply token 過期時改用 push（會用到訊息額度）
            self._post("/message/push", {"to": user_id, "messages": msgs})
            return "push"
        return ""

    # ---------- 圖文選單：家屬版是所有人的預設；綁定 LINE 的個管師個別套用個管師版 ----------
    def staff_menu_id(self) -> str | None:
        rid, at = self._staff_menu
        if rid and time.time() - at < 600:
            return rid
        menus = self._call("GET", "/richmenu/list").get("richmenus", [])
        rid = next((m["richMenuId"] for m in menus if m.get("name") == self.STAFF_MENU_NAME), None)
        self._staff_menu = (rid, time.time())
        return rid

    def set_staff_menu(self, user_id: str, on: bool) -> bool:
        """on＝套用個管師版；off＝取消個別設定（回到預設的家屬版）。找不到個管師版選單時回傳 False。"""
        if not user_id:
            return False
        if not on:
            try:
                self._call("DELETE", f"/user/{user_id}/richmenu")
            except LineError as e:
                if e.status != 404:
                    raise
            return True
        rid = self.staff_menu_id()
        if not rid and not self.cfg.dry_run:
            return False
        self._call("POST", f"/user/{user_id}/richmenu/{rid}")
        return True
