"""訪談行程裡會碰到 LINE 的動作：通知卡（安排／確認／改時間／取消）、到期提醒、家屬看自己的行程。

移植自舊專案 appt_notify.py（send_notice）、line_bot.py（send_due_reminders）、crm_store.py（due_reminders、
claim_reminder、user_appointments），規則與常數不變。行程的驗證、權限、稽核在 gateway，這裡只收 gateway 檢查過的 id。

提醒排程：舊系統在服務裡每分鐘檢查；新系統由 Railway Cron 服務 reminders 白天每 5 分鐘呼叫 /internal/reminders/run。
REMINDERS_ENABLED=1 才會送（新舊並行期間舊系統還在送，先關著，避免重複提醒）。
"""
from __future__ import annotations

import json
import logging
from datetime import datetime, timedelta

from psycopg_pool import ConnectionPool

from .cases import CaseLine
from .linebot import flex
from .linebot.client import LineClient, LineError
from .linebot.store import APPT_STATUS, TZ, Store, appt_label, now

log = logging.getLogger("core.appts")

REMIND_WINDOW = ("08:00", "20:00")           # 提醒只在這段時間送出，避免半夜打擾
REMIND_LATE = timedelta(hours=3)             # 停機太久，錯過送出時間超過這麼久就不補送
NOTICE_KINDS = ("created", "confirmed", "updated", "cancelled")
USER_FIELDS = ("id", "starts_at", "duration", "place", "note", "status", "status_label", "label", "created_by",
               "remind1", "remind2", "remind1_at", "remind2_at")


class NoticeError(Exception):
    def __init__(self, status: int, detail):
        super().__init__(str(detail))
        self.status = status
        self.detail = detail


def _local(t: datetime | None) -> str | None:
    return t.astimezone(TZ).strftime("%Y-%m-%d %H:%M") if t else None


def _card(r: dict) -> dict:
    """flex.appt_bubble 要的欄位（starts_at 是台灣時間、不帶時區，同舊系統）。"""
    return {"starts_at": r["starts_at"].astimezone(TZ).strftime("%Y-%m-%dT%H:%M"), "duration": r["duration"],
            "place": r["place"], "note": r["note"]}


class ApptLine:
    def __init__(self, pool: ConnectionPool, line: LineClient | None, cases: CaseLine, reminders_enabled: bool):
        self.pool = pool
        self.line = line
        self.cases = cases
        self.store = Store(pool)
        self.reminders_enabled = reminders_enabled

    def schedule_url(self) -> str:
        liff_id = self.line.cfg.liff_id if self.line else ""
        return f"https://liff.line.me/{liff_id}/schedule" if liff_id else ""

    # ---------- 通知卡 ----------
    def send_notice(self, appt_id: int, kind: str, staff_id: int) -> dict:
        """送出通知卡：有免費回覆憑證用回覆，否則推送（計入每月訊息則數）；記在對話紀錄。"""
        if kind not in NOTICE_KINDS:
            raise NoticeError(400, "通知類型不正確")
        if self.line is None:
            raise NoticeError(503, "沒有設定 LINE 金鑰，無法通知個案")
        with self.pool.connection() as c:
            r = c.execute("SELECT a.id, a.case_id, a.starts_at, a.duration, a.place, a.note, x.line_user_id, x.demo "
                          "FROM app.appointments a JOIN app.cases x ON x.id=a.case_id WHERE a.id=%s",
                          (appt_id,)).fetchone()
        if not r:
            raise NoticeError(404, "找不到行程或沒有連結個案")
        if r["line_user_id"] is None:   # 新系統新增：未加 LINE 的個案（照管名冊匯入）
            raise NoticeError(409, "這位個案未加 LINE，無法通知")
        if r["demo"] == 1:   # 新系統新增：虛擬個案的 LINE 帳號是假的，不送（送了 LINE 會回 400）
            return {"delivery": "demo"}
        alt = flex.appt_alt(kind, appt_label(r["starts_at"]))
        msgs = [flex.flex_message(flex.appt_bubble(kind, _card(r), self.schedule_url()), alt)]
        delivery = None
        try:
            token = self.cases.take_reply_token(r["case_id"])
            if token:
                try:
                    self.line._post("/message/reply", {"replyToken": token, "messages": msgs})
                    delivery = "reply"
                except LineError:
                    pass
            if not delivery:
                self.line.push(r["line_user_id"], msgs)
                delivery = "push"
        except LineError as e:
            raise NoticeError(502, {"line_status": e.status})
        self.store.add_message(r["case_id"], "staff", "text", f"[訪談通知卡] {alt}", staff_id=staff_id, delivery=delivery)
        return {"delivery": delivery}

    # ---------- 到期提醒 ----------
    def due_reminders(self, t: datetime) -> list[tuple[dict, int]]:
        """到了送出時間、還沒送、行程已確認且在未來、個案仍是好友的提醒。回傳 [(行程, 第幾次)]。"""
        t = t.astimezone(TZ)
        if not (REMIND_WINDOW[0] <= t.strftime("%H:%M") <= REMIND_WINDOW[1]):
            return []
        cur = t.replace(second=0, microsecond=0)
        out = []
        with self.pool.connection() as c:
            for n in (1, 2):
                rows = c.execute(
                    f"SELECT a.id, a.case_id, a.starts_at, a.duration, a.place, a.note, a.remind{n}_at AS at, x.line_user_id "
                    f"FROM app.appointments a JOIN app.cases x ON x.id=a.case_id WHERE a.remind{n}_at<=%s "
                    f"AND a.remind{n}_sent IS NULL AND a.status='confirmed' AND a.starts_at>%s AND x.followed "
                    f"AND x.demo = 0 AND x.line_user_id IS NOT NULL "   # 新系統新增：虛擬個案、未加 LINE 的個案不送提醒
                    f"ORDER BY a.id", (cur, cur)).fetchall()
                for r in rows:
                    if t - r["at"] > REMIND_LATE:                   # 停機錯過太久就不補送
                        c.execute(f"UPDATE app.appointments SET remind{n}_sent=now(), remind{n}_skipped=true "
                                  f"WHERE id=%s AND remind{n}_sent IS NULL", (r["id"],))
                        continue
                    out.append((r, n))
        return out

    def claim(self, appt_id: int, n: int) -> bool:
        """先搶到的才送（同時有兩次呼叫也不會重複送）。"""
        with self.pool.connection() as c:
            return c.execute(f"UPDATE app.appointments SET remind{n}_sent=now() WHERE id=%s AND remind{n}_sent IS NULL",
                             (appt_id,)).rowcount == 1

    def run_reminders(self, t: datetime | None = None) -> dict:
        if not self.reminders_enabled:
            return {"enabled": False, "sent": 0}
        if self.line is None:
            return {"enabled": True, "sent": 0, "error": "沒有設定 LINE 金鑰"}
        sent = 0
        url = self.schedule_url()
        for r, n in self.due_reminders(t or now()):
            if not self.claim(r["id"], n):
                continue
            alt = flex.appt_alt("remind", appt_label(r["starts_at"]))
            try:
                self.line.push(r["line_user_id"], [flex.flex_message(flex.appt_bubble("remind", _card(r), url), alt)])
            except Exception as e:
                log.warning("訪談提醒送出失敗 appt=%s：%s", r["id"], e)
                continue
            self.store.add_message(r["case_id"], "bot", "text", f"[訪談提醒卡] {alt}", delivery="push")
            log.info("訪談提醒 appt=%s 第 %s 次", r["id"], n)
            sent += 1
        return {"enabled": True, "sent": sent}

    # ---------- 家屬（LIFF 只能看）：自己的行程，看不到個管師的內部備註 ----------
    def user_appointments(self, case_id: int, days_back: int = 60) -> list[dict]:
        since = datetime.combine((now() - timedelta(days=days_back)).date(), datetime.min.time(), TZ)
        with self.pool.connection() as c:
            rows = c.execute("SELECT id::int AS id, starts_at, duration, place, note, status, created_by, remind1, remind2, "
                             "remind1_at, remind2_at FROM app.appointments WHERE case_id=%s AND starts_at>=%s "
                             "ORDER BY starts_at, id", (case_id, since)).fetchall()
        out = []
        for r in rows:
            d = {**r, "starts_at": _local(r["starts_at"]), "remind1_at": _local(r["remind1_at"]),
                 "remind2_at": _local(r["remind2_at"]), "status_label": APPT_STATUS.get(r["status"], r["status"]),
                 "label": appt_label(r["starts_at"])}
            out.append({k: d[k] for k in USER_FIELDS})
        return out


