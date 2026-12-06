"""桃園市法規（kb_tycg_laws.py）與桃園長照網 PDF（kb_tycg_pdf.py）：網頁解析、去重、和其他來源互不干擾。
資料庫部分需要 TEST_KB_URL（本機測試用 Postgres，已套用 db/kb；會清空）。網路部分不測（用固定的 HTML 片段）。"""
import os
import sys
from dataclasses import dataclass
from pathlib import Path

import psycopg
import pytest
from psycopg.rows import dict_row

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import kb_tycg_laws as T  # noqa: E402
import kb_tycg_pdf as P  # noqa: E402
from kb_laws import law_chunks  # noqa: E402
from kb_sync import sync  # noqa: E402

DSN = os.environ.get("TEST_KB_URL", "")

LAW_PAGE = """
<table><tr><th>法規名稱：</th><td>桃園市測試自治條例</td></tr>
<tr><th>公發布日：</th><td>民國 105 年 06 月 21 日</td></tr>
<tr id="x"><th>修正日期：</th><td>
 民國 115 年 06 月 25 日 </td></tr>
<tr><th>發文字號：</th><td>府法制字第1050151491號 令</td></tr></table>
<div id="ctl00_cp_content_lawheader1_divCauseStatusAnnDate" class="text-danger"></div>
<table id="ctl00_cp_content_tableLawArticleBasic" class="table">
 <tr><td colspan="2" class="th law-char">第 一 章 總則</td></tr>
 <tr><td scope="row" class="th">第 1 條</td><td><div class="ClearCss">本自治條例依社會救助法第十七條第二<br>
項規定制定之。</div></td></tr>
 <tr><td scope="row" class="th">第 2 條</td><td><div class="ClearCss">本市辦理下列事項：<br>
一、查訪、安置及轉介等事<br>&nbsp;&nbsp;&nbsp; 項。<br>二、其他依準則第二條及<br>第三條規定辦理之事項。</div></td></tr>
</table>"""

RULE_PAGE = """<table><tr><th>法規名稱：</th><td>桃園市政府測試作業要點</td></tr>
<tr><th>公發布日：</th><td>民國 106 年 12 月 22 日</td></tr></table>
<table id="ctl00_cp_content_tableLawArticleBasic">
 <tr><td colspan="2" class="th law-char">壹、總則</td></tr>
 <tr><td scope="row" class="th"></td><td><div class="ClearCss">一、為辦理測試，訂定本要點。</div></td></tr>
 <tr><td scope="row" class="th"></td><td><div class="ClearCss">十二、其他事項。</div></td></tr>
</table>"""


def test_fetch_normalizes_compat_ideographs(monkeypatch):
    class R:
        def read(self):
            return "桃園市檢舉獎勵辦法".encode()
    monkeypatch.setattr(T.urllib.request, "urlopen", lambda req, timeout: R())
    assert T.fetch("https://law.tycg.gov.tw/x", 0) == "桃園市檢舉獎勵辦法"


def test_cn_int_and_level():
    assert [T.cn_int(x) for x in ("一", "九", "十", "十二", "二十", "三十五", "百", "")] == [1, 9, 10, 12, 20, 35, 0, 0]
    assert [T.level_of(n) for n in ("桃園市甲自治條例", "桃園市乙補助辦法", "桃園市丙作業要點")] == ["自治條例", "自治規則", "行政規則"]


