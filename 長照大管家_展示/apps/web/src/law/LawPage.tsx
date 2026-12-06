/** ⚖️ 法規查詢（後台頁籤）。功能同舊系統 law.html：
 * 查詢字卡（500 字）→ 答案與出處；「系統理解為」；追問；機構相似問題沿用／重新查詢；標記有誤；複製；紀錄分串、搜尋、刪除；每日剩餘次數。 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { api } from "../api";
import { copyText, useFeedback } from "../ui/feedback";
import {
  MAX_LEN,
  matchThread,
  plainText,
  shortTime,
  splitBasis,
  stdTag,
  threadText,
  toThreads,
  type LawAskResponse,
  type LawListResponse,
  type LawMatch,
  type LawQuery,
  type Source,
  type Thread,
} from "./logic";

interface Pending {
  question: string;
  threadId: number | null;
  std: string;
  match: LawMatch;
}

type Payload = {
  question: string;
  thread_id?: number | null;
  mode: "ask" | "fresh" | "reuse";
  std?: string;
  reuse_id?: number;
  flag_id?: number;
};

const PLACEHOLDER = "例如：居家喘息服務和營養餐飲服務的時段可以重複嗎？\n例如：未滿 65 歲符合哪些條件可以申請長照？";
const FOLLOW_PLACEHOLDER = "例如：那住宿式的呢？\n例如：這個規定從什麼時候開始？";

export interface LawPageProps {
  me: { demo: boolean };
  /** API 路徑：後台 /api/law；手機 LIFF /api/liff/law */
  base?: string;
  getToken: () => Promise<string | null>;
  /** 紀錄下方的說明 */
  footnote?: string;
}

