"""知識庫擴大後的檢索檢查（docs/16）。只檢索、不呼叫回答模型。core 的個管師法規查詢分兩組查（core/law/engine.py）：
長照文件（DOC_ORIGINS：舊專案 PDF＋桃園長照網函釋、會議）取前 kb_top_n 段，法規條文（LAW_ORIGINS：全國＋桃園市法規）取前 LAW_EXTRA 段。

1. 長照題（FAQ 20、多跳 20，題庫同 compare_law.py）：只查舊文件 vs 長照文件組（加上新的函釋、會議），文件命中率、要點涵蓋率不能明顯下降。
2. 醫療、社福題（EXTRA）與桃園市法規題（TYCG）：法規組前 LAW_EXTRA 段有沒有出現該找到的法規。

    # 指到要檢查的知識庫（例如正式知識庫或本機用真向量建好的資料庫），embedding 用 OPENAI_API_KEY
    SUPABASE_DB_URL=<知識庫> uv run --directory services/core python ../../eval/kb_scope_check.py
結果只印在畫面上（題目本身不含個資）。
"""
import os
import sys
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from compare_law import doc_hits, fact_hits, load_questions  # noqa: E402

EXTRA = [
    ("醫院的病歷要保存多久？", "醫療法"),
    ("護理人員執業要向哪個機關登記？", "護理人員法"),
    ("預立醫療決定需要哪些人在場見證？", "病人自主權利法"),
    ("簽署不施行心肺復甦術意願書有什麼條件？", "安寧緩和醫療條例"),
    ("醫師可以在執業登記以外的地方看診嗎？", "醫師法"),
    ("中低收入老人生活津貼的申請資格是什麼？", "中低收入老人生活津貼"),
    ("哪些人員知道老人受虐要通報？", "老人福利法"),
    ("全民健保的部分負擔怎麼規定？", "全民健康保險法"),
    ("嚴重精神病人強制住院的程序是什麼？", "精神衛生法"),
    ("低收入戶的資格怎麼認定？", "社會救助法"),
    ("身心障礙者生活補助的發給標準？", "身心障礙者生活補助"),
    ("護理之家的設置標準有哪些規定？", "護理機構"),
]
# 桃園市法規（2026-11-29 階段 C）：題目用一般說法，看法規組前幾段有沒有桃園市的那部法規
TYCG = [
    ("桃園市的遊民由哪些局處負責安置輔導？", "桃園市遊民安置輔導自治條例"),
    ("桃園市弱勢兒童的醫療費用可以申請補助嗎？", "桃園市弱勢兒童及少年生活扶助與醫療費用補助辦法"),
    ("桃園市兒童及少年家庭寄養有哪些規定？", "桃園市兒童及少年家庭寄養辦法"),
    ("桃園市性侵害被害人可以申請哪些補助？", "桃園市性侵害被害人補助辦法"),
    ("桃園市營業衛生管理有哪些規定？", "桃園市營業衛生管理自治條例"),
    ("在桃園檢舉違反食品衛生法規有獎金嗎？", "桃園市檢舉違反食品衛生法規案件處理及獎勵辦法"),
]


def main():
    from core.config import Settings
    from core.db import make_pool
    from core.kb.pg import SupabasePgKB
    from core.deps import _openai_embedder

    s = Settings.from_env()
    pool = make_pool(os.environ["SUPABASE_DB_URL"], "kb-check")
    pool.open(wait=True)
    kb = SupabasePgKB(pool, _openai_embedder(s.embed_model), s.embed_model, s.kb_hybrid)
    top, th = s.kb_top_n, s.kb_threshold
    print(f"前 {top} 段、門檻 {th}、模型 {s.embed_model}、混合檢索 {s.kb_hybrid}")
    from core.kb.pg import DOC_ORIGINS, LAW_ORIGINS
    from core.law.engine import LAW_EXTRA
    for qset in ("faq", "multihop"):
        qs = load_questions(qset)
        tot = {"old": [0.0, 0.0], "docs": [0.0, 0.0]}
        worse = []
        for q in qs:
            r = {}
            for mode, org in (("old", ("old",)), ("docs", DOC_ORIGINS)):
                ps = kb.search(q["question"], top, th, origins=org)
                d = doc_hits([p.source for p in ps], q)
                f = fact_hits("\n".join(p.text for p in ps), q["facts"])
                r[mode] = (sum(x["hit"] for x in d) / len(d), sum(f) / len(f))
                tot[mode][0] += r[mode][0]
                tot[mode][1] += r[mode][1]
            if r["docs"][0] < r["old"][0] or r["docs"][1] < r["old"][1]:
                worse.append(f"第 {q['id']} 題 文件 {r['old'][0]:.0%}→{r['docs'][0]:.0%} 要點 {r['old'][1]:.0%}→{r['docs'][1]:.0%}")
        n = len(qs)
        print(f"\n[{qset} {n} 題] 只查舊文件：文件命中 {tot['old'][0] / n:.1%}、要點 {tot['old'][1] / n:.1%}｜"
              f"長照文件組（含新函釋、會議）：文件命中 {tot['docs'][0] / n:.1%}、要點 {tot['docs'][1] / n:.1%}")
        for w in worse:
            print("  變差：" + w)
    for label, items in (("醫療、社福", EXTRA), ("桃園市法規", TYCG)):
        print(f"\n[{label} {len(items)} 題] 法規組前 {LAW_EXTRA} 段有沒有該找到的法規")
        hit = 0
        for qtext, want in items:
            srcs = [p.source for p in kb.search(qtext, LAW_EXTRA, th, origins=LAW_ORIGINS)]
            ok = any(want in x for x in srcs)
            hit += ok
            print(f"  {'✔' if ok else '✘'} {qtext}（{want}）→ " + "；".join(srcs))
        print(f"命中 {hit}／{len(items)}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
