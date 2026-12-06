"""字串查詢（search_keyword 工具）：新版（kb.chunks＋SQL）和舊版 KeywordIndex（讀 chunks.jsonl）結果必須相同。
2026-11-28 起知識庫另有全國法規資料庫的法規（audience=staff）；和舊版比對時只看舊文件（public）。"""
import pytest

from core.kb.pg import SupabasePgKB

KEYWORDS = [["林口長庚"], ["亞東"], ["BA07"], ["ba07"], ["台大"], ["臺北榮民總醫院"], ["出院準備", "桃園"],
            ["衛部顧字第1081940398號"], ["GA05"], ["不可能出現的字串xyz"], ["長"], ["喘息", "住宿式", "天"],
            ["中 壢"], ["AA02"]]


@pytest.fixture(scope="module")
def kbs(kb_pool, old_line_bot):
    new = SupabasePgKB(kb_pool, embed=lambda q: [0.0] * 1536)
    old = old_line_bot.KeywordIndex(old_line_bot.HERE / "output")
    return new, old


def test_keyword_same_as_old(kbs):
    new, old = kbs
    for kws in KEYWORDS:
        o = old.search(kws)
        total, hits = new.keyword(kws, limit=old.MAX_HITS, audiences=("public",))
        if not o.get("found"):
            assert hits == [], kws
            continue
        assert total == o["total"], kws
        assert [{"source": h.source, "text": h.line} for h in hits] == o["matches"], kws
