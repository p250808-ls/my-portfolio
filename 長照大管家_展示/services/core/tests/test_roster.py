"""照管名冊：讀檔、資料清理、身分證字號、產生 Excel（不需要資料庫）。"""
import base64
import io
from datetime import date, datetime

import openpyxl
import pytest

from core.roster import (IdCrypto, RosterError, build_xlsx, check_id, clean, clean_name, mask_id, parse_birth,
                         read_rows, roc)

KEY = base64.b64encode(bytes(range(32))).decode()
TODAY = date(2026, 11, 29)
STAFF = [{"id": 2, "display_name": "陳美玲", "active": True}, {"id": 3, "display_name": "林 志 明", "active": True},
         {"id": 4, "display_name": "王小華", "active": True}, {"id": 5, "display_name": "王小華", "active": True},
         {"id": 6, "display_name": "離職者", "active": False}]


def xlsx(rows) -> bytes:
    wb = openpyxl.Workbook()
    for r in rows:
        wb.active.append(r)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def test_check_id():
    assert check_id("A123456789") is None
    assert check_id("A123456788") and "檢查碼" in check_id("A123456788")
    assert check_id("A323456789") and "第 2 碼" in check_id("A323456789")
    assert check_id("A12345678") and "格式" in check_id("A12345678")
    assert check_id("A800000014") is None          # 新式居留證
    assert check_id("AC01234567") is None          # 舊式居留證
    assert mask_id("A123456789") == "A1******89"


def test_parse_birth():
    for v in ("057/03/11", "57/3/11", "57.03.11", "57-3-11", "0570311", "570311", "民國57年3月11日", "０５７／０３／１１",
              "1968/03/11", "19680311", datetime(1968, 3, 11), date(1968, 3, 11)):
        assert parse_birth(v, TODAY) == ("1968-03-11", None), v
    assert parse_birth("057/02/30", TODAY)[1].startswith("出生日期不存在")
    assert parse_birth("", TODAY) == (None, "沒有出生日期")
    assert parse_birth("abc", TODAY)[1].startswith("出生日期看不懂")
    assert parse_birth("120/01/01", TODAY)[1].startswith("出生日期不合理")     # 未來
    assert roc("1968-03-11") == "057/03/11" and roc("2012-01-02") == "101/01/02"


def test_clean_name():
    assert clean_name(" 王　小 明 ") == "王小明"
    assert clean_name("Ｍａｒｙ  Ｓｍｉｔｈ") == "Mary Smith"
    assert clean_name("李​四") == "李四"


def test_clean_rows():
    c = IdCrypto(KEY)
    rows = [
        ["照管系統個案清冊"],                                        # 標題列
        ["姓名", "主責個管師", "出生日期", "身分證字號"],
        ["王 小 明", "陳美玲", "057/03/11", "a123456789"],            # 小寫、空白
        ["", "", "", ""],                                             # 空白列
        ["姓名", "主責個管師", "出生日期", "身分證字號"],             # 重複的表頭
        ["王小明", "陳美玲", "57/3/11", "A123456789"],               # 清理後完全一樣 → 略過
        ["李四", "林志明", "045/13/01", "B123456781"],               # 日期錯、檢查碼錯
        ["張三", "不認識", "060/01/01", ""],                          # 個管師找不到、沒有身分證
        ["趙五", "王小華", "060/01/01", "A123456789"],               # 身分證重複、同名個管師
        ["錢六", "離職者", "061/02/03", "A800000014"],
    ]
    out = clean(rows, STAFF, c, TODAY)
    assert out["missing"] == []
    s = out["summary"]
    assert (s["skipped_blank"], s["skipped_header"], s["skipped_duplicate"]) == (1, 1, 1)
    r = {x["name"]: x for x in out["rows"]}
    assert list(r) == ["王小明", "李四", "張三", "趙五", "錢六"]
    w = r["王小明"]
    assert (w["row"], w["owner_id"], w["birth"], w["id_mask"], w["errors"], w["warnings"]) == (3, 2, "1968-03-11", "A1******89", [], [])
    assert w["id_hash"] == c.hash("A123456789") and c.decrypt(w["id_enc"]) == "A123456789"
    assert r["李四"]["owner_id"] == 3                      # 人員名字裡的空白不影響
    assert len(r["李四"]["errors"]) == 2 and r["李四"]["id_hash"] is None
    assert r["張三"]["errors"] == [] and len(r["張三"]["warnings"]) == 2
    assert any("重複" in e for e in r["趙五"]["errors"]) and any("2 位" in x for x in r["趙五"]["warnings"])
    assert r["錢六"]["owner_id"] is None                   # 停用的人員不對應
    assert (s["ok"], s["warning"], s["error"]) == (1, 2, 2)


def test_missing_header_and_formats():
    c = IdCrypto(KEY)
    with pytest.raises(RosterError):
        clean([["a", "b"], ["1", "2"]], STAFF, c, TODAY)
    out = clean([["個案姓名", "出生年月日"], ["王小明", "057/03/11"]], STAFF, c, TODAY)
    assert set(out["missing"]) == {"主責個管師", "身分證字號"} and out["rows"][0]["birth"] == "1968-03-11"
    with pytest.raises(RosterError):
        read_rows(b"hello")
    html = "<table><tr><th>姓名</th><th>出生日期</th></tr><tr><td>王小明</td><td>057/03/11</td></tr></table>".encode("big5")
    assert read_rows(html) == [["姓名", "出生日期"], ["王小明", "057/03/11"]]
    assert read_rows(xlsx([["姓名"], ["王小明"]])) == [["姓名"], ["王小明"]]


def test_crypto_and_xlsx():
    c = IdCrypto(KEY)
    a, b = c.encrypt("A123456789"), c.encrypt("A123456789")
    assert a != b and c.decrypt(a) == c.decrypt(b) == "A123456789"      # 每次加密都不一樣
    with pytest.raises(ValueError):
        IdCrypto(base64.b64encode(b"short").decode())
    data = build_xlsx([{"name": "名冊", "header": ["姓名", "出生日期", "身分證字號"],
                        "rows": [["王小明", "057/03/11", {"id_enc": a}], ["李四", "045/01/01", {"id_enc": None}]]}], c)
    ws = openpyxl.load_workbook(io.BytesIO(data)).active
    assert [[x.value for x in r] for r in ws.iter_rows()] == [["姓名", "出生日期", "身分證字號"],
                                                              ["王小明", "057/03/11", "A123456789"], ["李四", "045/01/01", None]]
    with pytest.raises(RosterError):
        build_xlsx([{"name": "x", "header": ["a"], "rows": [[{"id_enc": a}]]}], None)
