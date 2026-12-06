"""全國法規資料庫（法務部）公開資料 → 知識庫（kb schema），一條一段。見 docs/16。

- 範圍：shared/kb_scope.json 的「衛生福利部」分類（社福、長照、醫療；2026-11-28 使用者確認 12 類），現行法規，廢止的不收。
- 來源：https://law.moj.gov.tw/api/ch/law/json、/api/ch/order/json（政府資料開放授權條款第 1 版，每週五更新；出處註明「全國法規資料庫」）。
- 切段：一條一段（太長的條文以 3000 字為上限分段）；每部法規另有一段「法規資訊」（名稱、修正日期、施行說明、前言、附件名稱）。
  段落格式同舊知識庫的法規：【文件：名稱｜民國修正日期｜法規】【位置：章節】＋條文；出處「法規名稱 第 N 條」。
- 只管全國法規資料庫來源的文件（kb.documents.origin='moj'，audience 照範圍設定，預設 staff＝只有個管師查得到）；
  不碰舊專案匯入的文件（tools/kb_import.py，origin='old'）。
- 增量：用內容雜湊，只替新增、修正的條文算 embedding；法規廢止或移出範圍時，從知識庫刪除。
- 舊知識庫（PDF）已經有、而且修正日期相同的法規不匯入（避免同一條文出現兩次）；法規之後修正了，才匯入新版。

用法（在 tools 目錄）：
    uv run python kb_laws.py --download --dry-run                    # 下載最新資料，只看會匯入多少（不寫資料庫）
    uv run python kb_laws.py --zip ch_law.zip --zip ch_order.zip --dry-run   # 用已下載的 ZIP
    uv run python kb_laws.py --download                              # 正式匯入（SUPABASE_DB_URL 要用可寫入的帳號）
本機測試可加 --dsn <本機知識庫> --fake-embed（不呼叫 OpenAI）。
"""
import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
import time
import urllib.request
import zipfile
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from kb_import import load_dotenv
from kb_sync import skip_same_as_old, sync

ROOT = Path(__file__).resolve().parent.parent
SCOPE = json.loads((ROOT / "shared" / "kb_scope.json").read_text(encoding="utf-8"))["moj"]
MAX_CHARS = 3000                 # 一段的上限（全部條文中超過的只有少數幾條）
ORIGIN = "moj"
SITE = "全國法規資料庫"


@dataclass
class Chunk:
    folder: str
    chunk_no: int
    doc: str
    page: int
    path: str
    source: str
    text: str
    body: str

    @property
    def sha1(self) -> str:
        return hashlib.sha1(self.body.encode()).hexdigest()


def roc_date(yyyymmdd: str) -> str:
    """20260923 → 民國 115 年 09 月 23 日（同舊知識庫法規的寫法）。"""
    m = re.fullmatch(r"(\d{4})(\d{2})(\d{2})", (yyyymmdd or "").strip())
    return f"民國 {int(m[1]) - 1911} 年 {m[2]} 月 {m[3]} 日" if m else ""


