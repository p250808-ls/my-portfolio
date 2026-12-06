"""國定假日自動匯入（新系統新增，2026-11-27）：解析規則、只換那一年、12/10 起每天試一次、連續 3 次失敗通知管理員一次、手動匯入。"""
from datetime import date, datetime, timedelta

import pytest

from core import admin, holidays
from core.holidays import HolidayImportError
from core.linebot.store import TZ


def rows_for(year: int, extra: list[dict]) -> list[dict]:
    """那一年的週末（臺北市資料的格式）＋額外的日子。"""
    out = []
    d = date(year, 1, 1)
    while d.year == year:
        if d.weekday() >= 5:
            out.append({"date": d.strftime("%Y%m%d"), "name": "", "isholiday": "是", "holidaycategory": "星期六、星期日"})
        d += timedelta(days=1)
    return [x for x in out if x["date"] not in {e["date"] for e in extra}] + extra


EXTRA = [
    {"date": "20280101", "name": "中華民國開國紀念日", "isholiday": "是", "holidaycategory": "放假之紀念日及節日"},  # 六：週末不算
    {"date": "20280103", "name": "", "isholiday": "是", "holidaycategory": "補假"},
    {"date": "20280615", "name": "警察節", "isholiday": "是", "holidaycategory": "特定節日"},       # 只有部分人員放假
    {"date": "20280929", "name": "教師節", "isholiday": "否", "holidaycategory": "紀念日及節日"},   # 平日不放假
    {"date": "20280219", "name": "", "isholiday": "否", "holidaycategory": "補行上班日"},           # 六：補班
    {"date": "20281225", "name": "行憲紀念日", "isholiday": "是", "holidaycategory": "放假之紀念日及節日"},
]
ROWS = rows_for(2028, EXTRA)


def tw(s: str) -> datetime:
    return datetime.fromisoformat(s).replace(tzinfo=TZ)


@pytest.fixture()
def pool(app_pool):
    with app_pool.connection() as c:
        c.execute("TRUNCATE app.staff RESTART IDENTITY CASCADE")
        c.execute("DELETE FROM app.settings")
        c.execute("DELETE FROM app.job_state")
        c.execute("INSERT INTO app.staff (username, display_name, role, active, demo) VALUES "
                  "('a','管理員','admin',true,0), ('m','甲','manager',true,0), ('x','離職管理員','admin',false,0)")
    return app_pool


def test_parse_rules():
    hol, mk = holidays.parse_year(ROWS, 2028)
    assert hol == [{"date": "2028-01-03", "name": "補假", "generic": True}, {"date": "2028-12-25", "name": "行憲紀念日", "generic": False}]
    assert mk == [{"date": "2028-02-19", "name": "補行上班日", "generic": True}]
    with pytest.raises(HolidayImportError, match="還沒有 2029 年"):
        holidays.parse_year(ROWS, 2029)


def test_import_replaces_only_that_year(pool):
    admin.save_settings(pool, {"holidays": [{"date": "2028-05-01", "name": "舊的"}, {"date": "2027-01-01", "name": "開國紀念日"},
                                            {"date": "2028-01-03", "name": "開國紀念日補假"}, {"date": "2028-12-25", "name": "舊名稱"}]})
    r = holidays.import_year(pool, 2028, fetch=lambda: ROWS)
    assert r == {"year": 2028, "holidays": 2, "makeup_days": 1}
    s = admin.get_settings(pool)
    assert s["holidays"] == ["2027-01-01", "2028-01-03", "2028-12-25"]
    # 資料沒寫名稱的沿用原本的（開國紀念日補假）；資料有名稱的用資料的
    assert s["holiday_names"] == {"2027-01-01": "開國紀念日", "2028-01-03": "開國紀念日補假", "2028-12-25": "行憲紀念日"}
    assert s["makeup_days"] == ["2028-02-19"]


def test_auto_retry_notify_once_then_success(pool):
    pushed = []

    def push(msgs):
        pushed.append(msgs)
        return {"sent": len(msgs), "failed": [], "unbound": []}

    def down():
        raise HolidayImportError("連不上臺北市資料開放平臺（ConnectError）")

    assert holidays.auto_run(pool, tw("2027-12-09 02:00"), push, fetch=down) == {"due": False}
    for i, day in enumerate(("10", "11"), 1):
        r = holidays.auto_run(pool, tw(f"2027-12-{day} 02:00"), push, fetch=down)
        assert (r["ok"], r["fails"], pushed) == (False, i, [])
    assert holidays.auto_run(pool, tw("2027-12-11 09:00"), push, fetch=down)["tried_today"]   # 一天只試一次
    r = holidays.auto_run(pool, tw("2027-12-12 02:00"), push, fetch=down)
    assert r["fails"] == 3 and len(pushed) == 1
    assert [m["staff_id"] for m in pushed[0]] == [1]                     # 只通知在職的管理員
    assert "2028 年的政府辦公日曆已連續 3 天匯入失敗" in pushed[0][0]["text"]
    st = holidays.get_state(pool)
    assert (st["status"], st["fails"], st["notified"], st["last_error"]) == ("failed", 3, True, "連不上臺北市資料開放平臺（ConnectError）")
    holidays.auto_run(pool, tw("2027-12-13 02:00"), push, fetch=down)
    assert len(pushed) == 1                                               # 只通知一次
    r = holidays.auto_run(pool, tw("2027-12-14 02:00"), push, fetch=lambda: ROWS)
    assert r == {"due": True, "ok": True, "year": 2028, "holidays": 2, "makeup_days": 1}
    assert holidays.get_state(pool)["status"] == "ok"
    assert holidays.auto_run(pool, tw("2027-12-15 02:00"), push, fetch=down)["done"]


def test_manual_import(pool):
    def down():
        raise HolidayImportError("x")

    for d in ("10", "11", "12"):
        holidays.auto_run(pool, tw(f"2027-12-{d} 02:00"), None, fetch=down)
    assert holidays.get_state(pool)["fails"] == 3
    with pytest.raises(HolidayImportError, match="還沒有 2029 年"):
        holidays.manual_run(pool, 2029, tw("2027-12-12 10:00"), fetch=lambda: ROWS)
    assert holidays.get_state(pool)["status"] == "failed"                 # 匯入別的年份失敗：警示保留
    with pytest.raises(HolidayImportError, match="年份不正確"):
        holidays.manual_run(pool, 1999, tw("2027-12-12 10:00"), fetch=lambda: ROWS)
    assert holidays.manual_run(pool, 2028, tw("2027-12-12 10:00"), fetch=lambda: ROWS)["holidays"] == 2
    st = holidays.get_state(pool)
    assert (st["status"], st["via"], st["fails"]) == ("ok", "manual", 0)


def test_fetch_errors():
    class Resp:
        def __init__(self, data):
            self.data = data

        def raise_for_status(self):
            pass

        def json(self):
            return self.data

    with pytest.raises(HolidayImportError, match="連不上"):
        holidays.fetch_rows(get=lambda *a, **k: Resp({"nope": 1}))
    pages = iter([{"result": {"results": [{"date": "1"}] * 1000}}, {"result": {"results": [{"date": "2"}]}}])
    assert len(holidays.fetch_rows(get=lambda *a, **k: Resp(next(pages)))) == 1001
