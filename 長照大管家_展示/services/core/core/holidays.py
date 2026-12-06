"""國定假日、補班日自動匯入（新系統新增，2026-11-27 使用者要求）。

來源：臺北市資料開放平臺「政府行政機關辦公日曆表」（公開資料，只讀；不送任何個資出去）。
規則：
  ・每年 12/10 起，每天（cron 02:00）試著匯入「明年」；成功就不再試，失敗隔天再試。
  ・連續 3 次失敗：用 LINE 通知管理員一次（已綁定 LINE 的在職管理員），管理頁「國定假日」顯示紅色警示，可以手動再匯入。
  ・平日放假（isholiday＝是）＝國定假日，但「特定節日」（警察節、軍人節等只有部分人員放假）不算；
    週六、週日標「否」＝補班日。
  ・只換掉那一年的日期，其他年份不動；存檔走 admin.save_settings（和管理頁手動編輯同一套驗證）。
"""
import logging
from datetime import date, datetime

import httpx
from psycopg_pool import ConnectionPool

from . import admin, jobstate

log = logging.getLogger("core.holidays")

SOURCE_URL = "https://data.taipei/api/v1/dataset/0dcbcfcf-f7a1-4664-a810-82c01cb524e0"
SOURCE_NAME = "臺北市資料開放平臺（政府行政機關辦公日曆表）"
AUTO_FROM = (12, 10)        # 每年 12/10 起自動匯入明年
NOTIFY_AFTER = 3            # 連續失敗幾次通知管理員
MIN_DAYS = 100              # 那一年至少要有這麼多筆（週末就有 104 天左右）才算已公布
PAGE = 1000
STATE_KEY = jobstate.HOLIDAY_IMPORT   # 進度存在 app.job_state（docs/15 C4）


class HolidayImportError(Exception):
    pass


def fetch_rows(get=httpx.get) -> list[dict]:
    """抓全部資料（每頁 1000 筆）。連不上或格式不對丟 HolidayImportError。"""
    rows: list[dict] = []
    offset = 0
    while True:
        try:
            r = get(SOURCE_URL, params={"scope": "resourceAquire", "limit": PAGE, "offset": offset}, timeout=30)
            r.raise_for_status()
            part = r.json()["result"]["results"]
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as e:
            raise HolidayImportError(f"連不上{SOURCE_NAME}（{type(e).__name__}）") from e
        rows += part
        if len(part) < PAGE or offset > 20 * PAGE:
            return rows
        offset += PAGE


def parse_year(rows: list[dict], year: int) -> tuple[list[dict], list[dict]]:
    """[{date, name, generic}] 的國定假日、補班日（generic＝資料沒寫名稱，name 是類別）。那一年還沒公布丟 HolidayImportError。"""
    ys = str(year)
    mine = [r for r in rows if str(r.get("date", "")).startswith(ys)]
    if len(mine) < MIN_DAYS:
        raise HolidayImportError(f"{SOURCE_NAME}還沒有 {year} 年的辦公日曆")
    hol, mk = [], []
    for r in mine:
        raw = str(r["date"])
        try:
            d = date(int(raw[:4]), int(raw[4:6]), int(raw[6:8]))
        except ValueError:
            continue
        cat = str(r.get("holidaycategory") or "").strip()
        own = str(r.get("name") or "").strip()[:20]
        name = own or (cat or "補行上班日")[:20]      # 補假、補班的資料常常沒有名稱：先用類別，匯入時沿用原本的名稱
        weekend = d.weekday() >= 5
        off = str(r.get("isholiday") or "").strip() == "是"
        if off and not weekend and cat != "特定節日":
            hol.append({"date": d.isoformat(), "name": name, "generic": not own})
        elif not off and weekend:
            mk.append({"date": d.isoformat(), "name": name, "generic": not own})
    if not hol:
        raise HolidayImportError(f"{year} 年的資料裡沒有平日放假的日子，格式可能改了")
    return sorted(hol, key=lambda x: x["date"]), sorted(mk, key=lambda x: x["date"])