export default function LawPage({ me, base = "/api/law", getToken, footnote }: LawPageProps) {
  const { confirm, toast } = useFeedback();
  const [list, setList] = useState<LawQuery[] | null>(null);
  const [left, setLeft] = useState<number | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [text, setText] = useState("");
  const [follow, setFollow] = useState<number | null>(null);
  const [cur, setCur] = useState<number | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [waiting, setWaiting] = useState<{ question: string; label: string } | null>(null);
  const [err, setErr] = useState("");
  const [keyword, setKeyword] = useState("");
  const resultRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const call = useCallback(
    async <T,>(path: string, body?: unknown) => api<T>(path.replace(/^\/api\/law/, base), await getToken(), body),
    [base, getToken],
  );

  useEffect(() => {
    call<LawListResponse>("/api/law")
      .then((r) => {
        setList(r.queries);
        setLeft(r.left);
      })
      .catch((e: Error) => setLoadErr(e.message));
  }, [call]);

  const threads = useMemo(() => toThreads(list ?? []), [list]);
  const shown = useMemo(() => threads.filter((t) => matchThread(t, keyword)), [threads, keyword]);
  const curThread = threads.find((t) => t.id === cur) ?? null;
  const followThread = threads.find((t) => t.id === follow) ?? null;
  const busy = waiting !== null;

  const scrollToResult = () => setTimeout(() => resultRef.current?.scrollIntoView({ block: "start", behavior: "smooth" }), 0);
  /** 要捲到結果區裡的哪一格。等畫面真的更新、找到那一格才捲（2026-11-29：用 setTimeout 找時，
   *  LINE 裡有時新答案還沒畫出來，找不到就退回捲到這串開頭，看起來像跳回第一句）。找不到就不動。 */
  const [scrollReq, setScrollReq] = useState<{ selector: string; block: ScrollLogicalPosition } | null>(null);
  const scrollToTurn = (selector: string, block: ScrollLogicalPosition) => setScrollReq({ selector, block });
  useEffect(() => {
    if (!scrollReq) return;
    const el = resultRef.current?.querySelector(scrollReq.selector);
    if (!el) return;                                   // 還沒畫出來：等下一次畫面更新再找
    el.scrollIntoView({ block: scrollReq.block, behavior: "smooth" });
    setScrollReq(null);
  });

  async function run(payload: Payload) {
    const label =
      payload.mode === "reuse"
        ? "沿用答案中…"
        : payload.mode === "fresh"
          ? "重新查詢中，約需 10～30 秒…"
          : payload.thread_id
            ? "查詢中，約需 10～30 秒…" // 追問不比對以前的問題（2026-11-29 起）
            : "比對以前的問題並查詢中，約需 10～30 秒…";
    setErr("");
    setWaiting({ question: payload.question, label });
    if (payload.thread_id) setCur(payload.thread_id);
    else setCur(null);
    setPending(null);
    // 追問時停在這串最下面「查詢中」那一格（串很長時捲到開頭會看不到正在處理）
    if (payload.thread_id) scrollToTurn(".turn.waiting", "center");
    else scrollToResult();
    try {
      const r = await call<LawAskResponse>("/api/law", payload);
      if (r.left !== undefined) setLeft(r.left);
      if (r.match && r.std !== undefined) {
        setPending({ question: payload.question, threadId: payload.thread_id ?? null, std: r.std, match: r.match });
        return;
      }
      if (r.query) {
        const q = r.query;
        setList((l) => [q, ...(l ?? [])]);
        setCur(q.thread_id ?? q.id);
        setFollow(q.thread_id ?? q.id);            // 送出後停在這一串，可以繼續追問
        setText("");
        scrollToTurn(`.turn[data-qid="${q.id}"]`, "start");   // 捲到新答案的開頭
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setWaiting(null);
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const q = text.trim();
    if (!q) return toast("請先輸入問題");
    if (busy) return;
    void run({ question: q, thread_id: follow, mode: "ask" });
  };

  const cancel = async () => {
    if (text.trim() && !(await confirm("取消這次查詢？已輸入的問題會清除。", "確定取消"))) return;
    setText("");
    setFollow(null);
  };

  const startFollow = (t: Thread) => {
    setFollow(t.id);
    setCur(t.id);
    inputRef.current?.focus();
    inputRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  };

  const flagLast = async (t: Thread) => {
    if (t.last.flagged) return;
    if (!(await confirm("標記最新這一題的答案有誤？之後不會再推薦給其他同仁。建議接著重新查詢或追問。", "標記有誤", true))) return;
    try {
      await call("/api/law", { mode: "flag", flag_id: t.last.id });
      setList((l) => (l ?? []).map((x) => (x.id === t.last.id || x.id === t.last.reused_from ? { ...x, flagged: true } : x)));
      toast("已標記答案有誤");
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const removeThread = async (t: Thread) => {
    const head = t.items[0]!.question;
    if (!(await confirm(`刪除這一串查詢紀錄（共 ${t.items.length} 題）？\n「${head.slice(0, 40)}${head.length > 40 ? "…" : ""}」\n刪除後無法復原。`, "確定刪除", true)))
      return;
    try {
      await call(`/api/law/${t.id}/delete`, {});
      setList((l) => (l ?? []).filter((x) => (x.thread_id ?? x.id) !== t.id));
      if (follow === t.id) setFollow(null);
      setCur(null);
      toast("已刪除");
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const copy = async (value: string, msg: string) => toast((await copyText(value)) ? msg : "複製失敗，請選取文字自行複製");

  if (loadErr) return <main className="page"><div className="card"><div className="msg err">{loadErr}</div></div></main>;
  if (!list) return <main className="page"><div className="center muted">載入中…</div></main>;

  return (
    <main className="page law">
      <section className="law-main">
        <form className="card ask" onSubmit={submit}>
          {followThread && (
            <div className="follow">
              <span>
                💬 接續追問：「{followThread.items[0]!.question.slice(0, 24)}
                {followThread.items[0]!.question.length > 24 ? "…" : ""}」
              </span>
              <button type="button" className="link" onClick={() => setFollow(null)}>
                ✕ 改問新問題
              </button>
            </div>
          )}
          <label className="lbl" htmlFor="law-q">
            {followThread ? "追問的問題" : "要查詢的問題"}
          </label>
          <textarea
            id="law-q"
            ref={inputRef}
            value={text}
            maxLength={MAX_LEN}
            placeholder={followThread ? FOLLOW_PLACEHOLDER : PLACEHOLDER}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) submit(e);
            }}
            disabled={me.demo}
          />
          <div className="hint">
            <span>問得越具體越準確；答案下方按「💬 追問」可以接著問。Ctrl＋Enter 送出。</span>
            <span>
              {text.length}／{MAX_LEN}
            </span>
          </div>
          {me.demo && <div className="msg warn">展示帳號可以瀏覽，但不能送出查詢。</div>}
          <div className="btns">
            <button type="button" onClick={() => void cancel()} disabled={busy}>
              取消
            </button>
            <button type="submit" className="primary" disabled={busy || me.demo}>
              {busy ? "查詢中…" : "送出"}
            </button>
          </div>
        </form>

        <div ref={resultRef} className="result">
          {curThread && (
            <ThreadCard
              thread={curThread}
              waiting={waiting && cur === curThread.id ? waiting : null}
              busy={busy}
              demo={me.demo}
              onFollow={() => startFollow(curThread)}
              onCopy={(q) => void copy(plainText(q), "已複製答案與出處")}
              onCopyAll={() => void copy(threadText(curThread), `已複製整串 ${curThread.items.length} 題`)}
              onFlag={() => void flagLast(curThread)}
              onDelete={() => void removeThread(curThread)}
            />
          )}
          {waiting && !curThread && (
            <div className="card">
              <div className="q">Q：{waiting.question}</div>
              <Wait label={waiting.label} />
            </div>
          )}
          {pending && (
            <MatchCard
              p={pending}
              busy={busy}
              onUse={() =>
                void run({ question: pending.question, thread_id: pending.threadId, mode: "reuse", reuse_id: pending.match.id })
              }
              onFresh={() => void run({ question: pending.question, thread_id: pending.threadId, mode: "fresh", std: pending.std })}
              onWrong={() =>
                void run({
                  question: pending.question,
                  thread_id: pending.threadId,
                  mode: "fresh",
                  std: pending.std,
                  flag_id: pending.match.id,
                })
              }
            />
          )}
          {err && (
            <div className="card">
              <div className="msg err">{err}</div>
            </div>
          )}
        </div>
      </section>

      <aside className="law-side">
        <div className="side-head">
          <h2>我的查詢紀錄（{threads.length} 串）</h2>
          {left !== null && <span className="badge">今天還可以查 {left} 次</span>}
        </div>
        <input
          type="search"
          className="search"
          placeholder="搜尋問題或答案"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          aria-label="搜尋查詢紀錄"
        />
        <div className="card hist">
          {shown.length === 0 && <div className="empty">{threads.length ? "沒有符合的紀錄" : "還沒有查詢紀錄"}</div>}
          {shown.map((t) => (
            <button
              type="button"
              key={t.id}
              className={`th ${cur === t.id ? "on" : ""}`}
              onClick={() => {
                if (follow && follow !== t.id) setFollow(null);
                setPending(null);
                setErr("");
                setCur(t.id);
                scrollToResult();
              }}
            >
              <span className="when">
                {shortTime(t.last.created_at)}
                {t.last.via === "line" ? "・手機" : "・後台"}
                {t.items.length > 1 ? `・共 ${t.items.length} 題` : ""}
                {t.items.some((x) => x.flagged) ? "・⚠" : ""}
              </span>
              <span className="qt">{t.items[0]!.question}</span>
            </button>
          ))}
        </div>
        <p className="muted small">{footnote ?? "紀錄只有自己看得到。手機 LINE 的法規查詢紀錄也會出現在這裡。"}</p>
      </aside>
    </main>
  );
}

function Wait({ label }: { label: string }) {
  return (
    <div className="wait" role="status">
      <span className="spin" aria-hidden="true" />
      {label}
    </div>
  );
}

function StdLine({ q }: { q: Parameters<typeof stdTag>[0] }) {
  const t = stdTag(q);
  if (!t) return null;
  if (t.kind === "flagged") return <div className="std bad">⚠ 已標記答案有誤，不會再推薦給其他人</div>;
  if (t.kind === "reused") return <div className="std">📌 沿用機構裡先前的答案{t.std ? `（標準問題：${t.std}）` : ""}</div>;
  return <div className="std">系統理解為：{t.std}</div>;
}

/** 答案：白話說明在前；有「【法規依據】」時，法規依據另成一塊放在下面（2026-11-29 起的答案）。 */
function Answer({ text }: { text: string }) {
  const { plain, basis } = splitBasis(text);
  return (
    <>
      <div className="ans">{plain}</div>
      {basis && (
        <div className="basis">
          <div className="basis-h">法規依據</div>
          <div className="ans">{basis}</div>
        </div>
      )}
    </>
  );
}

/** 參考資料：回答不寫出處（2026-11-29 起），查到的文件收在這裡，點開才看。 */
function Sources({ list }: { list: Source[] }) {
  if (!list.length) return null;
  return (
    <details className="src">
      <summary>參考資料（{list.length}）</summary>
      <ol>
        {list.map((s, i) => (
          <li key={i}>{s.source}</li>
        ))}
      </ol>
    </details>
  );
}

function ThreadCard(props: {
  thread: Thread;
  waiting: { question: string; label: string } | null;
  busy: boolean;
  demo: boolean;
  onFollow: () => void;
  onCopy: (q: LawQuery) => void;
  onCopyAll: () => void;
  onFlag: () => void;
  onDelete: () => void;
}) {
  const { thread: t, waiting } = props;
  return (
    <div className="card">
      {t.items.map((x, i) => (
        <div className="turn" key={x.id} data-qid={x.id}>
          <div className="meta">
            {i ? `追問 ${i}・` : ""}
            {shortTime(x.created_at)}
            {x.via === "line" ? "・手機" : "・後台"}
          </div>
          <div className="q">Q：{x.question}</div>
          <StdLine q={x} />
          <Answer text={x.answer} />
          <Sources list={x.sources} />
          <div className="tools">
            <button type="button" onClick={() => props.onCopy(x)}>
              📋 複製答案
            </button>
          </div>
        </div>
      ))}
      {waiting && (
        <div className="turn waiting">
          <div className="q">Q：{waiting.question}</div>
          <Wait label={waiting.label} />
        </div>
      )}
      <div className="tools thread-tools">
        <button type="button" className="accent" onClick={props.onFollow} disabled={props.busy || props.demo}>
          💬 追問
        </button>
        {t.items.length > 1 && (
          <button type="button" onClick={props.onCopyAll}>
            📋 複製整串
          </button>
        )}
        {!t.last.flagged && (
          <button type="button" className="warn" onClick={props.onFlag} disabled={props.busy || props.demo}>
            ⚠ 答案有誤
          </button>
        )}
        <button type="button" className="danger-text" onClick={props.onDelete} disabled={props.busy}>
          刪除整串
        </button>
      </div>
    </div>
  );
}

function MatchCard(props: { p: Pending; busy: boolean; onUse: () => void; onFresh: () => void; onWrong: () => void }) {
  const { p } = props;
  return (
    <div className="card match">
      <div className="q">Q：{p.question}</div>
      <StdLine q={{ question: p.question, std_question: p.std }} />
      <div className="hit">
        📌 機構裡在 {shortTime(p.match.created_at)} 有人問過很像的問題：「{p.match.std_question}」
      </div>
      <Answer text={p.match.answer} />
      <Sources list={p.match.sources} />
      <div className="note">這是當時的答案（知識庫之後沒有更新過）。符合就直接沿用，不花查詢費用、也不算今天的次數。</div>
      <div className="btns">
        <button type="button" onClick={props.onFresh} disabled={props.busy}>
          🔄 重新查詢
        </button>
        <button type="button" className="primary" onClick={props.onUse} disabled={props.busy}>
          ✔ 這就是我要的
        </button>
      </div>
      <div className="tools">
        <button type="button" className="warn" onClick={props.onWrong} disabled={props.busy}>
          ⚠ 舊答案有誤，重新查詢
        </button>
      </div>
    </div>
  );
}
