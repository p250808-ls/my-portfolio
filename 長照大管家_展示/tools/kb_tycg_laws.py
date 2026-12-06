"""桃園市法規查詢系統（law.tycg.gov.tw）→ 知識庫（kb schema），一條（一點）一段。見 docs/16 階段 C。

- 範圍：shared/kb_scope.json 的 tycg_law（2026-11-29 使用者選社會局＋衛生局主管：法規體系「社會類」「衛生類」），
  自治條例、自治規則、行政規則都收；已廢止的不收。
- 網站沒有整批下載也沒有 API：逐頁讀分類清單與法規內容頁，每次請求間隔 1.5 秒（delay_s）。網站沒有 robots.txt 限制。
- 轉成全國法規資料庫 JSON 的欄位後，用 kb_laws.law_chunks 切段（格式、出處「法規名稱 第 N 條」都一樣）；
  行政規則（要點）沒有條號，用「第 N 點」。
- origin='tycg_law'、audience 照範圍設定（staff＝只有個管師、管理員查得到）。增量：只替新增、修正的段落算 embedding；
  法規廢止或移出分類時從知識庫刪除。
- 防呆：任何一頁讀取失敗、或這次的法規數比知識庫裡少了兩成以上（網站改版），就不寫入、以非 0 結束，避免誤刪。

用法（在 tools 目錄）：
    uv run python kb_tycg_laws.py --dry-run          # 讀網站，只看會匯入多少（不寫資料庫）
    uv run python kb_tycg_laws.py                    # 正式匯入（SUPABASE_DB_URL 要用可寫入的帳號）
本機測試可加 --dsn <本機知識庫> --fake-embed（不呼叫 OpenAI）。
"""
import argparse
import html
import json
import os
import re
import sys
import time
import unicodedata
import urllib.request
from pathlib import Path

from kb_import import load_dotenv
from kb_laws import law_chunks, roc_short
from kb_sync import skip_same_as_old, sync

ROOT = Path(__file__).resolve().parent.parent
SCOPE = json.loads((ROOT / "shared" / "kb_scope.json").read_text(encoding="utf-8"))["tycg_law"]
ORIGIN = "tycg_law"
SITE = "桃園市法規查詢系統"
UA = "Mozilla/5.0 (compatible; daguanjia-kb-sync/1.0)"
CN = "零一二三四五六七八九"
# 新的一行是這些開頭時，前面的換行是真的換行（款、目）；否則是網站固定寬度折行，要接回去。
# 「第 N 條」不算：條、章節在網站上是分開的列，行首的「第三條規定…」是被折到下一行的引用
LIST_START = re.compile(r"^([一二三四五六七八九十百]+、|"
                        r"[（(]\s*[一二三四五六七八九十百\d]+\s*[)）]|\d+\s*[、.．](?!\d)|[壹貳參叁肆伍陸柒捌玖拾]+、|"
                        r"附[件表圖]|圖表附件|註|備註|※)")
SENTENCE_END = tuple("。：:；;！？")


class FetchError(Exception):
    pass


def fetch(url: str, delay: float, tries: int = 3) -> str:
    for i in range(tries):
        time.sleep(delay)
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            # NFC：網站有些字是 CJK 相容字（例：「勵」U+F97F），看起來一樣但比對、關鍵字檢索會查不到
            return unicodedata.normalize("NFC", urllib.request.urlopen(req, timeout=60).read().decode("utf-8", "replace"))
        except Exception as e:                      # noqa: BLE001  網路錯誤一律重試
            last = e
            time.sleep(3 * (i + 1))
    raise FetchError(f"讀取失敗：{url}（{last}）")


def cn_int(s: str) -> int:
    """一～九十九的中文數字 → 整數（「十一」→11、「二十」→20）；看不懂回 0。"""
    s = s.strip()
    if not s or any(ch not in CN + "十" for ch in s):
        return 0
    if "十" not in s:
        return int("".join(str(CN.index(ch)) for ch in s)) if len(s) <= 2 else 0
    a, _, b = s.partition("十")
    return (CN.index(a) if a else 1) * 10 + (CN.index(b) if b else 0)


