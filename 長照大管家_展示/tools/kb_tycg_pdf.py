"""桃園市政府衛生局長期照護網（care.tycg.gov.tw）的 PDF → 知識庫：衛生福利部函釋專區、A單位聯繫會議。見 docs/16 階段 B、D。

- 範圍：shared/kb_scope.json 的 tycg_pdf（2026-11-29 使用者選：長照函釋持續更新、桃園 A 單位聯繫會議）。
- 只處理知識庫還沒有的檔案：
  1. 檔案 SHA-1 和 kb.documents.source_sha1 比對（舊專案匯入的 200 份也有這個值）；
  2. 函釋再用「文號」（例：1151963257）、會議用「年度＋季別＋紀錄／資料」比對已有文件的標題，網站重新上傳的同一份文件不會重複匯入。
- 清理：**不重寫清理流程**（CLAUDE.md 第 4 條），用舊專案的 kb_ingest.py 只讀執行；輸入、輸出都放舊專案以外的暫存資料夾，
  以 python -B 執行（不產生 __pycache__），不裝 python-dotenv（不會讀舊專案的 .env）。掃描頁用 OpenAI 視覺模型轉文字（gpt-4.1-mini）。
- 標題照舊專案的規則：函釋「機關日期字號：主旨」，附件「附件n｜函釋標題」，會議用網站上的名稱。
- origin='tycg_pdf'、audience 照範圍設定（staff）；只新增，不刪除（網站拿掉的舊檔案仍保留在知識庫）。
- 要用到舊專案，不能在 Railway cron 跑：要更新時在本機執行（OPENAI_API_KEY、SUPABASE_DB_URL 由 railway run 注入）。

用法（在 tools 目錄）：
    uv run python kb_tycg_pdf.py --old "<舊專案資料夾>" --dry-run        # 下載、比對，列出會新增哪些檔案（不清理、不寫資料庫）
    uv run python kb_tycg_pdf.py --old "<舊專案資料夾>"                  # 清理並匯入
本機測試可加 --dsn <本機知識庫> --fake-embed --ocr none（不呼叫 OpenAI）。
"""
import argparse
import hashlib
import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from dataclasses import dataclass
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

from kb_import import collect as collect_output
from kb_import import load_dotenv
from kb_sync import sync

ROOT = Path(__file__).resolve().parent.parent
SCOPE = json.loads((ROOT / "shared" / "kb_scope.json").read_text(encoding="utf-8"))["tycg_pdf"]
ORIGIN = "tycg_pdf"
SITE = "桃園市政府衛生局長期照護網"
UA = "Mozilla/5.0 (compatible; daguanjia-kb-sync/1.0)"
OCR_MODEL = "gpt-4.1-mini"          # 同舊專案預設


@dataclass
class Item:
    kind: str           # 函釋／會議
    title: str
    url: str
    page: str           # 列在哪一頁
    key: str = ""       # 文號或「113年第1季紀錄」，比對是否已有
    data: bytes = b""

    @property
    def sha1(self) -> str:
        return hashlib.sha1(self.data).hexdigest()


def _get(url: str) -> bytes:
    """care.tycg.gov.tw 用 Python 的 HTTP 用戶端常會讀到一半停住（2026-11-29 實測；curl 正常），有 curl 就用 curl。"""
    curl = shutil.which("curl")
    if curl:
        r = subprocess.run([curl, "-sS", "-f", "-L", "--http1.1", "-H", "Connection: close", "-A", UA, "-m", "120", url],
                           capture_output=True)
        if r.returncode != 0:
            raise RuntimeError((r.stderr or b"").decode("utf-8", "replace").strip()[:200] or f"curl 代碼 {r.returncode}")
        return r.stdout
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Connection": "close"})
    return urllib.request.urlopen(req, timeout=120).read()


def fetch(url: str, delay: float, tries: int = 3) -> bytes:
    last = None
    for i in range(tries):
        time.sleep(delay)
        try:
            return _get(url)
        except Exception as e:                      # noqa: BLE001  網路錯誤一律重試
            last = e
            time.sleep(5 * (i + 1))
    raise RuntimeError(f"讀取失敗：{url}（{last}）")


def text_of(fragment: str) -> str:
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", "", fragment))).strip()


def doc_no(s: str) -> str:
    """文號：「衛部顧字第1151963257號」→ 1151963257（含 A、C 等字尾）。"""
    m = re.search(r"字第\s*([0-9]{7,}[A-Z]?)\s*號", s)
    return m.group(1) if m else ""


