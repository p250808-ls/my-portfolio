"""後台個案對話裡會碰到 LINE 的動作：個管師回覆、標為已讀、查本月訊息額度。

移植自舊專案 crm_server.py（/api/cases/{id}/reply、case() 裡的已讀、/api/quota）與 crm_store.py
（take_reply_token、pending_read_token、mark_read），規則與常數不變。權限與稽核由 gateway 處理，
這裡只收 gateway 已檢查過的個案 id 與人員 id。
"""
from __future__ import annotations

import logging
from datetime import timedelta

from psycopg_pool import ConnectionPool

from .linebot.client import LineClient, LineError
from .linebot.store import Store, now

log = logging.getLogger("core.cases")

REPLY_TOKEN_SECS = 50          # 回覆憑證保守估計 50 秒內可用（之後改用推送）（同舊系統）
REPLY_MAX = 2000
PUSH_NEEDED = "免費回覆的時間已過，改用推送會計入每月訊息則數"
NO_LINE = "這位個案未加 LINE，無法傳送訊息"


class ReplyError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


class CaseLine:
    def __init__(self, pool: ConnectionPool, line: LineClient | None):
        self.pool = pool
        self.line = line
        self.store = Store(pool)

    # ---------- 回覆憑證 ----------
    def take_reply_token(self, case_id: int) -> str | None:
        """取出還能用的回覆憑證（最新一則個案訊息、50 秒內、沒用過），取出即作廢該個案所有憑證；沒有回傳 None。
        同一個交易內先鎖住個案列，兩個人同時送出不會用到同一個憑證。"""
        with self.pool.connection() as c, c.transaction():
            c.execute("SELECT 1 FROM app.cases WHERE id=%s FOR UPDATE", (case_id,))
            row = c.execute("SELECT reply_token, created_at FROM app.messages WHERE case_id=%s AND direction='in' "
                            "ORDER BY id DESC LIMIT 1", (case_id,)).fetchone()
            c.execute("UPDATE app.messages SET reply_token=NULL WHERE case_id=%s AND reply_token IS NOT NULL",
                      (case_id,))
        if row and row["reply_token"] and now() - row["created_at"] < timedelta(seconds=REPLY_TOKEN_SECS):
            return row["reply_token"]
        return None

    def _line_user(self, case_id: int) -> str | None:
        with self.pool.connection() as c:
            row = c.execute("SELECT line_user_id FROM app.cases WHERE id=%s", (case_id,)).fetchone()
        if row and row["line_user_id"] is None:   # 新系統新增：未加 LINE 的個案（照管名冊匯入）
            raise ReplyError(409, NO_LINE)
        return row["line_user_id"] if row else None

    def reply(self, case_id: int, staff_id: int, text: str, allow_push: bool) -> dict:
        """回覆憑證還能用就免費回覆；否則要使用者確認（allow_push）後才改用推送。成功才寫進對話紀錄。"""
        text = (text or "").strip()
        if not text or len(text) > REPLY_MAX:
            raise ReplyError(400, "回覆內容 1～2000 字")
        if self.line is None:
            raise ReplyError(503, "沒有設定 LINE 金鑰，無法傳送")
        uid = self._line_user(case_id)
        if uid is None:
            raise ReplyError(404, "找不到個案或沒有權限")
        msgs = [{"type": "text", "text": text}]
        try:
            token = self.take_reply_token(case_id)
            delivery = None
            if token:
                try:
                    self.line._post("/message/reply", {"replyToken": token, "messages": msgs})
                    delivery = "reply"
                except LineError:
                    if not allow_push:
                        raise ReplyError(409, PUSH_NEEDED)
            elif not allow_push:
                raise ReplyError(409, PUSH_NEEDED)
            if delivery is None:
                self.line.push(uid, msgs)
                delivery = "push"
        except LineError as e:
            raise ReplyError(502, f"LINE 傳送失敗（HTTP {e.status}），個案可能已封鎖官方帳號")
        mid = self.store.add_message(case_id, "staff", "text", text, staff_id=staff_id, delivery=delivery)
        return {"ok": True, "delivery": delivery, "message_id": mid}

    # ---------- 已讀 ----------
    def mark_read(self, case_id: int) -> dict:
        """個管師看到對話 → 標為已讀，回傳這次標成已讀的訊息 id。

        1. 有 LINE 已讀憑證的（聊天室打字）：同舊系統，標最新一則就會連同之前的一起在家屬的 LINE 顯示「已讀」；LINE 失敗只記 log。
        2. 沒有憑證的（「問題詢問」表單、搬過來的舊訊息）：LINE 無法顯示已讀，只在新系統標已讀
           （舊系統會一直顯示「未讀」；2026-11-26 使用者要求改善，家屬改在問題詢問頁看到「個管師已讀」）。"""
        ids: list[int] = []
        t = now()
        with self.pool.connection() as c:
            row = c.execute("SELECT id, read_token FROM app.messages WHERE case_id=%s AND direction='in' "
                            "AND read_at IS NULL AND read_token IS NOT NULL ORDER BY id DESC LIMIT 1",
                            (case_id,)).fetchone()
        if row and self.line is not None:
            try:
                self.line.mark_read(row["read_token"])
                with self.pool.connection() as c:
                    ids += [r["id"] for r in c.execute(
                        "UPDATE app.messages SET read_at=%s, read_token=NULL WHERE case_id=%s AND direction='in' "
                        "AND read_at IS NULL AND id<=%s RETURNING id", (t, case_id, row["id"]))]
            except Exception as e:
                log.info("標為已讀失敗：%s", e)
        with self.pool.connection() as c:
            ids += [r["id"] for r in c.execute(
                "UPDATE app.messages SET read_at=%s WHERE case_id=%s AND direction='in' "
                "AND read_at IS NULL AND read_token IS NULL RETURNING id", (t, case_id))]
        return {"ids": sorted(ids), "read_at": t.isoformat()}

    # ---------- 訊息額度 ----------
    def quota(self) -> dict:
        if self.line is None or self.line.cfg.dry_run:
            return {"available": False}
        try:
            q = self.line._call("GET", "/message/quota")
            u = self.line._call("GET", "/message/quota/consumption")
            return {"available": True, **q, "used": u.get("totalUsage")}
        except Exception:
            return {"available": False}