def cell_text(fragment: str) -> str:
    """表格內容 → 純文字：<br> 換行、去標籤、&nbsp;、把網站固定寬度的折行接回去。"""
    t = re.sub(r"<br\s*/?>", "\n", fragment, flags=re.I)
    t = re.sub(r"<[^>]+>", "", t)
    t = html.unescape(t).replace("\xa0", " ")
    out: list[str] = []
    for ln in (x.strip() for x in t.replace("\r", "").split("\n")):
        if not ln:
            continue
        if out and not LIST_START.match(ln) and not out[-1].endswith(SENTENCE_END):
            out[-1] += ln
        else:
            out.append(ln)
    return "\n".join(out)


def header_fields(page: str) -> dict[str, str]:
    """法規內容頁上方的欄位：法規名稱、公發布日、修正日期、發文字號、法規體系…"""
    out = {}
    for k, v in re.findall(r"<th[^>]*>\s*([^<：:]{2,8})\s*[：:]?\s*</th>\s*<td[^>]*>(.*?)</td>", page, re.S):
        out.setdefault(k.strip(), cell_text(v))
    return out


def roc_to_yyyymmdd(s: str) -> str:
    m = re.search(r"(\d{2,3})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日", s or "")
    return f"{int(m[1]) + 1911:04d}{int(m[2]):02d}{int(m[3]):02d}" if m else ""


def level_of(name: str) -> str:
    if name.endswith("自治條例"):
        return "自治條例"
    if re.search(r"(辦法|規則|細則|標準|準則|規程)$", name):
        return "自治規則"
    return "行政規則"


def parse_law(page: str, law_id: str, category: str) -> dict | None:
    """法規內容頁 → 全國法規資料庫 JSON 的欄位（給 kb_laws.law_chunks）。已廢止回傳 None。"""
    f = header_fields(page)
    name = f.get("法規名稱", "").replace("\n", "")
    if not name:
        raise ValueError(f"{law_id}：找不到法規名稱（網站可能改版）")
    status = re.search(r'divCauseStatusAnnDate"[^>]*>(.*?)</div>', page, re.S)
    if name.startswith("廢") or (status and "廢止" in cell_text(status.group(1))):   # 「廢…規定」是廢止令本身
        return None
    m = re.search(r'id="ctl00_cp_content_tableLawArticleBasic"[^>]*>(.*?)</table>', page, re.S)
    arts = []
    for row in re.findall(r"<tr[^>]*>(.*?)</tr>", m.group(1) if m else "", re.S):
        chap = re.search(r'class="th law-char"[^>]*>(.*?)</td>', row, re.S)
        if chap:
            arts.append({"ArticleType": "C", "ArticleNo": "", "ArticleContent": cell_text(chap.group(1))})
            continue
        cells = re.findall(r"<td[^>]*>(.*?)</td>", row, re.S)
        if len(cells) < 2:
            continue
        no, content = cell_text(cells[0]).replace("\n", ""), cell_text(cells[1])
        if not content:
            continue
        if not no:                                    # 行政規則（要點）：「一、…」→ 第 1 點
            p = re.match(r"^([一二三四五六七八九十]+)、", content)
            n = cn_int(p.group(1)) if p else 0
            no = f"第 {n} 點" if n else ""
        arts.append({"ArticleType": "A", "ArticleNo": no, "ArticleContent": content})
    modified = roc_to_yyyymmdd(f.get("修正日期", "")) or roc_to_yyyymmdd(f.get("公發布日", ""))
    info = [f"{k}：{f[k]}" for k in ("公發布日", "發文字號") if f.get(k)]
    return {"LawLevel": level_of(name), "LawName": name, "LawURL": f"{SCOPE['base']}LawContent.aspx?id={law_id}",
            "LawCategory": f"桃園市法規＞{category}", "LawModifiedDate": modified, "LawEffectiveNote": "", "_info": info,
            "LawAbandonNote": "", "LawForeword": "", "LawAttachements": [], "LawArticles": arts, "_id": law_id}


def list_category(cid: str, delay: float) -> list[tuple[str, str]]:
    """分類清單的所有法規 (id, 名稱)，逐頁讀到沒有新的為止。"""
    seen: dict[str, str] = {}
    for page in range(1, 200):
        t = fetch(f"{SCOPE['base']}LawCategoryContentList.aspx?CategoryID={cid}&page={page}", delay)
        rows = re.findall(r'href="LawContent\.aspx\?id=(\w+)"[^>]*>(.*?)</a>', t, re.S)
        fresh = [(i, re.sub(r"<[^>]+>|\s+", "", html.unescape(n))) for i, n in rows if i not in seen]
        if not fresh:
            break
        seen.update(fresh)
        total = re.search(r"共\s*(\d+)\s*筆", t)
        if total and len(seen) >= int(total.group(1)):
            break
    return list(seen.items())