# ---------- 每日工作預警推播（⑤）：文字由 gateway 組好（規則在 gateway），這裡只查綁定的 LINE 並送出 ----------
CARD_MAX_BYTES = 25_000  # LINE 單張字卡上限約 30KB；太大（管理員全機構很多件）就改送文字


def work_alert_message(m: dict, today_url: str = "") -> dict:
    """有 card 就送字卡（2026-11-30 起），替代文字＝文字版；沒有 card 或字卡太大就送文字（同舊系統）。"""
    text = str(m["text"])[:4900]
    card = m.get("card")
    if card:
        msg = flex.flex_message(flex.work_alert_bubble(card, today_url), text.split("\n", 1)[0] + "：" + (card.get("lead") or "請看內容"))
        if len(json.dumps(msg, ensure_ascii=False).encode()) <= CARD_MAX_BYTES:
            return msg
    return {"type": "text", "text": text}


def push_texts(pool: ConnectionPool, line: LineClient | None, messages: list[dict]) -> dict:
    """messages：[{staff_id, text}]。只送給在職、已綁定 LINE 的人員；log 只記人員 id 與則數，不記內容。"""
    if line is None:
        raise NoticeError(503, "沒有設定 LINE 金鑰")
    ids = sorted({int(m["staff_id"]) for m in messages})
    with pool.connection() as c:
        uids = {r["id"]: r["line_user_id"] for r in c.execute(
            "SELECT s.id::int AS id, x.line_user_id FROM app.staff s JOIN app.cases x ON x.id = s.line_case_id "
            "WHERE s.id = ANY(%s) AND s.active", (ids,))}
    sent, failed, unbound = 0, [], []
    for m in messages:
        sid = int(m["staff_id"])
        uid = uids.get(sid)
        if not uid:
            unbound.append(sid)
            continue
        try:
            line.push(uid, [work_alert_message(m, getattr(getattr(line, "cfg", None), "today_url", ""))])
            sent += 1
        except Exception as e:
            log.warning("工作預警推播失敗 staff=%s：%s", sid, e)
            failed.append(sid)
    return {"sent": sent, "failed": failed, "unbound": unbound}


def work_settings(store: Store) -> dict:
    """工作規則要的設定（沒存就用預設，同舊系統 get_settings）：國定假日、補班日、期限參數、推播開關與時間。"""
    s = store.settings()
    return {"holidays": list(s.get("holidays") or []), "makeup_days": list(s.get("makeup_days") or []),
            "work_params": dict(s.get("work_params") or {}), "push_enabled": bool(s.get("push_enabled", True)),
            "push_time": str(s.get("push_time") or "08:30"), "capacity": dict(s.get("capacity") or {})}