def meeting_key(s: str) -> str:
    m = re.search(r"(\d{3})\s*年\s*第\s*(\d)\s*季", s)
    kind = "紀錄" if re.search(r"紀錄|記錄", s) else "資料" if "資料" in s else ""
    return f"{m[1]}年第{m[2]}季{kind}" if m and kind else ""


def parse_rulings(page_html: str, page_url: str) -> list[Item]:
    """函釋專區：每個 <li> 是一份函釋，第一個連結是函，後面的連結是附件。"""
    out = []
    for li in re.findall(r"<li[^>]*>(.*?)</li>", page_html, re.S):
        links = re.findall(r'<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>', li, re.S)
        links = [(html.unescape(h), text_of(t)) for h, t in links if SCOPE["file_host"] in h]
        if not links:
            continue
        whole = text_of(li)
        head = links[0][1]
        subject = whole[len(head):] if whole.startswith(head) else whole
        subject = re.sub(r"^[\s\-－–—:：]+", "", subject)
        subject = re.split(r"[，,]?\s*(?:附件\s*\d|桃園市政府函文|檢附)", subject)[0].strip(" 。.，,")
        subject = re.sub(r"\.pdf$", "", subject, flags=re.I)
        title = (re.sub(r"\.pdf$", "", head, flags=re.I) + (f"：{subject}" if subject else "")).strip()
        key = doc_no(title)
        out.append(Item("函釋", title, links[0][0], page_url, key))
        for n, (h, t) in enumerate(links[1:], start=1):
            label = re.match(r"附件\s*(\d+)", t)
            out.append(Item("函釋", f"附件{label.group(1) if label else n}｜{title}", h, page_url,
                            f"{key}#附件{label.group(1) if label else n}" if key else ""))
    return out


def parse_meetings(page_html: str, page_url: str) -> list[Item]:
    out = []
    for h, t in re.findall(r'<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>', page_html, re.S):
        h, t = html.unescape(h), text_of(t)
        if SCOPE["file_host"] not in h or "聯繫會議" not in t:      # 同一頁還有「視訊會議網站操作教學」等
            continue
        title = re.sub(r"\s*[（(]含附件[)）]|\.pdf$", "", t, flags=re.I).strip()
        out.append(Item("會議", title, h, page_url, meeting_key(title)))
    return out


def list_items(delay: float) -> list[Item]:
    items = []
    for url, kind in SCOPE["pages"].items():
        page = fetch(url, delay).decode("utf-8", "replace")
        found = parse_rulings(page, url) if kind == "函釋" else parse_meetings(page, url)
        print(f"{kind}：網站列出 {len(found)} 個檔案（{url}）")
        if not found:
            raise RuntimeError(f"{url} 沒有找到任何檔案，網站可能改版")
        items += found
    return [x for x in items if x.url.lower().endswith(".pdf")]


def known(dsn: str) -> tuple[set[str], list[str]]:
    """知識庫已有的檔案 SHA-1、所有文件標題（比對文號、季別用）。"""
    with psycopg.connect(dsn, prepare_threshold=None, row_factory=dict_row) as conn:
        rows = conn.execute("SELECT title, source_sha1, meta->>'site_key' AS k FROM kb.documents").fetchall()
    return {r["source_sha1"] for r in rows if r["source_sha1"]}, [r["title"] + " " + (r["k"] or "") for r in rows]


def is_known(it: Item, shas: set[str], titles: list[str]) -> bool:
    if it.sha1 in shas:
        return True
    if not it.key:
        return False
    if it.kind == "函釋":
        no, _, att = it.key.partition("#")
        return any(no in t and (("附件" + att[2:]) in t if att else not t.startswith("附件")) for t in titles)
    mk = meeting_key(it.key)
    return any("聯繫會議" in t and meeting_key(t) == mk for t in titles)


def safe_name(s: str, n: int = 80) -> str:
    return re.sub(r'[\\/:*?"<>|\s]+', "_", s)[:n].strip("_")