def import_year(pool: ConnectionPool, year: int, fetch=fetch_rows) -> dict:
    """匯入一年：換掉那一年的國定假日與補班日（其他年份不動）。"""
    hol, mk = parse_year(fetch(), year)
    cur = admin.get_settings(pool)
    ys = str(year)

    def merged(key: str, names_key: str, new: list[dict]) -> list[dict]:
        names = cur.get(names_key) or {}
        keep = [{"date": d, "name": names.get(d, "")} for d in (cur.get(key) or []) if not str(d).startswith(ys)]
        # 資料沒寫名稱（只有「補假」這類）而原本有名稱（例如「春節補假」）就沿用原本的
        return keep + [{"date": x["date"], "name": names.get(x["date"]) if x["generic"] and names.get(x["date"]) else x["name"]} for x in new]

    try:
        admin.save_settings(pool, {"holidays": merged("holidays", "holiday_names", hol),
                                   "makeup_days": merged("makeup_days", "makeup_names", mk)})
    except ValueError as e:
        raise HolidayImportError(str(e)) from e
    return {"year": year, "holidays": len(hol), "makeup_days": len(mk)}


def get_state(pool: ConnectionPool) -> dict:
    with pool.connection() as c:
        v = jobstate.get(c, STATE_KEY)
    return dict(v) if isinstance(v, dict) else {}


def _save_state(pool: ConnectionPool, st: dict) -> None:
    with pool.connection() as c:
        jobstate.put(c, STATE_KEY, st)


def _ok_state(year: int, r: dict, via: str, now: datetime) -> dict:
    return {"year": year, "status": "ok", "fails": 0, "via": via, "ok_at": now.strftime("%Y-%m-%d %H:%M"),
            "last_try": now.date().isoformat(), "holidays": r["holidays"], "makeup_days": r["makeup_days"]}


def notify_text(year: int, fails: int, error: str) -> str:
    return (f"⚠️ 國定假日自動匯入失敗\n{year} 年的政府辦公日曆已連續 {fails} 天匯入失敗：{error}\n"
            f"請到後台「⚙️ 管理 → 國定假日」按「立即匯入」，或手動新增日期。"
            f"沒有匯入的話，{year} 年的國定假日會被當成工作日（期限計算、每日推播）。")


def auto_run(pool: ConnectionPool, now: datetime, push=None, fetch=fetch_rows) -> dict:
    """cron 每天呼叫：12/10 起匯入明年；一天只試一次；連續 3 次失敗通知管理員（只通知一次）。
    push(messages) 送 LINE（[{staff_id, text}]），沒有就只記錄。"""
    today = now.date()
    if (today.month, today.day) < AUTO_FROM:
        return {"due": False}
    year = today.year + 1
    st = get_state(pool)
    same = st.get("year") == year
    if same and st.get("status") == "ok":
        return {"due": False, "done": True, "year": year}
    if same and st.get("last_try") == today.isoformat():
        return {"due": False, "tried_today": True, "year": year}
    try:
        r = import_year(pool, year, fetch)
    except HolidayImportError as e:
        fails = (int(st.get("fails") or 0) if same else 0) + 1
        notified = bool(st.get("notified")) if same else False
        out = {"due": True, "ok": False, "year": year, "fails": fails, "error": str(e)}
        if fails >= NOTIFY_AFTER and not notified and push is not None:
            with pool.connection() as c:
                ids = [x["id"] for x in c.execute(
                    "SELECT id::int AS id FROM app.staff WHERE role = 'admin' AND active AND COALESCE(demo, 0) = 0 ORDER BY id")]
            try:
                res = push([{"staff_id": i, "text": notify_text(year, fails, str(e))} for i in ids])
                notified = bool(res.get("sent"))
                out["notify"] = res
            except Exception as ex:                       # 通知失敗不影響記錄；明天再試著通知
                log.warning("國定假日匯入失敗通知沒送出：%s", type(ex).__name__)
        _save_state(pool, {"year": year, "status": "failed", "fails": fails, "notified": notified,
                           "last_try": today.isoformat(), "last_error": str(e)})
        log.warning("國定假日自動匯入 %s 年失敗（第 %s 次）：%s", year, fails, e)
        return out
    _save_state(pool, _ok_state(year, r, "auto", now))
    log.info("國定假日自動匯入 %s 年：國定假日 %s 天、補班日 %s 天", year, r["holidays"], r["makeup_days"])
    return {"due": True, "ok": True, **r}


def manual_run(pool: ConnectionPool, year: int, now: datetime, fetch=fetch_rows) -> dict:
    """管理頁「立即匯入」。成功會清掉失敗狀態；失敗丟 HolidayImportError（不計入自動匯入的失敗次數）。"""
    if not (2000 <= year <= 2100):
        raise HolidayImportError("年份不正確")
    r = import_year(pool, year, fetch)
    st = get_state(pool)
    if not (st.get("status") == "failed" and st.get("year") != year):   # 別的年份還在失敗就保留它的警示
        _save_state(pool, _ok_state(year, r, "manual", now))
    return r
