"""LINE Bot 用到的資料存取（app.cases、app.messages、app.appointments、app.settings、bot.*）。
移植自舊專案 crm_store.py／line_bot.State 的對應函式，規則不變，改用 Postgres。
時間一律存 timestamptz（連線時區 Asia/Taipei），程式裡用台灣時間的 aware datetime。
"""
import re
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from psycopg_pool import ConnectionPool

from ..rules import APPT_STATUS  # noqa: F401  (appts.py 從這裡匯入)
from .defaults import DEFAULT_SETTINGS

TZ = ZoneInfo("Asia/Taipei")
HISTORY_TURNS = 6            # 帶入模型的最近訊息數（同舊系統）
HISTORY_TTL = timedelta(minutes=30)
ASK_PREFIX = "【問題詢問】"
ASK_MAX_LEN = 1000
ASK_DAILY = 20
WEEKDAYS = "一二三四五六日"
PREVIEW = {"image": "[圖片]", "sticker": "[貼圖]", "location": "[位置] ", "file": "[檔案] ",
           "video": "[影片]", "audio": "[語音]", "appt": "📅 "}


def now() -> datetime:
    return datetime.now(TZ)


def today_start() -> datetime:
    return datetime.combine(now().date(), datetime.min.time(), TZ)


def appt_label(t: datetime) -> str:
    """2026-11-20 14:00 → 11/20（四）14:00"""
    t = t.astimezone(TZ)
    return f"{t.month}/{t.day}（{WEEKDAYS[t.weekday()]}）{t:%H:%M}"


