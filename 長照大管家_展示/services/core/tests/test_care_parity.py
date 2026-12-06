"""費用試算：新版（Postgres）和舊版（care_calc.py＋care.sqlite）逐欄比對，結果必須完全相同。"""
import itertools

import pytest

from core.care import CareDB

SERVICE_CODES = ["BA01", "BA02", "BA07", "BA13", "BA15", "BA16", "BB01", "BC01", "BD03", "CA07", "CB01",
                 "DA01", "GA03", "GA05", "GA09", "AA02", "AA05", "XX99"]
ASSIST_CODES = ["FA22", "FA23", "FA24", "EC02", "EH04", "EI01", "ED01", "XX01"]
KEYWORDS = ["洗澡", "BA07", "ba07", "陪同就醫", "日照", "扶手", "居家無障礙扶手補助", "輪椅", "電動床", "喘息",
            "交通接送", "看醫生", "樓梯", "沒有這種服務", "FA22", "門檻"]


@pytest.fixture(scope="module")
def new_care(app_pool):
    return CareDB(app_pool)


def same(new, old, label):
    assert new == old, f"新舊不同：{label}"


def test_quota(new_care, old_care):
    for level, ident in itertools.product(range(0, 10), (None, 1, 2, 3)):
        same(new_care.get_quota(level, ident), old_care.get_quota(level, ident), f"get_quota {level} {ident}")


def test_zone_all_rows(new_care, old_care):
    rows = old_care.con.execute("SELECT county, district FROM transport_zones").fetchall()
    cases = [(r["county"], r["district"]) for r in rows] + [
        ("台北市", ""), ("新北市", "烏來區"), ("新北市", "板橋區"), ("不存在縣", ""), ("桃園市", "復興區")]
    for county, district in cases:
        same(new_care.zone_of(county, district), old_care.zone_of(county, district), f"zone_of {county}{district}")


def test_search(new_care, old_care):
    for kw in KEYWORDS:
        same(new_care.search_services(kw), old_care.search_services(kw), f"search {kw}")


def test_estimate_cost_matrix(new_care, old_care):
    combos = [
        [("BA07", 8), ("BA02", 20)],
        [("BA01", 12), ("BD03", 16)],
        [("DA01", 4)],
        [("GA03", 7)],
        [("BA07", 200)],                       # 超額
        [("AA05", 1), ("BA02", 10)],
        [("CA07", 4), ("CB01", 2), ("BA16", 30)],
        [("XX99", 3), ("BA07", 0)],             # 錯誤碼、次數 0
    ]
    for level, ident, items, zone, remote, foreign in itertools.product(
            (1, 2, 5, 8), (1, 2, 3, 4), combos, (None, 1, 4), (False, True), (False, True)):
        args = dict(level=level, identity=ident, items=[{"code": c, "times": t} for c, t in items],
                    zone=zone, remote=remote, foreign_caregiver=foreign)
        same(new_care.estimate_cost(**args), old_care.estimate_cost(**args), f"estimate_cost {args}")


def test_estimate_assistive_matrix(new_care, old_care):
    combos = [
        [{"code": "FA22", "qty": 30}, {"code": "FA24", "qty": 1}],
        [{"code": "EC02", "qty": 1, "mode": "rent", "months": 6}],
        [{"code": "FA23", "qty": 2, "actual_price": 99999}],
        [{"code": "EI01", "qty": 1}],
        [{"code": "XX01", "qty": 1}],
        [{"code": "FA22", "qty": 300}],          # 第二組居家無障礙 2 萬上限
    ]
    for level, ident, group, items in itertools.product((1, 3, 6, 8), (1, 2, 3), (0, 1, 2), combos):
        same(new_care.estimate_assistive(level, ident, group, items),
             old_care.estimate_assistive(level, ident, group, items), f"assist {level} {ident} {group} {items}")


def test_catalog_and_calculate(new_care, old_care):
    same(new_care.catalog(), old_care.catalog(), "catalog")
    args = dict(level=5, identity=3, foreign=False, county="新北市", district="烏來區", remote=False,
                items=[{"code": "BA07", "times": 8}, {"code": "GA03", "times": 7}],
                ef_group=2, ef_items=[{"code": "FA22", "qty": 30}])
    same(new_care.calculate(**args), old_care.calculate(**args), "calculate")
    same(new_care.calculate(level=3, identity=1, county="不存在縣"), old_care.calculate(level=3, identity=1, county="不存在縣"),
         "calculate 縣市錯誤")
