"""法規查詢引擎（移植自舊專案 line_bot.py 的 Bot.answer_law／law_rewrite／law_embed／law_query／_respond）。

流程（手機 LIFF 與後台共用）：
    問題 → 每日額度 → 改寫成標準問題 → embedding → 比對全機構相似問題（夠像就讓使用者選沿用）
         → 模型＋工具迴圈（知識庫檢索、字串查詢、費用試算）→ 只列真的引用到的出處 → 存紀錄

和舊版的差異只在資料來源：知識庫改走 KnowledgeBase 介面（Supabase），紀錄改存 Postgres。
"""
import json
import logging
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date

from .. import timing
from ..care import CareDB, call_tool
from ..config import Settings
from ..kb.base import KnowledgeBase
from ..kb.pg import DOC_ORIGINS, LAW_ORIGINS
from .prompts import (BOT_TOOLS, LAW_ANSWER_VER, LAW_FULL_REF, LAW_ASK_BASIS, LAW_NOTE_V4, LAW_REEXPLAIN, LAW_REWRITE_PROMPT,
                      LAW_SCOPE_NOTE, SYSTEM_PROMPT)
from .store import LAW_DAILY, LawStore, clean_law_question
from .text import cited_sources, cosine, describe_profile, law_codes, law_keys, strip_citations, to_plain

log = logging.getLogger("core.law")
MAX_TOOL_ROUNDS = 5
FALLBACK = "系統暫時忙碌，請稍後再試一次。急需協助請撥長照專線 1966。"
PARALLEL_TOOLS = ("ask_knowledge_base", "search_keyword")   # 只讀知識庫、彼此獨立，可以同時查
KEYWORD_MAX_HITS = 12


class LawQuota(Exception):
    pass


# 個管師法規查詢：長照文件照舊取前 kb_top_n 段，法規條文另取前 LAW_EXTRA 段接在後面。
# 2026-11-28 實測（eval/kb_scope_check.py）：混在一起查，FAQ 長照題的要點涵蓋率從 72.1% 降到 64.1%（法規擠掉長照段落）；
# 分開查則長照題結果不變，醫療、社福題 12 題的法規仍在前 4 段找得到。
# 2026-11-29 起依「來源」分組（不是依 audience）：長照文件＝舊專案 PDF＋桃園長照網的函釋、會議紀錄（DOC_ORIGINS），
# 法規條文＝全國法規資料庫＋桃園市法規（LAW_ORIGINS）。新的函釋雖然只給個管師看，仍和舊的函釋在同一組排名。
LAW_EXTRA = 4


def kb_result(passages: list) -> dict:
    """ask_knowledge_base 交給模型的內容（格式同舊系統 KnowledgeBase._result）。"""
    if not passages:
        return {"found": False, "note": "知識庫中沒有找到相關文件，請直說查不到並建議撥打 1966"}
    return {"found": True, "passages": passages,
            "instruction": "只根據 passages 的內容回答，不要補充文件沒寫的規定；"
                           "引用時用 source 的文件名稱與頁碼；段落和問題無關就忽略，全部無關就說查不到。"}


