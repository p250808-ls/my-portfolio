"""法規查詢完整流程（假的 OpenAI 用戶端＋本機 Postgres）：改寫、快取、沿用、標記、額度、追問、刪除。"""
import hashlib
import json
import math
from dataclasses import dataclass, field, replace

import pytest

from core.config import Settings
from core.care import CareDB
from core.kb.pg import LAW_ORIGINS
from core.kb.base import Hit, Passage
from core.law import LawEngine, LawQuota, LawStore


def fake_vec(text: str) -> list[float]:
    h = hashlib.sha256(text.encode()).digest()
    v = [((h[i % 32] + i) % 97) / 48.0 - 1.0 for i in range(64)]
    n = math.sqrt(sum(x * x for x in v))
    return [x / n for x in v]


@dataclass
class Call:
    name: str
    arguments: str
    call_id: str
    type: str = "function_call"


@dataclass
class Resp:
    output: list = field(default_factory=list)
    output_text: str = ""


class FakeOpenAI:
    """回答流程：第一輪要求查知識庫（兩次、並行），第二輪回答並引用出處。改寫：去掉「王先生」。"""

    def __init__(self):
        self.calls = []
        self.responses = self
        self.embeddings = self

    def create(self, **kw):
        self.calls.append(kw)
        if "tools" not in kw and "model" in kw and "instructions" in kw:      # 改寫標準問題
            q = kw["input"].rsplit("這次的問題：", 1)[-1]
            return Resp(output_text="「" + q.replace("王先生", "個案") + "」")
        if "tools" in kw:                                                      # 回答
            outputs = [i for i in kw["input"] if isinstance(i, dict) and i.get("type") == "function_call_output"]
            if not outputs:
                return Resp(output=[Call("ask_knowledge_base", json.dumps({"question": "喘息服務天數"}), "c1"),
                                    Call("ask_knowledge_base", json.dumps({"question": "喘息 給付額度"}), "c2")])
            return Resp(output_text="**喘息服務**\n- 依長期照顧服務申請及給付辦法規定（長期照顧服務申請及給付辦法 第 3 頁）")
        raise AssertionError(kw)

    # embeddings.create
    def __call__(self, *a, **k):
        raise AssertionError


class FakeEmbeddings:
    def create(self, model, input):
        return type("R", (), {"data": [type("D", (), {"embedding": fake_vec(input)})()]})()


class FakeKB:
    def __init__(self):
        self.ver = "v1"
        self.searches = []

    def search(self, query, top_n, threshold, audiences=None, origins=None):
        if origins == LAW_ORIGINS:                  # 法規條文（2026-11-28 起另外查）：這裡沒有
            return []
        self.searches.append(query)
        return [Passage("長期照顧服務申請及給付辦法 第 3 頁", 0.71, "喘息服務每年 21 天"),
                Passage("A單位手冊 第 9 頁", 0.40, "喘息相關說明")]

    def search_many(self, query, threshold, groups, audiences=None):
        return [self.search(query, n, threshold, audiences, org) for n, org in groups]

    def keyword(self, keywords, limit=12, audiences=None):
        return 1, [Hit("林口長庚紀念醫院", "出院準備名單 第 2 頁")]

    def version(self):
        return self.ver

    def probe(self):
        return {"id": 1, "source": "x", "chunks": 1}


@pytest.fixture()
def engine(app_pool):
    with app_pool.connection() as conn:
        conn.execute("TRUNCATE app.staff, app.law_queries, app.audit RESTART IDENTITY CASCADE")
        conn.execute("INSERT INTO app.staff (id, username, display_name, role) VALUES "
                     "(1, 'a', '個管師甲', 'manager'), (2, 'b', '個管師乙', 'manager')")
    client = FakeOpenAI()
    client.embeddings = FakeEmbeddings()
    settings = replace(Settings.from_env(), openai_model="fake-model", reasoning_effort="low", law_sim=0.86,
                       kb_top_n=8, kb_threshold=0.25)
    kb = FakeKB()
    eng = LawEngine(settings, kb, CareDB(app_pool), LawStore(app_pool), client=client)
    return eng, client, kb


