"""全國法規資料庫 → 知識庫（tools/kb_laws.py）：範圍篩選、切段、增量更新、和舊文件匯入互不干擾。
資料庫部分需要 TEST_KB_URL（本機測試用 Postgres，已套用 db/kb）。"""
import json
import os
import sys
import zipfile
from pathlib import Path

import psycopg
import pytest
from psycopg.rows import dict_row

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import kb_import  # noqa: E402
import kb_laws as L  # noqa: E402

DSN = os.environ.get("TEST_KB_URL", "")


def law(name, cat, pcode, arts, modified="20260923", abandon="", foreword="", files=()):
    return {"LawLevel": "法律", "LawName": name, "LawURL": f"https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode={pcode}",
            "LawCategory": cat, "LawModifiedDate": modified, "LawEffectiveNote": "", "LawAbandonNote": abandon,
            "LawForeword": foreword, "LawAttachements": [{"FileName": f, "FileURL": "x"} for f in files],
            "LawArticles": arts}


A = lambda no, text: {"ArticleType": "A", "ArticleNo": no, "ArticleContent": text}  # noqa: E731
C = lambda text: {"ArticleType": "C", "ArticleNo": "", "ArticleContent": text}  # noqa: E731
MOHW = "行政＞衛生福利部＞"


def make_zip(tmp_path: Path, name: str, laws: list) -> Path:
    p = tmp_path / name
    with zipfile.ZipFile(p, "w") as z:
        z.writestr("ChLaw.json", json.dumps({"UpdateDate": "2026/11/20", "Laws": laws}, ensure_ascii=False).encode("utf-8-sig"))
    return p


def test_scope():
    assert L.in_scope(law("醫療法", MOHW + "醫事目", "L1", []))
    assert not L.in_scope(law("食品安全衛生管理法", MOHW + "食品藥物管理目", "L2", []))
    assert not L.in_scope(law("舊法", MOHW + "醫事目", "L3", [], abandon="廢"))
    assert not L.in_scope(law("某法", "廢止法規＞衛生福利部", "L4", []))
    assert not L.in_scope(law("勞基法", "行政＞勞動部＞勞動條件及就業平等目", "L5", []))


def test_chunks_format():
    d, cs = L.law_chunks(law("醫療法", MOHW + "醫事目", "L0020021",
                             [C("   第 一 章 總則"), A("第 1 條", "為促進醫療事業之健全發展。\r\n  本法未規定者，適用其他法律規定。"),
                              A("第 18-1 條", "負責醫師。"), A("第 2 條", "")], files=["附表一.PDF"]))
    assert d["folder"] == "moj:L0020021" and d["meta"]["category"] == "醫事目" and d["meta"]["attachments"] == ["附表一.PDF"]
    assert [c.source for c in cs] == ["醫療法 法規資訊", "醫療法 第 1 條", "醫療法 第 18-1 條"]  # 空白條文不收
    assert cs[0].text.splitlines()[:3] == ["法規名稱：醫療法", "法規類別：法律（醫事目）", "修正日期：民國 115 年 09 月 23 日"]
    assert "附件（請到全國法規資料庫查看）：附表一.PDF" in cs[0].text
    assert cs[1].body == "【文件：醫療法｜民國 115 年 09 月 23 日｜法規】\n【位置：第 一 章 總則】\n第 1 條\n為促進醫療事業之健全發展。\n本法未規定者，適用其他法律規定。"
    assert (cs[1].page, cs[2].page, cs[1].path) == (1, 18, "第 一 章 總則")
    assert [c.chunk_no for c in cs] == [0, 1, 2]