def ingest(old: Path, items: list[Item], work: Path, ocr: str, model: str) -> Path:
    """用舊專案 kb_ingest.py 只讀執行，回傳輸出資料夾。"""
    src, out = work / "src", work / "out"
    src.mkdir(parents=True)
    titles = {}
    for it in items:
        name = safe_name(it.title) + ".pdf"
        (src / name).write_bytes(it.data)
        titles[name] = it.title
    (src / "_titles.json").write_text(json.dumps(titles, ensure_ascii=False, indent=1), encoding="utf-8")
    script = old / "kb_ingest.py"
    if not script.is_file():
        sys.exit(f"✘ 找不到 {script}")
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONIOENCODING": "utf-8"}
    cmd = ["uv", "run", "--no-project", "--python", "3.12", "--with", "pdfplumber", "--with", "openai",
           "python", "-B", str(script), str(src), str(out), "--ocr", ocr, "--model", model]
    print(f"清理 {len(items)} 個檔案（舊專案 kb_ingest.py，只讀執行；--ocr {ocr}）…")
    r = subprocess.run(cmd, cwd=work, env=env)
    if r.returncode != 0:
        sys.exit("✘ 清理失敗，這次不寫入知識庫")
    return out


def run(old: Path, dsn: str, model: str, dry_run: bool, fake: bool, audience: str, delay: float, ocr: str,
        keep: Path | None) -> None:
    if not dsn:
        sys.exit("✘ 沒有設定 SUPABASE_DB_URL（要比對知識庫已有哪些檔案）")
    items = list_items(delay)
    shas, titles = known(dsn)
    new: list[Item] = []
    seen: set[str] = set()
    for it in items:
        if it.key and is_known(it, set(), titles):         # 標題就比得出來的不用下載
            continue
        it.data = fetch(it.url, delay)
        if it.sha1 in seen or is_known(it, shas, titles):
            continue
        seen.add(it.sha1)
        new.append(it)
    print(f"知識庫還沒有的檔案：{len(new)} 個")
    for it in new:
        print(f"  ・[{it.kind}] {it.title[:70]}（{len(it.data) // 1024} KB）")
    if dry_run or not new:
        return
    work = keep or Path(tempfile.mkdtemp(prefix="kb_tycg_pdf_"))
    try:
        out = ingest(old, new, work, ocr, OCR_MODEL)
        docs, chunks = collect_output(out)
        by_sha = {it.sha1: it for it in new}
        rename = {}
        for folder, d in list(docs.items()):
            it = by_sha.get(d["source_sha1"])
            if not it:
                continue
            nf = f"{ORIGIN}:{d['source_sha1'][:12]}"
            rename[folder] = nf
            d["meta"] = {**d["meta"], "origin": ORIGIN, "site": SITE, "url": it.url, "page": it.page,
                         "category": it.kind, "site_key": it.key}
            d["source_file"] = it.url
            docs[nf] = docs.pop(folder)
        for c in chunks.values():
            c.folder = rename.get(c.folder, c.folder)
        docs = {f: d for f, d in docs.items() if f.startswith(f"{ORIGIN}:")}
        chunks = {k: c for k, c in chunks.items() if c.folder in docs}
        print(f"清理完成：{len(docs)} 份文件、{len(chunks)} 段")
        sync(docs, chunks, origin=ORIGIN, dsn=dsn, model=model, dry_run=False, fake=fake, audience=audience,
             prune=False, meta_key="tycg_pdf_imported_at", label="長照網 PDF")
    finally:
        if keep is None:
            shutil.rmtree(work, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--old", required=True, help="舊專案資料夾（只讀；用它的 kb_ingest.py 清理 PDF）")
    ap.add_argument("--dsn", default=None, help="預設讀 SUPABASE_DB_URL")
    ap.add_argument("--model", default="text-embedding-3-small")
    ap.add_argument("--audience", default=SCOPE.get("audience", "staff"), choices=["staff", "public"])
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--fake-embed", action="store_true", help="本機測試：不呼叫 OpenAI 算 embedding")
    ap.add_argument("--ocr", default="all", choices=["all", "scan", "none"], help="掃描頁要不要送視覺模型（預設 all，同舊專案）")
    ap.add_argument("--delay", type=float, default=float(SCOPE.get("delay_s", 1.5)))
    ap.add_argument("--keep", type=Path, help="保留清理的中間檔在這個資料夾（要在新專案以外、而且不存在）")
    a = ap.parse_args()
    load_dotenv()
    old = Path(a.old).resolve()
    if a.keep and (a.keep.exists() or old in a.keep.resolve().parents or ROOT in a.keep.resolve().parents):
        sys.exit("✘ --keep 要是不存在、而且在舊專案與新專案以外的資料夾")
    dsn = a.dsn if a.dsn is not None else os.environ.get("SUPABASE_DB_URL", "")
    try:
        run(old, dsn, a.model, a.dry_run, a.fake_embed, a.audience, a.delay, a.ocr, a.keep)
    except RuntimeError as e:
        sys.exit(f"✘ {e}；這次不寫入知識庫")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