def test_parse_law_unwraps_and_chunks():
    law = T.parse_law(LAW_PAGE, "GL000001", "社會類")
    assert law["LawName"] == "桃園市測試自治條例" and law["LawModifiedDate"] == "20260625"
    assert law["_info"] == ["公發布日：民國 105 年 06 月 21 日", "發文字號：府法制字第1050151491號 令"]
    arts = law["LawArticles"]
    assert arts[0] == {"ArticleType": "C", "ArticleNo": "", "ArticleContent": "第 一 章 總則"}
    assert arts[1]["ArticleContent"] == "本自治條例依社會救助法第十七條第二項規定制定之。"      # 折行接回
    assert arts[2]["ArticleContent"] == "本市辦理下列事項：\n一、查訪、安置及轉介等事項。\n二、其他依準則第二條及第三條規定辦理之事項。"
    d, cs = law_chunks(law, T.ORIGIN, T.SITE)
    assert d["folder"] == "tycg_law:GL000001" and d["meta"]["level"] == "自治條例" and d["meta"]["category"] == "社會類"
    assert [c.source for c in cs] == ["桃園市測試自治條例 法規資訊", "桃園市測試自治條例 第 1 條", "桃園市測試自治條例 第 2 條"]
    assert "資料來源：桃園市法規查詢系統 https://law.tycg.gov.tw/LawContent.aspx?id=GL000001" in cs[0].text
    assert cs[1].path == "第 一 章 總則" and cs[1].body.startswith("【文件：桃園市測試自治條例｜民國 115 年 06 月 25 日｜法規】")


def test_parse_rule_points_and_repealed():
    law = T.parse_law(RULE_PAGE, "GL000002", "衛生類")
    assert law["LawModifiedDate"] == "20171222"                              # 沒有修正日期用公發布日
    assert [a["ArticleNo"] for a in law["LawArticles"]] == ["", "第 1 點", "第 12 點"]
    _, cs = law_chunks(law, T.ORIGIN, T.SITE)
    assert [c.page for c in cs] == [0, 1, 12] and cs[2].source == "桃園市政府測試作業要點 第 12 點"
    gone = LAW_PAGE.replace('class="text-danger"></div>', 'class="text-danger">本法規已廢止</div>')
    assert T.parse_law(gone, "GL000003", "社會類") is None
    with pytest.raises(ValueError):
        T.parse_law("<html>改版了</html>", "GL000004", "社會類")


RULING_PAGE = """<ul>
<li><a href="https://ws.tycg.gov.tw/a.pdf">115年10月20日衛部顧字第1151962997A號</a>-核釋繼續教育積分規定之令1份。</li>
<li><a href="https://ws.tycg.gov.tw/b.pdf">衛生福利部115年10月14日衛部顧字第1151962954A號函</a>-有關長照共同訓練課程，檢送公告影本1份，<a href="https://ws.tycg.gov.tw/c.pdf">附件1</a>。</li>
<li><a href="https://ws.tycg.gov.tw/d.pdf">衛生福利部114年1月2日衛部顧字第1131963785號函有關修正建議.pdf</a></li>
<li><a href="https://other.example/x.pdf">外部連結</a></li>
</ul>"""

MEETING_PAGE = """<a href="https://ws.tycg.gov.tw/m1.pdf">115年第3季A單位聯繫會議紀錄(含附件).pdf</a>
<a href="https://ws.tycg.gov.tw/m2.pdf">113年第1季A單位聯繫會議資料(含附件).pdf</a>
<a href="https://ws.tycg.gov.tw/v.pdf">視訊會議網站操作教學</a>"""


def test_parse_pages_and_dedupe():
    r = P.parse_rulings(RULING_PAGE, "p")
    assert [(x.title, x.key) for x in r] == [
        ("115年10月20日衛部顧字第1151962997A號：核釋繼續教育積分規定之令1份", "1151962997A"),
        ("衛生福利部115年10月14日衛部顧字第1151962954A號函：有關長照共同訓練課程，檢送公告影本1份", "1151962954A"),
        ("附件1｜衛生福利部115年10月14日衛部顧字第1151962954A號函：有關長照共同訓練課程，檢送公告影本1份", "1151962954A#附件1"),
        ("衛生福利部114年1月2日衛部顧字第1131963785號函有關修正建議", "1131963785"),
    ]
    m = P.parse_meetings(MEETING_PAGE, "p")
    assert [(x.title, x.key) for x in m] == [("115年第3季A單位聯繫會議紀錄", "115年第3季紀錄"),
                                            ("113年第1季A單位聯繫會議資料", "113年第1季資料")]
    titles = ["衛生福利部115年10月14日衛部顧字第1151962954A號函：有關長照共同訓練課程",
              "115年第3季長照特約服務機構（A單位）聯繫會議記錄", "115年第1季長照統計資料"]
    assert P.is_known(r[1], set(), titles)                 # 文號相同
    assert not P.is_known(r[2], set(), titles)             # 附件還沒有
    assert P.is_known(r[2], set(), titles + ["附件1｜衛生福利部…第1151962954A號函"])
    assert P.is_known(m[0], set(), titles) and not P.is_known(m[1], set(), titles)   # 紀錄／記錄視為相同；統計資料不算會議
    m[1].data = b"%PDF-1.4 x"
    assert P.is_known(m[1], {m[1].sha1}, [])               # 檔案雜湊相同