def test_split_long():
    text = "\n".join(["甲" * 1000] * 7)
    parts = L.split_long(text, 3000)
    assert [len(p) for p in parts] == [2001, 2001, 2001, 1000] and "".join(parts).replace("\n", "") == "甲" * 7000
    assert L.split_long("乙" * 7000, 3000) == ["乙" * 3000, "乙" * 3000, "乙" * 1000]
    _, cs = L.law_chunks(law("長法", MOHW + "長期照顧目", "L9", [A("第 5 條", "\n".join(["丙" * 1000] * 4))]))
    assert [c.source for c in cs[1:]] == ["長法 第 5 條", "長法 第 5 條（續 1）"]


@pytest.mark.skipif(not DSN, reason="沒有設定 TEST_KB_URL（本機測試用 Postgres，已套用 db/kb）")
def test_sync_and_old_import_do_not_interfere(tmp_path):
    with psycopg.connect(DSN, row_factory=dict_row, autocommit=True) as c:
        c.execute("TRUNCATE kb.chunks, kb.documents, kb.meta RESTART IDENTITY CASCADE")
    # 舊專案的一份文件（假向量）
    out = tmp_path / "old" / "output" / "長照手冊"
    (out / "chunks").mkdir(parents=True)
    (out / "chunks.jsonl").write_text(json.dumps({"id": 1, "doc": "長照手冊", "page": 3, "text": "喘息服務"}, ensure_ascii=False) + "\n",
                                      encoding="utf-8")
    (out / "chunks" / "0001.md").write_text("【文件：長照手冊】\n【頁碼：第 3 頁】\n喘息服務", encoding="utf-8")
    kb_import.run(tmp_path / "old", DSN, "x", False, True, None)

    v1 = [law("醫療法", MOHW + "醫事目", "L1", [A("第 1 條", "甲"), A("第 2 條", "乙")]),
          law("護理人員法", MOHW + "護理及健康照護目", "L2", [A("第 1 條", "丙")]),
          law("食品法", MOHW + "食品藥物管理目", "L3", [A("第 1 條", "丁")])]
    L.run([make_zip(tmp_path, "v1.zip", v1)], DSN, "x", False, True, "staff")
    L.run([make_zip(tmp_path, "v1.zip", v1)], DSN, "x", False, True, "staff")   # 重跑：不變
    with psycopg.connect(DSN, row_factory=dict_row) as c:
        docs = c.execute("SELECT title, origin, audience FROM kb.documents ORDER BY id").fetchall()
        assert docs == [{"title": "長照手冊", "origin": "old", "audience": "public"},
                        {"title": "醫療法", "origin": "moj", "audience": "staff"},
                        {"title": "護理人員法", "origin": "moj", "audience": "staff"}]
        assert c.execute("SELECT count(*) AS n FROM kb.chunks").fetchone()["n"] == 1 + 3 + 2

    # 醫療法第 2 條修正、護理人員法廢止
    v2 = [law("醫療法", MOHW + "醫事目", "L1", [A("第 1 條", "甲"), A("第 2 條", "乙（修正）")], modified="20261120"),
          law("護理人員法", MOHW + "護理及健康照護目", "L2", [A("第 1 條", "丙")], abandon="廢")]
    L.run([make_zip(tmp_path, "v2.zip", v2)], DSN, "x", False, True, "staff")
    with psycopg.connect(DSN, row_factory=dict_row) as c:
        assert [r["title"] for r in c.execute("SELECT title FROM kb.documents ORDER BY id")] == ["長照手冊", "醫療法"]
        srcs = [r["source"] for r in c.execute("SELECT source FROM kb.chunks ORDER BY id")]
        assert srcs == ["長照手冊 第 3 頁", "醫療法 法規資訊", "醫療法 第 1 條", "醫療法 第 2 條"]
        assert "乙（修正）" in c.execute("SELECT body FROM kb.chunks WHERE source = '醫療法 第 2 條'").fetchone()["body"]

    # 重跑舊文件匯入：不會刪掉法規
    kb_import.run(tmp_path / "old", DSN, "x", False, True, None)
    with psycopg.connect(DSN, row_factory=dict_row) as c:
        assert c.execute("SELECT count(*) AS n FROM kb.chunks").fetchone()["n"] == 4
