"""法規問答新舊比對（階段 ① 的驗收）。題庫與評分方式沿用舊專案 eval/（要點涵蓋率、文件命中率）。

    # 在 services/core 的環境執行（需要專案根目錄 .env 的 DATABASE_URL、SUPABASE_DB_URL、OPENAI_API_KEY）
    uv run --directory services/core python ../../eval/compare_law.py retrieval --set faq
    uv run --directory services/core python ../../eval/compare_law.py answer --set faq
    # 加 --old：同一批題目也用舊程式跑一次（舊程式讀它自己的 .env、只讀它的資料；會另外花一份模型費用）
    uv run --directory services/core python ../../eval/compare_law.py answer --set faq --old

沒有加 --old 時，和舊專案 eval/results/ 裡最近一次同模式的結果比（只讀）。
結果存在 eval/results/（.json 與並排對照的 .md）。通過標準見 docs/04 階段 ①。

舊程式的執行方式（不寫入舊專案）：DATA_DIR 指到暫存資料夾、LINE_DRY_RUN=1、不產生 __pycache__。
"""
import argparse
import json
import os
import re
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
RESULTS = HERE / "results"
OLD = Path(os.environ.get("OLD_PROJECT", r"<舊專案路徑>"))
SETS = {"multihop": "multihop_questions.json", "faq": "faq_questions.json"}
PASS_MARK = 0.6
TOLERANCE = 0.03          # 平均分數可以比舊系統低多少（LLM 每次回答不同）


# ---------- 評分（同舊專案 eval/run_eval.py）----------
def norm(s: str) -> str:
    s = s.translate(str.maketrans("０１２３４５６７８９％～", "0123456789%~"))
    return re.sub(r"[\s,，]", "", s)


def fact_hits(text: str, facts: list) -> list:
    t = norm(text)
    return [any(norm(a) in t for a in group) for group in facts]


def doc_hits(sources: list, q: dict) -> list:
    key = lambda s: norm(s.replace("（", " ").replace("）", ""))  # noqa: E731
    return [{"doc": s["doc"], "hit": any(key(s["match"]) in key(src) for src in sources)} for s in q["sources"]]


def load_questions(qset: str, ids=None) -> list:
    qs = json.loads((HERE / "questions" / SETS[qset]).read_text(encoding="utf-8"))["questions"]
    return [q for q in qs if not ids or q["id"] in ids]


# ---------- 新系統 ----------
def new_engine():
    from core.care import CareDB
    from core.config import Settings
    from core.db import make_pool
    from core.kb.pg import SupabasePgKB
    from core.law import LawEngine, LawStore
    from core.deps import _openai_embedder

    s = Settings.from_env()
    app_pool, kb_pool = make_pool(s.database_url, "eval-app"), make_pool(s.supabase_db_url, "eval-kb")
    app_pool.open(wait=True)
    kb_pool.open(wait=True)
    kb = SupabasePgKB(kb_pool, _openai_embedder(s.embed_model), s.embed_model, s.kb_hybrid)
    return LawEngine(s, kb, CareDB(app_pool), LawStore(app_pool)), s


# ---------- 舊系統（只讀執行）----------
def old_modules():
    os.environ["DATA_DIR"] = tempfile.mkdtemp(prefix="old_eval_")
    os.environ["LINE_DRY_RUN"] = "1"
    sys.path.insert(0, str(OLD))
    import kb_openai
    import line_bot
    return line_bot, kb_openai


def latest_old_result(qset: str, mode: str):
    """舊專案 eval/results 裡最近一次同模式、題數最多的結果（只讀）。"""
    suffix = {("faq", "answer"): "_faq_answer.json", ("faq", "retrieval"): "_faq_retrieval.json",
              ("multihop", "answer"): "_answer.json", ("multihop", "retrieval"): "_retrieval.json"}[(qset, mode)]
    files = [p for p in sorted((OLD / "eval" / "results").glob("*" + suffix))
             if qset == "faq" or "_faq_" not in p.name]
    best = None
    for p in reversed(files):
        d = json.loads(p.read_text(encoding="utf-8"))
        if best is None or len(d["rows"]) > len(best[1]["rows"]):
            best = (p.name, d)
        if len(d["rows"]) >= 20:
            break
    return best