def clean(s: str) -> str:
    """去掉每行前後空白與多餘空行；保留換行（款、目的條列）。"""
    lines = [ln.strip() for ln in (s or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")]
    return "\n".join(ln for ln in lines if ln)


def article_no(no: str) -> int:
    """「第 18 條」「第 18-1 條」→ 18（kb.chunks.page 是整數，給排序用）。"""
    m = re.search(r"(\d+)", no or "")
    return int(m[1]) if m else 0


def split_long(text: str, limit: int = MAX_CHARS) -> list[str]:
    """超過上限的條文依行切開（一行本身超過就硬切）。"""
    if len(text) <= limit:
        return [text]
    parts, cur = [], ""
    for ln in text.split("\n"):
        while len(ln) > limit:
            if cur:
                parts.append(cur)
                cur = ""
            parts.append(ln[:limit])
            ln = ln[limit:]
        if cur and len(cur) + 1 + len(ln) > limit:
            parts.append(cur)
            cur = ""
        cur = f"{cur}\n{ln}" if cur else ln
    if cur:
        parts.append(cur)
    return parts


def in_scope(law: dict, scope: dict = SCOPE) -> bool:
    cat = law.get("LawCategory") or ""
    if law.get("LawAbandonNote") or cat.startswith("廢止"):
        return False
    parts = cat.split("＞")
    return len(parts) >= 3 and parts[1] == scope["ministry"] and parts[-1] in scope["categories"]


def pcode_of(law: dict) -> str:
    q = parse_qs(urlparse(law.get("LawURL") or "").query)
    return (q.get("pcode") or q.get("id") or [""])[0] or \
        hashlib.sha1(law.get("LawName", "").encode()).hexdigest()[:10]


def law_chunks(law: dict, origin: str = ORIGIN, site: str = SITE) -> tuple[dict, list[Chunk]]:
    """一部法規 → (文件資料, 段落)。law 用全國法規資料庫 JSON 的欄位；其他來源（桃園市法規）轉成同樣的欄位再呼叫。"""
    name = law["LawName"].strip()
    pcode = pcode_of(law)
    folder = f"{origin}:{pcode}"
    date = roc_date(law.get("LawModifiedDate", ""))
    head = f"【文件：{name}｜{date}｜法規】" if date else f"【文件：{name}｜法規】"
    cat = (law.get("LawCategory") or "").split("＞")[-1]
    info = [f"法規名稱：{name}", f"法規類別：{law.get('LawLevel', '')}（{cat}）"]
    if date:
        info.append(f"修正日期：{date}")
    if law.get("LawEffectiveNote"):
        info.append("施行說明：" + clean(law["LawEffectiveNote"]).replace("\n", ""))
    info += law.get("_info") or []                   # 其他來源補充的欄位（例如桃園市法規的公發布日、發文字號）
    if law.get("LawForeword"):
        info.append("前言：" + clean(law["LawForeword"]))
    files = [a.get("FileName", "").strip() for a in law.get("LawAttachements") or [] if a.get("FileName")]
    if files:
        info.append(f"附件（請到{site}查看）：" + "、".join(files))
    info.append(f"資料來源：{site} {law.get('LawURL', '')}")
    chunks = [Chunk(folder, 0, name, 0, "", f"{name} 法規資訊", "\n".join(info), f"{head}\n" + "\n".join(info))]
    path = ""
    for a in law.get("LawArticles") or []:
        if a.get("ArticleType") == "C":
            path = re.sub(r"\s+", " ", (a.get("ArticleContent") or "").strip())
            continue
        if a.get("ArticleType") != "A":
            continue
        no = re.sub(r"\s+", " ", (a.get("ArticleNo") or "").strip())
        content = clean(a.get("ArticleContent"))
        if not content:
            continue
        parts = split_long(content)
        for i, part in enumerate(parts):
            label = no + (f"（續 {i}）" if i else "")
            text = f"{label}\n{part}" if label else part
            body = head + (f"\n【位置：{path}】" if path else "") + f"\n{text}"
            chunks.append(Chunk(folder, len(chunks), name, article_no(no), path,
                                f"{name} {label}".strip(), text, body))
    doc = {"folder": folder, "title": name, "source_file": law.get("LawURL", ""),
           "source_sha1": hashlib.sha1("".join(c.body for c in chunks).encode()).hexdigest(),
           "meta": {"origin": origin, "site": site, "pcode": pcode, "level": law.get("LawLevel", ""), "category": cat,
                    "modified": law.get("LawModifiedDate", ""), "url": law.get("LawURL", ""), "attachments": files}}
    return doc, chunks


def roc_short(yyyymmdd: str) -> str:
    """20210609 → 110年06月09日（舊知識庫 meta.json 的 date 寫法）。"""
    m = re.fullmatch(r"(\d{4})(\d{2})(\d{2})", (yyyymmdd or "").strip())
    return f"{int(m[1]) - 1911}年{m[2]}月{m[3]}日" if m else ""


def read_zip(path: Path) -> list[dict]:
    z = zipfile.ZipFile(path)
    name = next(n for n in z.namelist() if n.lower().endswith(".json"))
    return json.loads(z.read(name).decode("utf-8-sig"))["Laws"]


def download(dest: Path) -> list[Path]:
    """下載法律、命令兩個 ZIP（伺服器偶爾回 500，重試 3 次）。"""
    out = []
    for key in ("law_url", "order_url"):
        url = SCOPE[key]
        p = dest / (url.rstrip("/").split("/")[-2] + ".zip")
        for i in range(3):
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "kb-laws/1.0"})
                with urllib.request.urlopen(req, timeout=600) as r:
                    data = r.read()
                if data[:2] == b"PK":
                    p.write_bytes(data)
                    break
            except Exception as e:  # noqa: BLE001
                print(f"  下載失敗（{i + 1}／3）：{type(e).__name__}")
            time.sleep(10)
        else:
            sys.exit(f"✘ 下載失敗：{url}")
        print(f"已下載 {url}（{p.stat().st_size // 1024:,} KB）")
        out.append(p)
    return out