class Store:
    def __init__(self, pool: ConnectionPool):
        self.pool = pool

    # ---------- 設定 ----------
    def settings(self) -> dict:
        with self.pool.connection() as c:
            stored = {r["key"]: r["value"] for r in c.execute("SELECT key, value FROM app.settings")}
        return {**DEFAULT_SETTINGS, **stored}

    @staticmethod
    def in_work_hours(t: datetime, s: dict) -> bool:
        t = t.astimezone(TZ)
        d, hm = t.date().isoformat(), t.strftime("%H:%M")
        if d in set(s.get("holidays") or []):              # 國定假日：機構沒上班，由機器人回覆
            return False
        if d in set(s.get("makeup_days") or []):           # 補班日：照上班時間
            return s["work_start"] <= hm < s["work_end"]
        return t.isoweekday() in s["work_days"] and s["work_start"] <= hm < s["work_end"]

    def bot_should_reply(self, t: datetime | None = None) -> bool:
        s = self.settings()
        if s["bot_mode"] == "auto":
            return True
        if s["bot_mode"] == "record_only":
            return False
        return not self.in_work_hours(t or now(), s)

    # ---------- 費用試算「確認」的暫存（新系統新增；使用者只存雜湊，超過 1 天清掉） ----------
    def calc_share_put(self, user_hash: str, summary: str) -> str:
        import secrets
        alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"         # 不用 0、O、1、I，避免看錯
        with self.pool.connection() as c:
            c.execute("DELETE FROM bot.calc_shares WHERE created_at < now() - interval '1 day'")
            for _ in range(5):
                code = "".join(secrets.choice(alphabet) for _ in range(6))
                r = c.execute("INSERT INTO bot.calc_shares (code, user_hash, summary) VALUES (%s, %s, %s) "
                              "ON CONFLICT (code) DO NOTHING", (code, user_hash, summary))
                if r.rowcount:
                    return code
        raise RuntimeError("試算暫存編號重複太多次")

    def calc_share_get(self, user_hash: str, code: str) -> str | None:
        """只取得自己的、1 天內的試算條件（別人的編號一律當作找不到）。"""
        with self.pool.connection() as c:
            row = c.execute("SELECT summary FROM bot.calc_shares WHERE code = %s AND user_hash = %s "
                            "AND created_at >= now() - interval '1 day'", (code, user_hash)).fetchone()
        return row["summary"] if row else None

    # ---------- 個案與對話 ----------
    def upsert_case(self, line_user_id: str, display_name: str = "", picture_url: str = "", followed=None) -> int:
        with self.pool.connection() as c:
            row = c.execute("SELECT id FROM app.cases WHERE line_user_id=%s", (line_user_id,)).fetchone()
            if row:
                sets, vals = [], []
                if display_name:
                    sets.append("display_name=%s"); vals.append(display_name[:50])
                if picture_url:
                    sets.append("picture_url=%s"); vals.append(picture_url[:500])
                if followed is not None:
                    sets.append("followed=%s"); vals.append(bool(followed))
                if sets:
                    c.execute(f"UPDATE app.cases SET {', '.join(sets)} WHERE id=%s", (*vals, row["id"]))
                return row["id"]
            return c.execute(
                "INSERT INTO app.cases (line_user_id, display_name, picture_url, followed) VALUES (%s,%s,%s,%s) "
                "ON CONFLICT (line_user_id) DO UPDATE SET line_user_id=EXCLUDED.line_user_id RETURNING id",
                (line_user_id, display_name[:50], picture_url[:500], True if followed is None else bool(followed)),
            ).fetchone()["id"]

    def case_needs_profile(self, line_user_id: str) -> bool:
        with self.pool.connection() as c:
            row = c.execute("SELECT display_name FROM app.cases WHERE line_user_id=%s", (line_user_id,)).fetchone()
        return not row or not row["display_name"]

    def add_message(self, case_id, direction, kind, text="", staff_id=None, file_object=None, line_message_id=None,
                    reply_token=None, delivery=None, read_token=None) -> int:
        t = now()
        preview = PREVIEW.get(kind, "") + (text if kind in ("text", "location", "file", "appt") else "")
        with self.pool.connection() as c:
            mid = c.execute(
                "INSERT INTO app.messages (case_id, direction, staff_id, kind, text, file_object, line_message_id, "
                "reply_token, delivery, created_at, read_token) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id",
                (case_id, direction, staff_id, kind, (text or "")[:5000], file_object, line_message_id, reply_token,
                 delivery, t, read_token)).fetchone()["id"]
            if direction == "in":
                # 個案傳新訊息 → 回到「待處理」、未讀＋1
                c.execute("UPDATE app.cases SET last_at=%s, last_preview=%s, unread=unread+1, status='open' WHERE id=%s",
                          (t, preview[:60], case_id))
            else:
                c.execute("UPDATE app.cases SET last_at=%s, last_preview=%s WHERE id=%s",
                          (t, ({"bot": "🤖 ", "staff": "👤 "}.get(direction, "") + preview)[:60], case_id))
        return mid

    def set_message_file(self, message_id: int, file_object: str) -> None:
        with self.pool.connection() as c:
            c.execute("UPDATE app.messages SET file_object=%s WHERE id=%s", (file_object, message_id))

    def mark_reply_token_used(self, case_id: int) -> None:
        with self.pool.connection() as c:
            c.execute("UPDATE app.messages SET reply_token=NULL WHERE case_id=%s AND reply_token IS NOT NULL", (case_id,))

    def hinted_today(self, case_id: int, prefix: str) -> bool:
        """今天是否已經回過某段提示（機器人訊息開頭相同）。"""
        with self.pool.connection() as c:
            return bool(c.execute(
                "SELECT 1 FROM app.messages WHERE case_id=%s AND direction='bot' AND starts_with(text, %s) "
                "AND created_at >= %s LIMIT 1", (case_id, prefix, today_start())).fetchone())

    def staff_by_line_user(self, line_user_id: str):
        """LINE userId → 綁定的啟用中人員；沒有回傳 None。"""
        with self.pool.connection() as c:
            return c.execute("SELECT s.id::int AS id, s.username, s.display_name, s.role, s.email, s.demo "
                             "FROM app.staff s JOIN app.cases x ON x.id=s.line_case_id "
                             "WHERE x.line_user_id=%s AND s.active", (line_user_id,)).fetchone()

    def bound_staff_line_users(self) -> list[str]:
        with self.pool.connection() as c:
            return [r["line_user_id"] for r in c.execute(
                "SELECT x.line_user_id FROM app.staff s JOIN app.cases x ON x.id=s.line_case_id WHERE s.active")]

    def visit_history(self, case_id: int, limit: int = 12) -> tuple[list, int]:
        """家屬選單「訪視時間」：已確認、已完成的訪視（新的在前），回傳 (最近 limit 筆, 總筆數)。只給個案看的欄位。"""
        with self.pool.connection() as c:
            rows = c.execute("SELECT id, starts_at, duration, place, note, status FROM app.appointments "
                             "WHERE case_id=%s AND status IN ('confirmed','done') ORDER BY starts_at DESC, id DESC",
                             (case_id,)).fetchall()
        out = []
        for r in rows[:limit]:
            t = r["starts_at"].astimezone(TZ)
            out.append({"id": r["id"], "starts_at": t.strftime("%Y-%m-%d %H:%M"), "duration": r["duration"],
                        "place": r["place"], "note": r["note"], "status": r["status"],
                        "status_label": APPT_STATUS.get(r["status"], r["status"]), "label": appt_label(t)})
        return out, len(rows)

    # ---------- 問題詢問（LIFF） ----------
    def add_ask(self, case_id: int, text: str, attachments: tuple | list = ()) -> int:
        """家屬從問題詢問頁留言。attachments：已存進 Storage 的附件 [(訊息種類, 檔名, 物件路徑)]，
        每個另存一則訊息、接在問題後面（後台照一般圖片／檔案顯示）；問題本身註明附了幾個檔案。"""
        text = re.sub(r"[ \t]+", " ", str(text or "")).strip()
        if not text and not attachments:
            raise ValueError("請寫下要詢問的問題，或附上照片／文件")
        if len(text) > ASK_MAX_LEN:
            raise ValueError(f"最多 {ASK_MAX_LEN} 字")
        with self.pool.connection() as c:
            n = c.execute("SELECT count(*) AS n FROM app.messages WHERE case_id=%s AND direction='in' "
                          "AND starts_with(text, %s) AND created_at >= %s",
                          (case_id, ASK_PREFIX, today_start())).fetchone()["n"]
        if n >= ASK_DAILY:
            raise ValueError(f"今天已經送出 {ASK_DAILY} 則，請明天再試，或撥打 1966")
        if attachments:
            text = (text + "\n" if text else "") + f"（附 {len(attachments)} 個檔案）"
        mid = self.add_message(case_id, "in", "text", ASK_PREFIX + text)
        for kind, label, obj in attachments:
            self.add_message(case_id, "in", kind, label, file_object=obj)
        return mid

    def list_asks(self, case_id: int, limit: int = 10) -> list:
        with self.pool.connection() as c:
            # read：個管師在後台看過了沒（LINE 聊天室無法對表單送出的問題顯示已讀，改在問題詢問頁標示）
            return [{"text": r["text"][len(ASK_PREFIX):],
                     "created_at": r["created_at"].astimezone(TZ).isoformat(timespec="seconds").split("+")[0],
                     "read": r["read_at"] is not None}
                    for r in c.execute("SELECT text, created_at, read_at FROM app.messages WHERE case_id=%s AND direction='in' "
                                       "AND starts_with(text, %s) ORDER BY id DESC LIMIT %s", (case_id, ASK_PREFIX, limit))]

    # ---------- 機器人狀態（同舊 bot_state.sqlite） ----------
    def profile(self, user: str) -> dict:
        with self.pool.connection() as c:
            r = c.execute("SELECT county, district, level, identity FROM bot.profiles WHERE user_hash=%s", (user,)).fetchone()
        return dict(r) if r else {}

    def save_profile(self, user: str, **fields) -> dict:
        cur = self.profile(user)
        cur.update({k: v for k, v in fields.items() if v not in (None, "")})
        with self.pool.connection() as c:
            c.execute("INSERT INTO bot.profiles (user_hash, county, district, level, identity, updated_at) "
                      "VALUES (%s,%s,%s,%s,%s,now()) ON CONFLICT (user_hash) DO UPDATE SET county=EXCLUDED.county, "
                      "district=EXCLUDED.district, level=EXCLUDED.level, identity=EXCLUDED.identity, updated_at=now()",
                      (user, cur.get("county"), cur.get("district"), cur.get("level"), cur.get("identity")))
        return cur

    def history(self, user: str) -> list:
        with self.pool.connection() as c:
            rows = c.execute("SELECT role, text FROM bot.history WHERE user_hash=%s AND ts > %s ORDER BY ts DESC, id DESC "
                             "LIMIT %s", (user, now() - HISTORY_TTL, HISTORY_TURNS)).fetchall()
        return [{"role": r["role"], "content": r["text"]} for r in reversed(rows)]

    def add_history(self, user: str, role: str, text: str) -> None:
        with self.pool.connection() as c:
            c.execute("INSERT INTO bot.history (user_hash, role, text) VALUES (%s,%s,%s)", (user, role, text))
            c.execute("DELETE FROM bot.history WHERE ts < %s", (now() - HISTORY_TTL,))

    def clear(self, user: str) -> None:
        with self.pool.connection() as c:
            c.execute("DELETE FROM bot.profiles WHERE user_hash=%s", (user,))
            c.execute("DELETE FROM bot.history WHERE user_hash=%s", (user,))