# ---------- 模式 ----------
def run_retrieval(qs, use_old: bool) -> dict:
    eng, s = new_engine()
    old_kb = None
    if use_old:
        _, kb_openai = old_modules()
        old_kb = kb_openai.OpenAIKB()
    rows = []
    for q in qs:
        ps = eng.kb.search(q["question"], s.kb_top_n, s.kb_threshold)
        docs = doc_hits([p.source for p in ps], q)
        facts = fact_hits("\n".join(p.text for p in ps), q["facts"])
        row = {"id": q["id"], "doc_recall": round(sum(d["hit"] for d in docs) / len(docs), 3), "docs": docs,
               "fact_in_passages": round(sum(facts) / len(facts), 3), "sources": [p.source for p in ps]}
        if old_kb:
            ops = old_kb.search(q["question"], s.kb_top_n, s.kb_threshold)
            od = doc_hits([p["source"] for p in ops], q)
            row["old"] = {"doc_recall": round(sum(d["hit"] for d in od) / len(od), 3),
                          "sources": [p["source"] for p in ops]}
        rows.append(row)
        print(f"第 {q['id']:>2} 題  新 文件命中 {row['doc_recall']:.0%}" +
              (f"｜舊 {row['old']['doc_recall']:.0%}" if old_kb else ""))
    avg = lambda k, rs: round(sum(r[k] for r in rs) / len(rs), 3)  # noqa: E731
    out = {"mode": "retrieval", "rows": rows, "doc_recall": avg("doc_recall", rows),
           "fact_in_passages": avg("fact_in_passages", rows), "top_n": s.kb_top_n, "threshold": s.kb_threshold,
           "embed_model": s.embed_model}
    if old_kb:
        out["old_doc_recall"] = avg("doc_recall", [r["old"] for r in rows])
    return out


def run_answer(qs, use_old: bool) -> dict:
    eng, s = new_engine()
    bot = None
    if use_old:
        line_bot, _ = old_modules()
        bot = line_bot.Bot(line_bot.Config())
    rows = []
    for q in qs:
        t0 = time.time()
        try:
            r = eng.answer_law(q["question"])
            text, tools, srcs = r["text"], r["tools"], r["sources"]
        except Exception as e:                       # 單題失敗不影響其他題
            text, tools, srcs = f"[錯誤] {e}", [], []
        hits = fact_hits(text, q["facts"])
        row = {"id": q["id"], "score": round(sum(hits) / len(hits), 3), "text": text, "tools": tools,
               "sources": [x["source"] for x in srcs], "seconds": round(time.time() - t0, 1)}
        row["passed"] = row["score"] >= PASS_MARK
        if bot:
            try:
                o = bot.answer_law(q["question"])
                otext, osrc = o["text"], [x["source"] for x in o["sources"]]
            except Exception as e:
                otext, osrc = f"[錯誤] {e}", []
            ohits = fact_hits(otext, q["facts"])
            row["old"] = {"score": round(sum(ohits) / len(ohits), 3), "text": otext, "sources": osrc}
        rows.append(row)
        print(f"第 {q['id']:>2} 題  新 {row['score']:.0%}" + (f"｜舊 {row['old']['score']:.0%}" if bot else "") +
              f"（{row['seconds']} 秒）")
    out = {"mode": "answer", "rows": rows, "passed": sum(r["passed"] for r in rows),
           "avg_score": round(sum(r["score"] for r in rows) / len(rows), 3), "model": s.openai_model, "embed_model": s.embed_model, "hybrid": s.kb_hybrid,
           "effort": s.reasoning_effort, "top_n": s.kb_top_n, "threshold": s.kb_threshold}
    if bot:
        out["old_avg_score"] = round(sum(r["old"]["score"] for r in rows) / len(rows), 3)
    return out


