"""逐題檢索快照與比較（2026-11-29，docs/16「測試紀錄」）：FAQ 20 題、多跳 20 題 × 三種範圍
（只查舊文件、長照文件組、民眾版只查 public），記下每題的文件命中率與要點涵蓋率，用來確認改檢索程式後哪幾題變了。
只檢索、不呼叫回答模型；題庫同 compare_law.py（題目不含個資）。

    # 1. 改程式前存一份快照（存到專案以外的暫存資料夾，不進 git）
    railway run -e production -s core -- uv run --directory services/core python ../../eval/kb_perq.py snap <暫存>/before.json
    # 2. 改程式後再存一份，然後比較
    railway run -e production -s core -- uv run --directory services/core python ../../eval/kb_perq.py snap <暫存>/after.json
    uv run --directory services/core python ../../eval/kb_perq.py diff <暫存>/before.json <暫存>/after.json
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from compare_law import doc_hits, fact_hits, load_questions  # noqa: E402


def snap(path: str) -> None:
    from core.config import Settings
    from core.db import make_pool
    from core.deps import _openai_embedder
    from core.kb.pg import DOC_ORIGINS, SupabasePgKB

    s = Settings.from_env()
    pool = make_pool(os.environ["SUPABASE_DB_URL"], "kb-perq")
    pool.open(wait=True)
    kb = SupabasePgKB(pool, _openai_embedder(s.embed_model), s.embed_model, s.kb_hybrid)
    out = {}
    for qset in ("faq", "multihop"):
        for q in load_questions(qset):
            for mode, kw in (("old", {"origins": ("old",)}), ("docs", {"origins": DOC_ORIGINS}),
                             ("public", {"audiences": ("public",)})):
                ps = kb.search(q["question"], s.kb_top_n, s.kb_threshold, **kw)
                d = doc_hits([p.source for p in ps], q)
                f = fact_hits("\n".join(p.text for p in ps), q["facts"])
                out[f"{qset}{q['id']}:{mode}"] = [round(sum(x["hit"] for x in d) / len(d), 3), round(sum(f) / len(f), 3)]
    Path(path).write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    print(f"已存 {len(out)} 個結果：{path}")


def diff(a_path: str, b_path: str) -> None:
    a = json.loads(Path(a_path).read_text(encoding="utf-8"))
    b = json.loads(Path(b_path).read_text(encoding="utf-8"))
    changed = [k for k in a if a[k] != b.get(k)]
    print(f"{len(a)} 個結果中有 {len(changed)} 個不同")
    for k in changed:
        (d0, f0), (d1, f1) = a[k], b[k]
        tag = "變好" if d1 >= d0 and f1 >= f0 else "變差" if d1 <= d0 and f1 <= f0 else "有好有壞"
        print(f"  {k:16s} 文件 {d0:.0%}→{d1:.0%}  要點 {f0:.0%}→{f1:.0%}  {tag}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    if len(sys.argv) == 3 and sys.argv[1] == "snap":
        snap(sys.argv[2])
    elif len(sys.argv) == 4 and sys.argv[1] == "diff":
        diff(sys.argv[2], sys.argv[3])
    else:
        sys.exit(__doc__)