def collect(delay: float, limit: int | None = None) -> tuple[dict, dict]:
    docs, chunks, skipped = {}, {}, []
    for cid, cat in SCOPE["categories"].items():
        items = list_category(cid, delay)
        print(f"{cat}：{len(items)} 部")
        for law_id, _ in items[:limit]:
            law = parse_law(fetch(f"{SCOPE['base']}LawContent.aspx?id={law_id}", delay), law_id, cat)
            if law is None:
                skipped.append(law_id)
                continue
            d, cs = law_chunks(law, ORIGIN, SITE)
            d["meta"]["tycg_id"] = law_id
            docs[d["folder"]] = d
            for c in cs:
                chunks[c.sha1] = c
    if skipped:
        print(f"已廢止、不收：{len(skipped)} 部")
    return docs, chunks


def run(dsn: str, model: str, dry_run: bool, fake: bool, audience: str, delay: float, force: bool,
        limit: int | None = None) -> None:
    docs, chunks = collect(delay, limit)
    chars = sum(len(c.body) for c in chunks.values())
    levels: dict[str, int] = {}
    for d in docs.values():
        levels[d["meta"]["level"]] = levels.get(d["meta"]["level"], 0) + 1
    print(f"範圍內法規：{len(docs)} 部、{len(chunks)} 段、{chars:,} 字（" + "、".join(f"{k} {v}" for k, v in levels.items()) + "）")
    empty = [d["title"] for f, d in docs.items() if not any(c.folder == f and c.chunk_no for c in chunks.values())]
    if empty:
        print(f"⚠ 沒有讀到條文（只有法規資訊段）：{len(empty)} 部，例如 " + "、".join(empty[:5]))
    if not dsn:
        print(f"估計 embedding token：約 {chars:,}～{int(chars * 1.4):,}")
        return
    if not force and not limit:
        import psycopg
        with psycopg.connect(dsn, prepare_threshold=None) as conn:
            before = conn.execute("SELECT count(*) FROM kb.documents WHERE origin = %s", (ORIGIN,)).fetchone()[0]
        if before and len(docs) < before * 0.8:
            sys.exit(f"✘ 這次只讀到 {len(docs)} 部（知識庫裡有 {before} 部），網站可能改版；不寫入。確定要更新請加 --force")
    same = skip_same_as_old(dsn, docs, lambda d: roc_short(d["meta"]["modified"]))
    if same:
        print(f"舊知識庫已有同一版本、不匯入（{len(same)} 部）：" + "、".join(docs[f]["title"] for f in same))
        for f in same:
            docs.pop(f)
        chunks = {k: c for k, c in chunks.items() if c.folder in docs}
    sync(docs, chunks, origin=ORIGIN, dsn=dsn, model=model, dry_run=dry_run, fake=fake, audience=audience,
         prune=not limit, meta_key="tycg_law_imported_at", label="桃園市法規")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dsn", default=None, help="預設讀 SUPABASE_DB_URL；沒有就只統計")
    ap.add_argument("--model", default="text-embedding-3-small")
    ap.add_argument("--audience", default=SCOPE.get("audience", "staff"), choices=["staff", "public"])
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--fake-embed", action="store_true", help="本機測試：不呼叫 OpenAI")
    ap.add_argument("--delay", type=float, default=float(SCOPE.get("delay_s", 1.5)), help="每次請求間隔秒數")
    ap.add_argument("--limit", type=int, help="每個分類只讀前 N 部（測試用；不會刪除其他法規）")
    ap.add_argument("--force", action="store_true", help="法規數突然變少時仍然更新")
    a = ap.parse_args()
    load_dotenv()
    dsn = a.dsn if a.dsn is not None else os.environ.get("SUPABASE_DB_URL", "")
    try:
        run(dsn, a.model, a.dry_run, a.fake_embed, a.audience, a.delay, a.force, a.limit)
    except (FetchError, ValueError) as e:
        sys.exit(f"✘ {e}；這次不寫入知識庫")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