def test_new_question_answers_and_stores(engine, caplog):
    caplog.set_level("INFO", logger="core.law")
    eng, client, kb = engine
    r = eng.query(1, "王先生   的居家喘息一年幾天？")
    q = r["query"]
    assert q["question"] == "王先生 的居家喘息一年幾天？"                 # 連續空白合併
    assert q["std_question"] == "個案 的居家喘息一年幾天？"               # 改寫去個資、去引號
    assert q["answer"] == "喘息服務\n・依長期照顧服務申請及給付辦法規定"      # to_plain；出處括號拿掉（2026-11-29 起）
    assert q["sources"] == [{"source": "長期照顧服務申請及給付辦法 第 3 頁", "score": 0.71}]   # 只列引用到的
    assert q["thread_id"] == q["id"]
    assert kb.searches == ["喘息服務天數", "喘息 給付額度"]
    # 第二次查詢重複的段落不再交給模型
    second = [i for i in client.calls[-1]["input"] if isinstance(i, dict) and i.get("call_id") == "c2"][0]
    assert "duplicates_omitted" in json.loads(second["output"])
    assert eng.store.quota_left(1) == 99
    # 各階段耗時記一行 log：只有階段名稱與毫秒數，不含問題內容
    line = [r.getMessage() for r in caplog.records if r.getMessage().startswith("法規查詢耗時")]
    assert len(line) == 1 and "改寫 " in line[0] and "回答模型 " in line[0] and "工具 " in line[0]
    assert "喘息" not in line[0] and "王先生" not in line[0]


def test_similar_question_is_offered_then_reused(engine):
    eng, client, kb = engine
    first = eng.query(1, "居家喘息一年幾天？")["query"]
    r = eng.query(2, "居家喘息一年幾天？")                                 # 別人問同一題
    assert r["match"]["id"] == first["id"] and r["match"]["score"] >= 0.86
    assert "question" not in r["match"]                                    # 不顯示別人的原始問題
    n_calls = len(client.calls)
    reused = eng.query(2, "居家喘息一年幾天？", mode="reuse", reuse_id=first["id"])["query"]
    assert reused["answer"] == first["answer"] and reused["reused_from"] == first["id"]
    assert len(client.calls) == n_calls                                    # 沿用不呼叫模型
    assert eng.store.quota_left(2) == 100                                  # 也不算次數


def test_flagged_or_new_kb_version_not_recommended(engine):
    eng, _, kb = engine
    first = eng.query(1, "居家喘息一年幾天？")["query"]
    assert eng.query(2, "居家喘息一年幾天？", mode="flag", flag_id=first["id"]) == {"flagged": True}
    assert "query" in eng.query(2, "居家喘息一年幾天？")                   # 有誤的不推薦，直接重查
    kb.ver = "v2"
    assert "query" in eng.query(1, "居家喘息一年幾天？")                   # 知識庫更新後也不推薦舊答案


def test_fresh_uses_given_std(engine):
    eng, client, _ = engine
    r = eng.query(1, "原問題", mode="fresh", std="使用者確認的標準問題")["query"]
    assert r["std_question"] == "使用者確認的標準問題"
    assert not any("instructions" in c and "tools" not in c for c in client.calls)   # 沒有再改寫


def test_follow_up_uses_thread_history(engine):
    eng, client, _ = engine
    first = eng.query(1, "居家喘息一年幾天？")["query"]
    eng.query(1, "那住宿式的呢？", thread_id=first["thread_id"])
    rewrite = [c for c in client.calls if "tools" not in c][-1]
    assert "前面第 1 題：居家喘息一年幾天？" in rewrite["input"]
    assert "這次的問題：那住宿式的呢？" in rewrite["input"]
    with pytest.raises(LookupError):
        eng.query(2, "別人的串", thread_id=first["thread_id"])              # 不能接別人的串


def answer_calls(client):
    return [c for c in client.calls if "tools" in c]


def test_answer_uses_v2_note_and_follow_up_history(engine):
    """回答規則用 LAW_NOTE_V4（2026-11-29 起：口語解決疑問、答案不寫出處）；追問時回答也帶前面的問答。"""
    from core.law.prompts import LAW_NOTE, LAW_NOTE_V4
    eng, client, _ = engine
    first = eng.query(1, "居家喘息一年幾天？")["query"]
    ins = answer_calls(client)[0]["instructions"]
    assert LAW_NOTE_V4 in ins and LAW_NOTE not in ins
    # 答案裡的出處拿掉、改列在 sources（參考資料）
    assert "第 3 頁" not in first["answer"] and first["sources"][0]["source"] == "長期照顧服務申請及給付辦法 第 3 頁"
    assert [i for i in answer_calls(client)[0]["input"] if isinstance(i, dict) and i.get("role")] == \
        [{"role": "user", "content": first["std_question"]}]                 # 第一題沒有前面的問答
    second = eng.query(1, "那住宿式的呢？", thread_id=first["thread_id"])["query"]
    msgs = [i for i in answer_calls(client)[-1]["input"] if isinstance(i, dict) and i.get("role")]
    assert msgs == [{"role": "user", "content": "居家喘息一年幾天？"}, {"role": "assistant", "content": first["answer"]},
                    {"role": "user", "content": second["std_question"]}]       # 這次用改寫後的標準問題


