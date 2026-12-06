/** 📝 個案計畫（後台頁籤）：同舊系統 crm.html／crm.js 的「個案計畫」。
 *
 * 編輯器照舊用瀏覽器內建的 contenteditable＋execCommand（docs/11 決定 1），存下來的 HTML 格式和舊系統一樣，伺服器存檔前會再清理。
 * 隨時存檔（三層保護）：①每次輸入立刻存到這台電腦（localStorage）②停 1.5 秒存到伺服器 ③關頁籤／瀏覽器時補送一次。
 * 下次打開時，若這台電腦有尚未上傳的內容會自動接回。伺服器每 10 分鐘留一個版本，可從「版本紀錄」還原。
 * 內文 div 由這個元件直接操作 DOM（React 不管它的子節點），所以用 ref 而不是 state。 */
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api, BASE, type GetToken } from "../api";
import { copyText, useFeedback } from "../ui/feedback";
import {
  caseNameOf,
  draftAction,
  draftClear,
  draftGet,
  draftSave,
  plainText,
  zoomLoad,
  zoomSave,
  zoomStep,
  type ConflictCurrent,
  type Plan,
  type PlanItem,
  type PNode,
  type Revision,
} from "./logic";
import { FormatButtons, useEditorTools } from "./editorTools";
import { MemoColumn } from "./MemoColumn";
import { PlanList } from "./PlanList";
import { ft, hms, type CaseChoice } from "./planParts";
import { RevisionPanel } from "./RevisionPanel";

interface Props {
  getToken: GetToken;
  demo: boolean;
  /** #plans:12＝只看個案 12 的計畫 */
  filterCase: number | null;
}

