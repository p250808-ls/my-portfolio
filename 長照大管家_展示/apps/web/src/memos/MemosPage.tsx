/** 🗒️ 備忘錄（⑦）：個人的，只有自己看得到。日期＋標題＋自動編號的項目；可連結個案、標記「醫院／照專的電話通知」（個案頁會提示）。
 * 行為同舊系統 static/crm.js 的備忘錄段落：項目裡按 Enter 新增下一項、可上下移、離開前提醒還沒儲存。 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { groupByMonth, memoDateLabel, memoMatch, twToday, type Memo } from "../admin/logic";
import { useFeedback } from "../ui/feedback";

interface CaseChoice {
  id: number;
  display_name: string;
  alias: string;
}
interface Draft {
  id: number | null;
  memo_date: string;
  title: string;
  items: string[];
  case_id: number | null;
  notice: boolean;
}
const blank = (): Draft => ({ id: null, memo_date: twToday(), title: "", items: [""], case_id: null, notice: false });
const toDraft = (m: Memo): Draft => ({
  id: m.id,
  memo_date: m.memo_date,
  title: m.title,
  items: m.items.length ? [...m.items] : [""],
  case_id: m.case_id,
  notice: !!m.notice,
});

interface Props {
  getToken: () => Promise<string | null>;
  demo: boolean;
  /** #memos:12 打開第 12 則；#memos:new 直接開新的（計畫頁「＋ 新增」） */
  openId: number | "new" | null;
  /** 手機行事曆用 LIFF 的 API（同一套規則） */
  paths?: { memos: string; cases: string };
}
const BACKOFFICE = { memos: "/api/memos", cases: "/api/case_choices" };