class LawEngine:
    def __init__(self, settings: Settings, kb: KnowledgeBase, care: CareDB, store: LawStore, client=None):
        self.cfg = settings
        self.kb = kb
        self.care = care
        self.store = store
        self._client = client

    @property
    def client(self):
        if self._client is None:
            from openai import OpenAI
            self._client = OpenAI(timeout=60, max_retries=1)
        return self._client

    @property
    def calc_url(self) -> str:
        return f"https://liff.line.me/{self.cfg.liff_id}" if self.cfg.liff_id else "（尚未設定）"

    # ---------- 工具 ----------
    def ask_kb(self, question: str) -> dict:
        try:
            # 長照文件、法規條文兩組同時查（問題只轉一次向量）
            docs, laws = self.kb.search_many(question, self.cfg.kb_threshold,
                                             [(self.cfg.kb_top_n, DOC_ORIGINS), (LAW_EXTRA, LAW_ORIGINS)])
            ps = docs + laws
        except Exception as e:
            log.warning("知識庫檢索失敗：%s", str(e)[:200])
            return {"error": "知識庫暫時無法連線"}
        return kb_result([{"source": p.source, "score": p.score, "text": p.text} for p in ps])

    def search_keyword(self, keywords) -> dict:
        kws = keywords if isinstance(keywords, list) else []
        if not [k for k in kws if isinstance(k, str) and len("".join(k.split())) >= 2]:
            return {"found": False, "note": "請提供至少 2 個字的名稱關鍵字"}
        total, hits = self.kb.keyword(kws, limit=KEYWORD_MAX_HITS)
        if not hits:
            return {"found": False, "note": "知識庫原文中沒有找到這些字；可換成正式名稱的片段再查一次"}
        return {"found": True, "total": total, "matches": [{"source": h.source, "text": h.line} for h in hits],
                "instruction": "matches 是原文中含有這些字的行；回答時說明出自哪份文件（source），"
                               "不要推論文件沒寫的內容。total 大於列出筆數時，提醒使用者還有其他結果。"}

    def _run_tool(self, profile: dict, name: str, args: dict, flags: dict) -> dict:
        if name == "ask_knowledge_base":
            return self.ask_kb(args.get("question", ""))
        if name == "search_keyword":
            return self.search_keyword(args.get("keywords"))
        if name == "remember_user_info":
            # 法規查詢不留個人資料：只在這次回答的記憶體裡合併（舊系統是存到臨時身分、結束時刪除，效果相同）
            profile.update({k: v for k, v in args.items() if v not in (None, "")})
            return {"saved": describe_profile(profile), "note": "告訴使用者已記住，可輸入「清除我的資料」刪除"}
        if name == "request_location":
            flags["ask_location"] = True
            return {"ok": True, "note": "回覆會附上「傳送位置」按鈕，請使用者點選，或直接輸入縣市與鄉鎮市區"}
        result = call_tool(self.care, name, args)
        if name in ("estimate_cost", "estimate_assistive") and not result.get("error") \
                and (result.get("summary") or result.get("lines")):
            flags.setdefault("cards", []).append((name, result))
            result = {**result, "display": "金額明細會以卡片顯示給使用者；文字回覆只寫假設、提醒與下一步建議（150 字內），"
                                           "不要再逐項列出金額。"}
        return result

    def _run_calls(self, profile: dict, calls: list, flags: dict) -> dict:
        """執行模型同一輪要求的工具，回傳 {call_id: 結果}（規則同舊系統）。"""
        def args_of(c):
            try:
                return json.loads(c.arguments or "{}")
            except json.JSONDecodeError:
                return {}

        def safe(c):
            try:
                return self._run_tool(profile, c.name, args_of(c), flags)
            except Exception:
                log.exception("工具 %s 執行失敗", c.name)
                return {"error": "查詢暫時失敗"}

        results = {}
        parallel = [c for c in calls if c.name in PARALLEL_TOOLS]
        if len(parallel) > 1:
            with ThreadPoolExecutor(max_workers=min(len(parallel), 4)) as pool:
                for c, r in zip(parallel, pool.map(timing.run_in_context(safe), parallel)):
                    results[c.call_id] = r
        for c in calls:
            if c.call_id not in results:
                results[c.call_id] = safe(c)
        # 記下查到的出處：同一份文件同一頁只列一次，保留最高分
        srcs = flags.setdefault("sources", [])
        for c in calls:
            r = results[c.call_id]
            if c.name == "ask_knowledge_base" and isinstance(r, dict):
                for p in r.get("passages") or []:
                    hit = next((x for x in srcs if x["source"] == p["source"]), None)
                    if hit:
                        hit["score"] = max(hit["score"], p.get("score", 0))
                    else:
                        srcs.append({"source": p["source"], "score": p.get("score", 0)})
        # 同一則回答裡不同查詢常找到同一段，重複的不再交給模型讀
        seen = flags.setdefault("_seen_passages", set())
        for c in calls:
            r = results[c.call_id]
            if c.name != "ask_knowledge_base" or not isinstance(r, dict) or not r.get("passages"):
                continue
            fresh = [p for p in r["passages"] if p["text"] not in seen]
            seen.update(p["text"] for p in r["passages"])
            if len(fresh) < len(r["passages"]):
                r = {**r, "passages": fresh,
                     "duplicates_omitted": f"另有 {len(r['passages']) - len(fresh)} 段和這次回答前面的查詢結果相同，已省略，請一併參考前面的段落"}
                if not fresh:
                    r.pop("passages")
                results[c.call_id] = r
        return results

    def _respond(self, profile: dict, instructions: str, items: list):
        """模型與工具來回幾輪，回傳 (回覆文字, flags, 用到的工具)。"""
        flags, used = {}, []
        extra = {"reasoning": {"effort": self.cfg.reasoning_effort}} if self.cfg.reasoning_effort else {}
        reply = ""
        for _ in range(MAX_TOOL_ROUNDS):
            with timing.stage("回答模型"):
                resp = self.client.responses.create(model=self.cfg.openai_model, instructions=instructions, input=items,
                                                    tools=BOT_TOOLS, store=False,
                                                    include=["reasoning.encrypted_content"], **extra)
            calls = [o for o in resp.output if o.type == "function_call"]
            if not calls:
                reply = resp.output_text
                break
            items += resp.output
            with timing.stage("工具"):
                results = self._run_calls(profile, calls, flags)
            for c in calls:
                used.append(c.name)
                items.append({"type": "function_call_output", "call_id": c.call_id,
                              "output": json.dumps(results[c.call_id], ensure_ascii=False)})
        return reply, flags, used

    # ---------- 法規查詢 ----------
    def answer_law(self, question: str, history=()) -> dict:
        """不讀也不留對話紀錄、不記個人資料；回傳 {"text", "sources", "tools"}。
        history：追問時同一串前面的問答 [{"q","a"}]（舊的在前）。回答規則用 LAW_NOTE_V4（2026-11-29 起，見 prompts.py）。"""
        default_area = (self.cfg.default_county + self.cfg.default_district) or "未設定"
        instructions = SYSTEM_PROMPT.format(today=date.today().isoformat(), profile="（法規查詢，不使用個人資料）",
                                            default_area=default_area, calc_url=self.calc_url) + LAW_NOTE_V4 + LAW_SCOPE_NOTE
        items = []
        for h in history:
            items += [{"role": "user", "content": h["q"]}, {"role": "assistant", "content": h["a"]}]
        items.append({"role": "user", "content": question})
        reply, flags, used = self._respond({}, instructions, items)
        text = to_plain(reply) or FALLBACK
        sources = cited_sources(text, flags.get("sources", []))      # 先用有出處的答案找出引用到的文件
        if not LAW_ASK_BASIS.search(question):
            text = strip_citations(text) or text                    # 答案不寫出處，出處列在「參考資料」
        return {"text": text, "sources": sources, "tools": used}

    def rewrite(self, question: str, history=()) -> str:
        """改寫成完整、去掉個資的標準問題（一次小的模型呼叫，不查知識庫）。失敗時用原問題。"""
        hist = list(history)
        if hist:
            last = hist[-1]["a"]
            ctx = last[:2000] if LAW_FULL_REF.search(question) else last[:300]
            text = "\n".join(f"前面第 {i + 1} 題：{h['q']}" for i, h in enumerate(hist)) + \
                f"\n前一題的答案（節錄）：{ctx}\n\n這次的問題：{question}"
        else:
            text = f"這次的問題：{question}"
        try:
            extra = {"reasoning": {"effort": "low"}} if self.cfg.reasoning_effort else {}
            with timing.stage("改寫"):
                resp = self.client.responses.create(model=self.cfg.openai_model, instructions=LAW_REWRITE_PROMPT,
                                                    input=text, store=False, **extra)
            std = (resp.output_text or "").strip().strip("「」\"'").splitlines()
            std = std[0].strip() if std else ""
            return std[:300] or question
        except Exception:
            log.exception("法規查詢改寫失敗，改用原問題")
            return question

    def embed(self, text: str):
        try:
            with timing.stage("問題轉向量"):
                return self.client.embeddings.create(model=self.cfg.law_embed_model, input=text).data[0].embedding
        except Exception:
            log.exception("法規查詢語意向量失敗，這次不比對相似問題")
            return None

    def query(self, staff_id: int, question, thread_id=None, mode: str = "ask", std=None, reuse_id=None,
              via: str = "crm", flag_id=None) -> dict:
        """見 _query。另外在 log 記一行各階段耗時（只有階段名稱與毫秒數，不含問題內容）。"""
        with timing.track() as t:
            try:
                r = self._query(staff_id, question, thread_id, mode, std, reuse_id, via, flag_id)
            finally:
                if t.stages:
                    log.info("法規查詢耗時（%s）：%s", mode, t.summary())
        return r

    def _query(self, staff_id: int, question, thread_id=None, mode: str = "ask", std=None, reuse_id=None,
               via: str = "crm", flag_id=None) -> dict:
        """mode＝ask：改寫 → 比對相似問題，夠像就回 {"match"} 讓使用者選；沒有就直接回答。
        mode＝fresh：使用者選「重新查詢」，用標準問題直接回答。mode＝reuse：沿用 reuse_id 的答案（不呼叫模型、不算次數）。
        mode＝flag：只標記 flag_id 有誤。回傳 {"query"}、{"match","std"} 或 {"flagged"}。"""
        if flag_id:
            self.store.flag(int(flag_id))
            if mode == "flag":
                return {"flagged": True}
        q = clean_law_question(question)
        history = []
        if thread_id:
            history = self.store.history(staff_id, int(thread_id))
            if history is None:
                raise LookupError("找不到要追問的查詢，可能已經刪除")
        if mode == "reuse":
            src = self.store.source(int(reuse_id or 0))
            if not src:
                raise LookupError("找不到要沿用的答案")
            row = self.store.add(staff_id, q, src["answer"], src["sources"], via, thread_id, std=src["std_question"],
                                 kb_ver=src["kb_ver"], keys=src["keys"], reused_from=src["id"])
            return {"query": row}
        if self.store.quota_left(staff_id) <= 0:
            raise LawQuota(f"今天已查詢 {LAW_DAILY} 次，請明天再試")
        std = (str(std or "").strip()[:300] if mode == "fresh" else "") or self.rewrite(q, history)
        # 版本＝知識庫版本＋回答規則版本：任一個變了，舊答案就不再推薦
        keys, ver = law_keys(std), f"{self.kb.version()}|{LAW_ANSWER_VER}"
        # 追問（2026-11-29 起）：回答帶前面的問答，所以答案依這串對話而定 → 不比對相似問題（不推薦別串的答案）、
        # 不存語意向量（不給別人沿用）。只是要求講清楚、講白話時用原問題，讓模型改寫前一題的答案。
        if history:
            r = self.answer_law(q if mode == "ask" and LAW_REEXPLAIN.search(q) else std, history)
            row = self.store.add(staff_id, q, r["text"], r["sources"], via, thread_id, std=std, kb_ver=ver, keys=keys)
            return {"query": row}
        emb = self.embed(std)
        if mode == "ask" and emb:
            t0 = time.perf_counter()
            best, score, codes = None, 0.0, law_codes(std)
            for c in self.store.candidates(keys, ver):
                cc = law_codes(c["std_question"] or "")
                if codes and cc and codes != cc:
                    continue
                s = cosine(emb, c["embedding"])
                if s > score:
                    best, score = c, s
            timing.since("相似問題比對", t0)
            if best and score >= self.cfg.law_sim:
                return {"std": std, "match": {"id": best["id"], "std_question": best["std_question"],
                                              "answer": best["answer"], "sources": best["sources"],
                                              "created_at": best["created_at"], "score": round(score, 3)}}
        r = self.answer_law(std)
        row = self.store.add(staff_id, q, r["text"], r["sources"], via, thread_id, std=std, embedding=emb,
                             kb_ver=ver, keys=keys)
        return {"query": row}