export default function PlansPage({ getToken, demo, filterCase }: Props) {
  const { toast, confirm } = useFeedback();
  const [list, setList] = useState<PlanItem[]>([]);
  const [q, setQ] = useState("");
  const [cases, setCases] = useState<CaseChoice[]>([]);
  const [pick, setPick] = useState("");
  const [cur, setCur] = useState<Plan | null>(null);
  const [status, setStatus] = useState<{ t: string; cls: string }>({ t: "", cls: "" });
  const [conflict, setConflict] = useState<ConflictCurrent | null>(null);
  const [note, setNote] = useState<{ text: string; ask?: { title: string; body: string } } | null>(null);
  const [revs, setRevs] = useState<Revision[] | null>(null);
  const [revView, setRevView] = useState<{ id: number; body: string } | null>(null);
  const [zoom, setZoom] = useState(zoomLoad);

  const titleRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const editRef = useRef<HTMLDivElement>(null);
  const printTitleRef = useRef<HTMLHeadingElement>(null);
  const token = useRef<string | null>(null);
  // 存檔狀態（同舊系統的 PL 物件）
  const PL = useRef({ id: 0, version: 0, dirty: false, timer: 0, retry: 0, pending: null as Promise<void> | null, again: false });

  const call = useCallback(
    async <T,>(path: string, body?: unknown) => {
      token.current = await getToken();
      return api<T>(path, token.current, body);
    },
    [getToken],
  );
  const state = (t: string, cls = "") => setStatus({ t, cls });
  const content = () => ({ title: (titleRef.current?.value ?? "").trim(), body: bodyRef.current?.innerHTML ?? "" });
  const saveDraft = () => {
    const p = PL.current;
    if (p.id) draftSave(p.id, { ...content(), base: p.version, at: Date.now() });
  };

  // ---------------- 清單 ----------------
  const loadList = useCallback(async () => {
    try {
      const qs = new URLSearchParams();
      if (filterCase) qs.set("case", String(filterCase));
      qs.set("q", q.trim());
      setList((await call<{ plans: PlanItem[] }>(`/api/plans?${qs}`)).plans);
    } catch (e) {
      toast(e instanceof Error ? e.message : "讀取失敗");
    }
  }, [call, filterCase, q, toast]);
  useEffect(() => {
    const t = window.setTimeout(() => void loadList(), 300);
    return () => window.clearTimeout(t);
  }, [loadList]);
  useEffect(() => {
    void call<{ cases: CaseChoice[] }>("/api/case_choices").then(
      (r) => setCases(r.cases),
      () => undefined,
    );
  }, [call]);

  // ---------------- 存檔 ----------------
  const postPlan = useCallback(async (id: number, data: unknown, keepalive = false) => {
    if (!keepalive) token.current = await getToken();
    return fetch(`${BASE}/api/plans/${id}`, {
      method: "POST",
      keepalive,
      headers: { "content-type": "application/json", ...(token.current ? { authorization: `Bearer ${token.current}` } : {}) },
      body: JSON.stringify(data),
    });
  }, [getToken]);

  const save = useCallback(
    (overwrite = false): Promise<void> => {
      const p = PL.current;
      window.clearTimeout(p.timer);
      if (!p.id || (!p.dirty && !overwrite)) return p.pending ?? Promise.resolve();
      if (p.pending) {
        p.again = true;
        return p.pending;
      }
      const id = p.id;
      const sent = content();
      state("儲存中…");
      p.pending = (async () => {
        try {
          const res = await postPlan(id, { ...sent, version: p.version, overwrite });
          const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          if (id !== p.id) return;
          if (res.status === 409 && b.conflict) {
            state("⚠ 有衝突，尚未儲存", "err");
            setConflict(b.current as ConflictCurrent);
            return;
          }
          if (res.status === 401) {
            state("登入已過期：內容已暫存在這台電腦，重新登入後打開這份計畫會自動接回", "err");
            return;
          }
          if (!res.ok) throw new Error(String(b.error ?? `錯誤 ${res.status}`));
          p.version = b.version as number;
          const now = content();
          if (now.title === sent.title && now.body === sent.body) {
            p.dirty = false;
            draftClear(id);
            state(`✓ 已存到伺服器 ${hms()}（換電腦也看得到）`, "ok");
          } else {
            saveDraft();
            p.again = true;
          }
          setList((l) => l.map((x) => (x.id === id && x.title !== sent.title ? { ...x, title: sent.title } : x)));
        } catch {
          state("⚠ 連線失敗：內容已暫存在這台電腦，5 秒後自動重試", "err");
          window.clearTimeout(p.retry);
          p.retry = window.setTimeout(() => void save(), 5000);
        } finally {
          p.pending = null;
          if (p.again) {
            p.again = false;
            void save();
          }
        }
      })();
      return p.pending;
    },
     
    [postPlan],
  );
  const flush = useCallback(async () => {
    const p = PL.current;
    if (p.id && p.dirty) await save();
    else if (p.pending) await p.pending;
  }, [save]);

  const edited = () => {
    const p = PL.current;
    if (!p.id) return;
    if (demo) {
      state("展示帳號：可以編輯，但不會儲存");
      return;
    }
    p.dirty = true;
    saveDraft();
    state("編輯中…（已暫存在這台電腦）");
    window.clearTimeout(p.timer);
    p.timer = window.setTimeout(() => void save(), 1500);
  };

  // 關頁籤、關瀏覽器、重新整理：用 keepalive 補送（頁面關掉後仍會送完）；本機草稿也已經存好
  useEffect(() => {
    const beacon = () => {
      const p = PL.current;
      if (!p.id || !p.dirty) return;
      saveDraft();
      const data = { ...content(), version: p.version };
      if (JSON.stringify(data).length < 60000) void postPlan(p.id, data, true).catch(() => undefined);
    };
    const before = (e: BeforeUnloadEvent) => {
      if (PL.current.dirty) {
        beacon();
        e.preventDefault();
        e.returnValue = "";
      }
    };
    const vis = () => {
      if (document.visibilityState === "hidden" && PL.current.dirty) void save();
    };
    window.addEventListener("pagehide", beacon);
    window.addEventListener("beforeunload", before);
    document.addEventListener("visibilitychange", vis);
    return () => {
      window.removeEventListener("pagehide", beacon);
      window.removeEventListener("beforeunload", before);
      document.removeEventListener("visibilitychange", vis);
      // 離開這個頁籤：還沒存的先送出
      const p = PL.current;
      window.clearTimeout(p.retry);
      if (p.dirty) void save();
    };
     
  }, [postPlan, save]);

  // ---------------- 打開 ----------------
  const open = useCallback(
    async (id: number) => {
      await flush();
      let p: Plan;
      try {
        p = await call<Plan>(`/api/plans/${id}`);
      } catch (e) {
        toast(e instanceof Error ? e.message : "讀取失敗");
        return;
      }
      const P = PL.current;
      window.clearTimeout(P.retry);
      Object.assign(P, { id, version: p.version, dirty: false });
      // 立刻畫出編輯器，下面才能填內容
      flushSync(() => {
        setCur(p);
        setRevs(null);
        setRevView(null);
        setConflict(null);
        setNote(null);
      });
      if (titleRef.current) titleRef.current.value = p.title;
      if (bodyRef.current) bodyRef.current.innerHTML = p.body || "<p><br></p>";
      state(demo ? "展示帳號：可以編輯，但不會儲存" : "✓ 已存在伺服器", "ok");
      const d = draftGet(id);
      const act = draftAction(d, p);
      if (d && act === "restore") {
        titleRef.current!.value = d.title;
        bodyRef.current!.innerHTML = d.body;
        P.dirty = true;
        void save();
        setNote({ text: `已接回這台電腦上 ${new Date(d.at).toLocaleString("zh-TW", { hour12: false })} 尚未上傳的內容，並已重新存檔。` });
      } else if (d && act === "ask") {
        setNote({
          text: `這台電腦有 ${new Date(d.at).toLocaleString("zh-TW", { hour12: false })} 尚未上傳的草稿，但這份計畫之後又被修改過。`,
          ask: { title: d.title, body: d.body },
        });
      } else if (act === "clear") draftClear(id);
      if (window.matchMedia("(max-width: 1000px)").matches) editRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    },
    [call, demo, flush, save, toast],
  );
  // 從瀏覽器快取回來：重新讀最新版
  useEffect(() => {
    const show = (e: PageTransitionEvent) => {
      if (e.persisted && PL.current.id) void open(PL.current.id);
    };
    window.addEventListener("pageshow", show);
    return () => window.removeEventListener("pageshow", show);
  }, [open]);

  const create = async (c: CaseChoice) => {
    setPick("");
    try {
      const p = await call<Plan>("/api/plans", { case_id: c.id });
      await loadList();
      await open(p.id);
      titleRef.current?.select();
    } catch (e) {
      toast(e instanceof Error ? e.message : "新增失敗");
    }
  };

  // ---------------- 工具列（格式工具在 editorTools.tsx） ----------------
  const { tools, exec, block, font, onKeyDown } = useEditorTools(bodyRef, edited, toast);

  const setZoomTo = (v: number) => {
    setZoom(v);
    zoomSave(v);
  };
  // Ctrl＋滑鼠滾輪縮放（要 passive:false 才能擋掉瀏覽器本身的縮放）
  const paperRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = paperRef.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      setZoom((z) => {
        const v = zoomStep(z, e.deltaY < 0 ? 1 : -1);
        zoomSave(v);
        return v;
      });
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [cur?.id]);

  // ---------------- 複製、版本、列印、刪除 ----------------
  const copy = async () => {
    const text = plainText(bodyRef.current as unknown as PNode);
    if (!text) return toast("內文是空的");
    if (!(await copyText(text))) return toast("複製失敗，請手動選取內文後按 Ctrl+C");
    toast(`已複製 ${text.length} 字，可以貼到照管系統`);
  };
  const toggleRevs = async () => {
    if (revs) {
      setRevs(null);
      setRevView(null);
      return;
    }
    await flush();
    try {
      setRevs((await call<{ revisions: Revision[] }>(`/api/plans/${PL.current.id}/revisions`)).revisions);
    } catch (e) {
      toast(e instanceof Error ? e.message : "讀取失敗");
    }
  };
  const viewRev = async (rid: number) => {
    try {
      const v = await call<{ id: number; body: string }>(`/api/plans/${PL.current.id}/revisions/${rid}`);
      setRevView({ id: v.id, body: v.body });
    } catch (e) {
      toast(e instanceof Error ? e.message : "讀取失敗");
    }
  };
  const restore = async (rid: number) => {
    if (!(await confirm("還原成這個版本？目前的內容會先留成一個版本，之後還能再還原回來。", "還原"))) return;
    await flush();
    try {
      await call(`/api/plans/${PL.current.id}/restore`, { rev_id: rid });
      draftClear(PL.current.id);
      await open(PL.current.id);
      toast("已還原");
    } catch (e) {
      toast(e instanceof Error ? e.message : "還原失敗");
    }
  };
  const print = async () => {
    await flush();
    if (printTitleRef.current) printTitleRef.current.textContent = titleRef.current?.value ?? "";
    document.body.classList.add("print-plan");
    window.print();
    document.body.classList.remove("print-plan");
  };
  const del = async () => {
    if (!(await confirm(`刪除「${titleRef.current?.value ?? ""}」？`, "刪除", true))) return;
    await flush();
    try {
      await call(`/api/plans/${PL.current.id}/delete`, {});
      draftClear(PL.current.id);
      Object.assign(PL.current, { id: 0, dirty: false });
      setCur(null);
      void loadList();
      toast("已刪除");
    } catch (e) {
      toast(e instanceof Error ? e.message : "刪除失敗");
    }
  };

  // ---------------- 衝突、草稿 ----------------
  const keepMine = async () => {
    if (!conflict) return;
    PL.current.version = conflict.version;
    PL.current.dirty = true;
    setConflict(null);
    await save(true);
  };
  const takeTheirs = async () => {
    if (!(await confirm("改看對方的版本？您這次的修改會被捨棄。", "改看對方的版本"))) return;
    draftClear(PL.current.id);
    PL.current.dirty = false;
    setConflict(null);
    await open(PL.current.id);
  };
  const draftUse = async () => {
    if (!note?.ask) return;
    titleRef.current!.value = note.ask.title;
    bodyRef.current!.innerHTML = note.ask.body;
    PL.current.dirty = true;
    setNote(null);
    await save(true);
  };

  const matches = pick.trim()
    ? cases.filter((c) => `${c.alias} ${c.display_name}`.toLowerCase().includes(pick.trim().toLowerCase())).slice(0, 8)
    : [];
  const filterName = filterCase ? cases.find((c) => c.id === filterCase) : null;

  return (
    <main className="page pl-page">
      <PlanList
        pick={pick}
        setPick={setPick}
        matches={matches}
        create={create}
        q={q}
        setQ={setQ}
        filterCase={filterCase}
        filterName={filterName}
        list={list}
        cur={cur}
        open={open}
      />

      <section className="card pl-edit" ref={editRef}>
        {!cur ? (
          <div className="empty">選擇左邊的計畫，或在上方輸入個案名字新增一份</div>
        ) : (
          <>
            <div className="pl-top">
              <input ref={titleRef} maxLength={80} aria-label="計畫名稱" onInput={edited} defaultValue={cur.title} />
              <span className="small muted">
                {caseNameOf(cur)}・最後修改：{cur.updated_by_name ?? ""} {ft(cur.updated_at)}
              </span>
              <span className={`pl-status ${status.cls}`} aria-live="polite">
                {status.t}
              </span>
            </div>
            {/* 個案要求改計畫時先試算額度。CMS 等級、福利身分目前沒有個案資料欄位，先預留位置，試算頁手動選（2026-11-28）。 */}
            <div className="pl-calc">
              <span className="pl-calc-slot">CMS 等級：尚未填</span>
              <span className="pl-calc-slot">福利身分：尚未填</span>
              <a className="pl-calc-go" href="#calc" target="_blank" rel="noopener">
                🧮 試算額度
              </a>
            </div>
            <div className="pl-tools" role="toolbar" aria-label="格式" onMouseDown={(e) => (e.target as Element).closest("[data-keep]") && e.preventDefault()}>
              <FormatButtons tools={tools} exec={exec} block={block} font={font} />
              <span className="pl-zoom" title="只改變畫面顯示大小，不影響內容與列印（Ctrl＋滑鼠滾輪也可以）">
                <button type="button" aria-label="縮小" onClick={() => setZoomTo(zoomStep(zoom, -1))}>
                  －
                </button>
                <button type="button" className="zv" onClick={() => setZoomTo(100)}>
                  {zoom}%
                </button>
                <button type="button" aria-label="放大" onClick={() => setZoomTo(zoomStep(zoom, 1))}>
                  ＋
                </button>
              </span>
              <span className="grow" />
              <button type="button" title="複製成純文字（保留 1. 2. 3. 編號），可以直接貼到照管系統" onClick={() => void copy()}>
                📋 複製內文
              </button>
              <button type="button" className={revs ? "on" : ""} onClick={() => void toggleRevs()}>
                🕘 版本紀錄
              </button>
              <button type="button" onClick={() => void print()}>
                🖨 列印
              </button>
              <button type="button" className="danger" onClick={() => void del()}>
                刪除
              </button>
            </div>
            {conflict && (
              <div className="msg warn pl-msg">
                「{conflict.updated_by_name || "其他人"}」在 {ft(conflict.updated_at)} 也修改了這份計畫。您的內容仍暫存在這台電腦。
                <div className="btns">
                  <button type="button" className="primary" onClick={() => void keepMine()}>
                    用我的版本覆蓋（對方的內容會留在版本紀錄）
                  </button>
                  <button type="button" onClick={() => void takeTheirs()}>
                    改看對方的版本
                  </button>
                </div>
              </div>
            )}
            {note && (
              <div className="msg ok pl-msg">
                {note.text}
                {note.ask && (
                  <div className="btns">
                    <button type="button" className="primary" onClick={() => void draftUse()}>
                      改用我的草稿
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        draftClear(PL.current.id);
                        setNote(null);
                      }}
                    >
                      捨棄草稿
                    </button>
                  </div>
                )}
              </div>
            )}
            {revs && <RevisionPanel revs={revs} revView={revView} viewRev={viewRev} restore={restore} />}
            <div className="pl-paper" ref={paperRef}>
              <h1 className="pl-print-title" ref={printTitleRef} />
              <div
                ref={bodyRef}
                className="pl-body pl-doc"
                contentEditable
                suppressContentEditableWarning
                spellCheck={false}
                aria-label="計畫內容"
                style={{ zoom: zoom / 100 }}
                onInput={edited}
                onKeyDown={onKeyDown}
                onPaste={(e) => {
                  // 貼上一律用純文字，避免帶進 Word／網頁的雜亂格式
                  e.preventDefault();
                  document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
                }}
              />
            </div>
          </>
        )}
      </section>
      <MemoColumn call={call} />
    </main>
  );
}

