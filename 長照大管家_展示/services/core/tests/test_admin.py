"""系統設定（⑦）：同一串輸入，新（Postgres）舊（舊專案 crm_store，暫存 DATA_DIR）各存一次，結果與錯誤訊息要相同。"""
import pytest

from core import admin

CASES = [
    {"bot_mode": "auto"},
    {"bot_mode": "nope"},
    {"bot_mode": ["auto"]},
    {"work_days": [1, "2", 3.0, 5, 5]},
    {"work_days": [0, 1]},
    {"work_days": ["x"]},
    {"work_days": 3},
    {"work_start": "8:30", "work_end": "18:00"},
    {"work_start": "25:00"},
    {"work_end": None},
    {"keep_files_days": "40", "keep_text_days": 400},
    {"keep_files_days": 3},
    {"keep_text_days": "x"},
    {"keep_text_days": None},
    {"demo_enabled": 1},
    {"demo_enabled": ""},
    {"work_params": {"plan_days": "4", "unknown": 99, "urgent_left": 3}},
    {"work_params": {"plan_days": 11}},
    {"work_params": {"month_red_day": "x"}},
    {"work_params": None},
    {"push_enabled": 0, "push_time": "07:45"},
    {"push_time": "7點"},
    {"holidays": ["2026-12-25", {"date": "2026-10-10", "name": "國慶日"}, "", "2026-01-01T00:00", {"date": "2026-10-10"}]},
    {"holidays": [{"date": "2026-13-01"}]},
    {"holidays": ["20261231"]},
    {"makeup_days": [{"date": "2026-12-25", "name": "補班"}]},
    {"makeup_days": [{"date": "2026-12-26", "name": "  週六補班  " * 3}]},
    {"holidays": [], "makeup_days": []},
    {},
]


@pytest.fixture()
def old_crm(old_line_bot):
    import crm_store as crm
    crm.init()
    with crm.db() as c:
        c.execute("DELETE FROM settings")
    return crm


def run(fn):
    try:
        return ("ok", fn())
    except (ValueError, TypeError) as e:
        return ("err", str(e))


def test_settings_same_as_old(app_pool, old_crm):
    with app_pool.connection() as c:
        c.execute("DELETE FROM app.settings")
    for values in CASES:
        old = run(lambda: old_crm.save_settings(values))
        new = run(lambda: admin.save_settings(app_pool, values))
        assert new == old, values
    assert admin.work_params(app_pool) == old_crm.work_params()
    assert admin.get_settings(app_pool) == old_crm.get_settings()
    assert (admin.KEEP_FILES_RANGE, admin.KEEP_TEXT_RANGE, admin.WORK_PARAMS) == (
        old_crm.KEEP_FILES_RANGE, old_crm.KEEP_TEXT_RANGE, old_crm.WORK_PARAMS)


def test_capacity_settings(app_pool):
    """新系統新增（docs/14）：週行事曆的容量設定，驗證方式同期限參數；沒存用預設。"""
    with app_pool.connection() as c:
        c.execute("DELETE FROM app.settings")
    assert {k: v["value"] for k, v in admin.capacity_params(app_pool).items()} == {"day_minutes": 480, "call_minutes": 10}
    assert run(lambda: admin.save_settings(app_pool, {"capacity": {"day_minutes": "420", "x": 1}}))[0] == "ok"
    assert admin.get_settings(app_pool)["capacity"] == {"day_minutes": 420}
    assert admin.capacity_params(app_pool)["day_minutes"]["value"] == 420
    assert run(lambda: admin.save_settings(app_pool, {"capacity": {"call_minutes": 0}})) == (
        "err", "「每通電訪估計幾分鐘」要在 1～60 之間")
    assert run(lambda: admin.save_settings(app_pool, {"capacity": {"day_minutes": "x"}})) == (
        "err", "「每位個管師每天可排的工作時間（分鐘）」要是整數")
    assert run(lambda: admin.save_settings(app_pool, {"capacity": None}))[0] == "ok"
    assert admin.capacity_params(app_pool)["day_minutes"]["value"] == 480