def verdict(result: dict, qset: str, qs: list) -> list[str]:
    """依 docs/04 的通過標準判斷，回傳要寫進報告的幾行。"""
    lines = []
    key = "avg_score" if result["mode"] == "answer" else "doc_recall"
    old_avg = result.get("old_" + key)
    base_name = "同一次執行的舊系統"
    old_rows = {}
    if old_avg is None:
        base = latest_old_result(qset, result["mode"])
        if base:
            base_name = f"舊專案 eval/results/{base[0]}"
            ids = {q["id"] for q in qs}
            rows = [r for r in base[1]["rows"] if r["id"] in ids]
            if rows:
                k = "score" if result["mode"] == "answer" else "doc_recall"
                old_avg = round(sum(r[k] for r in rows) / len(rows), 3)
                old_rows = {r["id"]: r[k] for r in rows}
    else:
        k = "score" if result["mode"] == "answer" else "doc_recall"
        old_rows = {r["id"]: r["old"][k] for r in result["rows"]}
    new_avg = result[key]
    if old_avg is None:
        return ["（找不到舊系統的基準，只列新系統結果）"]
    ok = new_avg >= old_avg - TOLERANCE
    lines.append(f"新 {new_avg:.1%}／舊 {old_avg:.1%}（基準：{base_name}；容許 −{TOLERANCE:.0%}）→ {'✔ 通過' if ok else '✘ 未通過'}")
    k = "score" if result["mode"] == "answer" else "doc_recall"
    zero = [r["id"] for r in result["rows"] if r[k] == 0 and old_rows.get(r["id"], 0) >= PASS_MARK]
    if zero:
        lines.append(f"✘ 舊系統通過、新系統掛零的題目：{zero}")
    worse = [r["id"] for r in result["rows"] if r["id"] in old_rows and r[k] < old_rows[r["id"]]]
    if worse:
        lines.append(f"比舊系統低的題目：{worse}")
    return lines


def save(result: dict, qset: str, qs: list) -> Path:
    RESULTS.mkdir(exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d_%H%M")
    name = f"{stamp}_{qset}_{result['mode']}"
    v = verdict(result, qset, qs)
    result["verdict"] = v
    (RESULTS / f"{name}.json").write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    md = [f"# 法規問答新舊比對：{qset} / {result['mode']}（{stamp}）", "", *[f"- {x}" for x in v], ""]
    byid = {q["id"]: q for q in qs}
    for r in result["rows"]:
        q = byid[r["id"]]
        if result["mode"] == "answer":
            md += [f"## 第 {r['id']} 題：{q['question']}", "", f"新系統 {r['score']:.0%}（工具：{'、'.join(r['tools'])}）", "",
                   r["text"], "", "出處：" + "；".join(r["sources"]), ""]
            if "old" in r:
                md += [f"舊系統 {r['old']['score']:.0%}", "", r["old"]["text"], "", "出處：" + "；".join(r["old"]["sources"]), ""]
            md += ["標準答案：" + q.get("answer", ""), ""]
        else:
            md += [f"## 第 {r['id']} 題：{q['question']}", "", f"新 文件命中 {r['doc_recall']:.0%}：" + "；".join(r["sources"]), ""]
            if "old" in r:
                md += [f"舊 文件命中 {r['old']['doc_recall']:.0%}：" + "；".join(r["old"]["sources"]), ""]
    (RESULTS / f"{name}.md").write_text("\n".join(md), encoding="utf-8")
    return RESULTS / f"{name}.md"


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("mode", choices=("retrieval", "answer"))
    ap.add_argument("--set", dest="qset", choices=tuple(SETS), default="faq")
    ap.add_argument("--ids", help="只跑部分題目，例如 1,5,7")
    ap.add_argument("--old", action="store_true", help="同時執行舊系統（另外花一份模型費用）")
    a = ap.parse_args()
    qs = load_questions(a.qset, {int(x) for x in a.ids.split(",")} if a.ids else None)
    result = run_retrieval(qs, a.old) if a.mode == "retrieval" else run_answer(qs, a.old)
    path = save(result, a.qset, qs)
    print("\n" + "\n".join(result["verdict"]))
    print(f"報告：{path.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