def test_reexplain_rewrites_previous_answer_without_cache(engine, app_pool):
    """追問只是要求講清楚、講白話：用原問題＋前面的問答回答，不比對相似問題、不存語意向量。"""
    eng, client, _ = engine
    first = eng.query(1, "居家喘息一年幾天？")["query"]
    eng.query(2, "居家喘息一年幾天？", mode="reuse", reuse_id=first["id"])   # 別人沿用過：相似問題比對一定找得到
    r = eng.query(1, "看不懂，能說清楚一點嗎？", thread_id=first["thread_id"])
    assert "query" in r and "match" not in r
    msgs = [i for i in answer_calls(client)[-1]["input"] if isinstance(i, dict) and i.get("role")]
    assert msgs == [{"role": "user", "content": "居家喘息一年幾天？"}, {"role": "assistant", "content": first["answer"]},
                    {"role": "user", "content": "看不懂，能說清楚一點嗎？"}]
    with app_pool.connection() as conn:
        row = conn.execute("SELECT embedding, std_question, thread_id FROM app.law_queries WHERE id = %s",
                           (r["query"]["id"],)).fetchone()
    assert row["embedding"] is None and row["std_question"] and row["thread_id"] == first["thread_id"]
    # 沒有前面的問答時，同樣的字眼照一般問題處理（會比對相似問題、存語意向量）
    eng.query(1, "看不懂居家喘息的天數規定")
    with app_pool.connection() as conn:
        assert conn.execute("SELECT embedding IS NOT NULL AS e FROM app.law_queries ORDER BY id DESC LIMIT 1").fetchone()["e"]


def test_follow_up_never_matched_or_cached(engine, app_pool):
    """追問的回答依這串對話而定：就算有一模一樣的舊問題也不推薦，也不存語意向量（2026-11-29）。"""
    eng, _, _ = engine
    eng.query(2, "需要輪椅時要怎麼申請？")                                  # 別人問過、有語意向量
    first = eng.query(1, "明天出院長照和輔具怎麼辦？")["query"]
    r = eng.query(1, "需要輪椅時要怎麼申請？", thread_id=first["thread_id"])
    assert "query" in r and "match" not in r
    with app_pool.connection() as conn:
        assert conn.execute("SELECT embedding FROM app.law_queries WHERE id = %s",
                            (r["query"]["id"],)).fetchone()["embedding"] is None
    assert "match" in eng.query(3, "需要輪椅時要怎麼申請？")               # 不是追問：照舊推薦


def test_answers_from_old_rules_not_recommended(engine, app_pool):
    """kb_ver＝知識庫版本＋回答規則版本：改版前（沒有規則版本）的答案不再推薦。"""
    from core.law.prompts import LAW_ANSWER_VER
    eng, _, _ = engine
    first = eng.query(1, "居家喘息一年幾天？")["query"]
    with app_pool.connection() as conn:
        assert conn.execute("SELECT kb_ver FROM app.law_queries WHERE id = %s", (first["id"],)).fetchone()["kb_ver"] \
            == f"v1|{LAW_ANSWER_VER}"
        conn.execute("UPDATE app.law_queries SET kb_ver = 'v1' WHERE id = %s", (first["id"],))   # 模擬改版前存的
    assert "match" not in eng.query(2, "居家喘息一年幾天？")


def test_quota_and_validation(engine, app_pool):
    eng, _, _ = engine
    with pytest.raises(ValueError):
        eng.query(1, "   ")
    with pytest.raises(ValueError):
        eng.query(1, "長" * 501)
    with app_pool.connection() as conn:
        conn.execute("INSERT INTO app.law_queries (staff_id, question) SELECT 1, 'x' FROM generate_series(1, 100)")
    with pytest.raises(LawQuota):
        eng.query(1, "居家喘息一年幾天？")


def test_delete_whole_thread_only_own(engine):
    eng, _, _ = engine
    first = eng.query(1, "居家喘息一年幾天？")["query"]
    eng.query(1, "那住宿式的呢？", thread_id=first["thread_id"])
    with pytest.raises(LookupError):
        eng.store.delete_thread(2, first["id"])
    assert eng.store.delete_thread(1, first["id"]) == 2
    assert eng.store.list(1) == []