export default function MemosPage({ getToken, demo, openId, paths = BACKOFFICE }: Props) {
  const fb = useFeedback();
  const [list, setList] = useState<Memo[] | null>(null);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  const [cur, setCur] = useState<Draft | null>(null);
  const [dirty, setDirty] = useState(false);
  const [cases, setCases] = useState<CaseChoice[]>([]);
  const [busy, setBusy] = useState(false);
  const itemRefs = useRef<(HTMLTextAreaElement | null)[]>([]);
  const focusNext = useRef<number | null>(null);
  const call = useCallback(async <T,>(path: string, body?: unknown) => api<T>(path, await getToken(), body), [getToken]);

  const load = useCallback(async () => {
    try {
      const r = await call<{ memos: Memo[] }>(paths.memos);
      setList(r.memos);
      setErr("");
      return r.memos;
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "讀取失敗");
      return [];
    }
  }, [call, paths.memos]);

  useEffect(() => {
    void load().then((ms) => {
      if (openId === "new") {
        setCur(blank());
        focusNext.current = 0;
      } else if (openId) {
        const m = ms.find((x) => x.id === openId);
        if (m) setCur(toDraft(m));
      }
    });
    void call<{ cases: CaseChoice[] }>(paths.cases).then(
      (r) => setCases(r.cases),
      () => setCases([]),
    );
  }, [load, call, openId, paths.cases]);

  // 關頁籤或重新整理時，有沒存的修改就提醒
  useEffect(() => {
    if (!dirty) return;
    const on = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", on);
    return () => window.removeEventListener("beforeunload", on);
  }, [dirty]);

  useEffect(() => {
    if (focusNext.current === null) return;
    const t = itemRefs.current[focusNext.current];
    focusNext.current = null;
    if (t) {
      t.focus();
      t.setSelectionRange(t.value.length, t.value.length);
    }
  });

  const leaveOk = async () => !dirty || (await fb.confirm("這則備忘錄還沒儲存，確定要放棄修改嗎？", "放棄修改", true));
  const open = async (m: Memo | null) => {
    if (!(await leaveOk())) return;
    setCur(m ? toDraft(m) : blank());
    setDirty(false);
    if (!m) focusNext.current = 0;
  };
  const edit = (patch: Partial<Draft>) => {
    setCur((c) => (c ? { ...c, ...patch } : c));
    setDirty(true);
  };
  const setItems = (items: string[], focus?: number) => {
    if (focus !== undefined) focusNext.current = focus;
    edit({ items: items.length ? items : [""] });
  };

  const save = async () => {
    if (!cur) return;
    const data: Record<string, unknown> = {
      memo_date: cur.memo_date,
      title: cur.title.trim(),
      items: cur.items.map((x) => x.trim()).filter(Boolean),
      case_id: cur.case_id,
      notice: cur.notice,
    };
    if (cur.notice && !cur.case_id) return fb.toast("標記電話通知時，請選擇相關個案");
    if (cur.id) data.id = cur.id;
    setBusy(true);
    try {
      const r = await call<{ memo: Memo }>(paths.memos, data);
      setDirty(false);
      fb.toast(cur.id ? "已儲存修改" : "已新增備忘錄");
      const ms = await load();
      setCur(toDraft(ms.find((m) => m.id === r.memo.id) ?? r.memo));
    } catch (e) {
      fb.toast(e instanceof ApiError ? e.message : "儲存失敗");
    } finally {
      setBusy(false);
    }
  };
  const cancel = async () => {
    if (!(await leaveOk())) return;
    const m = cur?.id ? list?.find((x) => x.id === cur.id) : null;
    setCur(m ? toDraft(m) : null);
    setDirty(false);
  };
  const remove = async () => {
    if (!cur?.id) return;
    const lines = cur.items.filter(Boolean).map((x, i) => `${i + 1}. ${x}`).join("\n");
    const ok = await fb.confirm(
      `刪除這則備忘錄？刪除後無法復原。\n\n${memoDateLabel(cur.memo_date)} ${cur.title || "（無標題）"}${lines ? `\n${lines}` : ""}`,
      "確定刪除",
      true,
    );
    if (!ok) return;
    try {
      await call(paths.memos, { delete: cur.id });
      fb.toast("已刪除");
      setCur(null);
      setDirty(false);
      await load();
    } catch (e) {
      fb.toast(e instanceof ApiError ? e.message : "刪除失敗");
    }
  };

  const today = twToday();
  const shown = (list ?? []).filter((m) => memoMatch(m, q));
  const saved = cur?.id ? list?.find((m) => m.id === cur.id) : null;

  return (
    <main className="page pl-page">
      <section className="card pl-list">
        <button type="button" className="primary" onClick={() => void open(null)}>
          ＋ 新增備忘錄
        </button>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜尋標題或內容" aria-label="搜尋備忘錄" />
        <div className="small muted">只有自己看得到；日期由近到遠排列</div>
        {err && <div className="msg err">{err}</div>}
        <div className="pl-items">
          {list === null ? (
            <div className="muted pad">載入中…</div>
          ) : !shown.length ? (
            <div className="muted pad">{list.length ? "沒有符合的備忘錄" : "還沒有備忘錄，按上方「新增備忘錄」"}</div>
          ) : (
            groupByMonth(shown).map(([g, ms]) => (
              <div key={g}>
                <div className="mm-group">{g}</div>
                {ms.map((m) => (
                  <button type="button" key={m.id} className={`pl-item ${cur?.id === m.id ? "on" : ""}`} onClick={() => void open(m)}>
                    <span className="m">
                      {memoDateLabel(m.memo_date)}
                      {m.memo_date === today && <span className="mm-today">今天</span>}
                      {m.notice ? " 📞" : ""}
                    </span>
                    {m.title && <span className="t">{m.title}</span>}
                    <span className="m">{m.items.slice(0, 3).map((x, i) => `${i + 1}. ${x}`).join("　") || "（沒有項目）"}</span>
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
      </section>

      <section className="card mm-edit">
        {!cur ? (
          <div className="muted pad">選擇左邊的備忘錄，或按「新增備忘錄」</div>
        ) : (
          <>
            <h2>{cur.id ? "修改備忘錄" : "新增備忘錄"}</h2>
            <div className="mm-form">
              <label>
                日期
                <input type="date" value={cur.memo_date} onChange={(e) => edit({ memo_date: e.target.value })} />
              </label>
              <label className="mm-title">
                標題（選填）
                <input value={cur.title} maxLength={60} placeholder="例如：週會待辦、家訪準備" onChange={(e) => edit({ title: e.target.value })} />
              </label>
              <label>
                相關個案（選填）
                <select value={cur.case_id ?? ""} onChange={(e) => edit({ case_id: e.target.value ? Number(e.target.value) : null })}>
                  <option value="">（不連結個案）</option>
                  {cases.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.alias || c.display_name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="chk">
                <input type="checkbox" checked={cur.notice} onChange={(e) => edit({ notice: e.target.checked })} /> 這是醫院／照專的電話通知（個案頁會提示）
              </label>
            </div>
            <h3>項目</h3>
            <ol className="mm-items">
              {cur.items.map((x, i) => (
                <li key={i}>
                  <span className="no">{i + 1}.</span>
                  <textarea
                    ref={(el) => {
                      itemRefs.current[i] = el;
                    }}
                    rows={1}
                    maxLength={500}
                    aria-label={`第 ${i + 1} 項`}
                    value={x}
                    onChange={(e) => setItems(cur.items.map((v, j) => (j === i ? e.target.value : v)))}
                    onKeyDown={(e) => {
                      // Shift+Enter 換行；中文選字中不處理
                      if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
                      e.preventDefault();
                      const v = [...cur.items];
                      v.splice(i + 1, 0, "");
                      setItems(v, i + 1);
                    }}
                  />
                  <span className="ops">
                    <button type="button" title="上移" aria-label="上移" disabled={i === 0} onClick={() => {
                      const v = [...cur.items];
                      [v[i - 1], v[i]] = [v[i]!, v[i - 1]!];
                      setItems(v, i - 1);
                    }}>
                      ↑
                    </button>
                    <button type="button" title="下移" aria-label="下移" disabled={i === cur.items.length - 1} onClick={() => {
                      const v = [...cur.items];
                      [v[i + 1], v[i]] = [v[i]!, v[i + 1]!];
                      setItems(v, i + 1);
                    }}>
                      ↓
                    </button>
                    <button type="button" className="danger-text" title="刪除這一項" aria-label="刪除這一項" onClick={() => {
                      const v = cur.items.filter((_, j) => j !== i);
                      setItems(v, Math.max(0, i - 1));
                    }}>
                      ✕
                    </button>
                  </span>
                </li>
              ))}
            </ol>
            <button type="button" onClick={() => setItems([...cur.items, ""], cur.items.length)}>
              ＋ 新增項目
            </button>
            <p className="small muted">在項目裡按 Enter 會新增下一項；序號會自動重新編排。</p>
            <div className="btns">
              <button type="button" className="primary" disabled={busy} onClick={() => void save()}>
                ✔ 儲存
              </button>
              <button type="button" onClick={() => void cancel()}>
                取消
              </button>
              {cur.id && (
                <button type="button" className="danger" onClick={() => void remove()}>
                  🗑 刪除這則備忘錄
                </button>
              )}
              <span className="small muted" aria-live="polite">
                {demo ? "展示帳號：可以試用，但不會儲存" : saved ? `最後修改：${saved.updated_at.replace("T", " ").slice(0, 16)}` : ""}
              </span>
            </div>
          </>
        )}
      </section>
    </main>
  );
}