def collect(zips: list[Path]) -> tuple[dict[str, dict], dict[str, Chunk]]:
    docs, chunks = {}, {}
    for z in zips:
        for law in read_zip(z):
            if not in_scope(law):
                continue
            d, cs = law_chunks(law)
            docs[d["folder"]] = d
            for c in cs:
                chunks[c.sha1] = c
    return docs, chunks


def run(zips: list[Path], dsn: str, model: str, dry_run: bool, fake: bool, audience: str) -> None:
    docs, chunks = collect(zips)
    chars = sum(len(c.body) for c in chunks.values())
    by_cat: dict[str, int] = {}
    for d in docs.values():
        by_cat[d["meta"]["category"]] = by_cat.get(d["meta"]["category"], 0) + 1
    print(f"範圍內法規：{len(docs)} 部、{len(chunks)} 段、{chars:,} 字")
    print("  " + "、".join(f"{k} {v}" for k, v in sorted(by_cat.items(), key=lambda x: -x[1])))
    if not dsn:
        print(f"估計 embedding token：約 {chars:,}～{int(chars * 1.4):,}（中文約 1～1.4 token／字）")
        return
    same = skip_same_as_old(dsn, docs, lambda d: roc_short(d["meta"]["modified"]))
    if same:
        print(f"舊知識庫已有同一版本、不匯入（{len(same)} 部）：" + "、".join(docs[f]["title"] for f in same))
        for f in same:
            docs.pop(f)
        chunks = {k: c for k, c in chunks.items() if c.folder in docs}
    sync(docs, chunks, origin=ORIGIN, dsn=dsn, model=model, dry_run=dry_run, fake=fake, audience=audience,
         prune=True, meta_key="moj_imported_at", label="法規")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--zip", action="append", default=[], help="已下載的法律／命令 ZIP（可給兩次）")
    ap.add_argument("--download", action="store_true", help="下載最新的法律、命令 ZIP（存到暫存資料夾）")
    ap.add_argument("--dsn", default=None, help="預設讀 SUPABASE_DB_URL；沒有就只統計")
    ap.add_argument("--model", default="text-embedding-3-small")
    ap.add_argument("--audience", default=SCOPE.get("audience", "staff"), choices=["staff", "public"])
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--fake-embed", action="store_true", help="本機測試：不呼叫 OpenAI")
    a = ap.parse_args()
    load_dotenv()
    zips = [Path(z) for z in a.zip]
    if a.download:
        zips = download(Path(tempfile.mkdtemp(prefix="kb_laws_")))
    if not zips:
        ap.error("需要 --zip 或 --download")
    dsn = a.dsn if a.dsn is not None else os.environ.get("SUPABASE_DB_URL", "")
    run(zips, dsn, a.model, a.dry_run, a.fake_embed, a.audience)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