@dataclass
class C:
    folder: str
    chunk_no: int
    doc: str
    page: int
    path: str
    source: str
    text: str
    body: str
    sha1: str
    kind: str = "text"
    ocr: bool = False


def chunk(folder, n, body):
    import hashlib
    return C(folder, n, folder, n, "", f"{folder} 第 {n} 頁", body, body, hashlib.sha1(body.encode()).hexdigest())


@pytest.mark.skipif(not DSN, reason="沒有設定 TEST_KB_URL")
def test_sync_prune_false_keeps_other_files_and_origins():
    with psycopg.connect(DSN, row_factory=dict_row, autocommit=True) as conn:
        conn.execute("TRUNCATE kb.chunks, kb.documents RESTART IDENTITY CASCADE")
    doc = lambda f: {"title": f, "source_file": f, "source_sha1": f, "meta": {}}  # noqa: E731
    a = {"tycg_law:L1": doc("tycg_law:L1")}
    sync(a, {c.sha1: c for c in [chunk("tycg_law:L1", 1, "條文一")]}, origin="tycg_law", dsn=DSN, model="x",
         dry_run=False, fake=True, audience="staff")
    p1 = {"tycg_pdf:aaa": doc("tycg_pdf:aaa")}
    sync(p1, {c.sha1: c for c in [chunk("tycg_pdf:aaa", 0, "函一"), chunk("tycg_pdf:aaa", 1, "函一第二段")]},
         origin="tycg_pdf", dsn=DSN, model="x", dry_run=False, fake=True, audience="staff", prune=False)
    # 下一次只處理新檔案：舊檔案、其他來源都不能被刪
    p2 = {"tycg_pdf:bbb": doc("tycg_pdf:bbb")}
    st = sync(p2, {c.sha1: c for c in [chunk("tycg_pdf:bbb", 0, "函二")]}, origin="tycg_pdf", dsn=DSN, model="x",
              dry_run=False, fake=True, audience="staff", prune=False)
    assert st == {"new": 1, "gone": 0, "same": 0}
    with psycopg.connect(DSN, row_factory=dict_row) as conn:
        rows = conn.execute("SELECT d.folder, d.origin, d.audience, count(c.id) AS n FROM kb.documents d "
                            "LEFT JOIN kb.chunks c ON c.document_id = d.id GROUP BY d.id ORDER BY d.folder").fetchall()
    assert [(r["folder"], r["origin"], r["audience"], r["n"]) for r in rows] == [
        ("tycg_law:L1", "tycg_law", "staff", 1), ("tycg_pdf:aaa", "tycg_pdf", "staff", 2), ("tycg_pdf:bbb", "tycg_pdf", "staff", 1)]
    # 法規（prune=True）整份清單重來：沒出現的法規刪掉，PDF 不受影響
    sync({}, {}, origin="tycg_law", dsn=DSN, model="x", dry_run=False, fake=True, audience="staff")
    with psycopg.connect(DSN, row_factory=dict_row) as conn:
        left = [r["folder"] for r in conn.execute("SELECT folder FROM kb.documents ORDER BY folder")]
    assert left == ["tycg_pdf:aaa", "tycg_pdf:bbb"]
