/** 📅 行事曆（後台頁籤與 LINE 手機版個管師共用）。功能同舊系統 static/schedule.js：
 * 月檢視／日檢視、當天清單、待確認申請、新增／修改／刪除、時段重疊確認、通知個案、提醒預覽、國定假日與補班日。
 * 資料來源由 source 決定（後台 /api/appointments、手機 /api/liff/schedule/staff）。 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../api";
import { useFeedback } from "../ui/feedback";
import { addDays, apptName, caseLabel, fmtDay, monthCells, monthRange, parseDay, ymd, type Appt, type CaseOpt, type Meta } from "./logic";
import { deadlineText, lvCls, type Deadline } from "../work/logic";
import { EMPTY_META, REFRESH, type SchedSource, loadMode, useApptSave } from "./scheduleShared";
import { DayView, Item, KindTag } from "./DayView";
import { Editor } from "./ApptEditor";

interface Props {
  source: SchedSource;
  meta?: Partial<Meta>;
  /** 只看這位個案（從個案頁進來） */
  caseOnly?: number | null;
  onClearCase?: () => void;
  /** 展示帳號：可以操作畫面，但不會儲存（後端也會擋） */
  readOnly?: boolean;
  /** 進度圖的「排家訪」：打開時直接新增這種行程（個案用 caseOnly） */
  openNew?: Appt["kind"] | null;
}

export default function SchedulePage({ source, meta: meta0, caseOnly = null, onClearCase, readOnly = false, openNew = null }: Props) {
  const { confirm } = useFeedback();
  const today = ymd(new Date());
  const [view, setView] = useState(() => {
    const d = new Date();
    return { y: d.getFullYear(), m: d.getMonth() };
  });
  const [sel, setSel] = useState(today);
  const [mode, setMode] = useState<"month" | "day">(loadMode);
  const [showCancelled, setShowCancelled] = useState(false);
  const [meta, setMeta] = useState<Meta>({ ...EMPTY_META, ...meta0 });
  const [appts, setAppts] = useState<Appt[] | null>(null);
  const [pending, setPending] = useState<Appt[]>([]);
  const [deadlines, setDeadlines] = useState<Deadline[]>([]);
  const [cases, setCases] = useState<CaseOpt[]>([]);
  const [editing, setEditing] = useState<{ appt: Appt | null; day: string; time?: string; kind0?: Appt["kind"] } | null>(null);
  const [err, setErr] = useState("");
  // 進度圖的「排家訪」：開新增表單一次，然後把網址改回 #schedule:<個案>，重新整理時不會再開
  useEffect(() => {
    if (!openNew || !caseOnly || readOnly) return;
    setEditing({ appt: null, day: today, kind0: openNew });
    location.replace(`#schedule:${caseOnly}`); // 觸發 hashchange，外層的 openNew 跟著清掉，下次再按還會開
  }, [openNew, caseOnly, readOnly, today]);
  const editingRef = useRef(editing);
  editingRef.current = editing;

  const load = useCallback(async () => {
    const [start, end] = monthRange(view.y, view.m);
    try {
      const r = await source.list(start, end, caseOnly);
      setAppts(r.appointments);
      if (r.meta) setMeta((m) => ({ ...m, ...r.meta }));
      const p = await source.list(today, addDays(today, 119), caseOnly);
      setPending(p.appointments.filter((a) => a.status === "requested"));
      if (source.deadlines)
        setDeadlines((await source.deadlines(start, end).catch(() => [])).filter((x) => !caseOnly || x.case_id === caseOnly));
      setErr("");
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "讀取行程失敗");
    }
  }, [source, view.y, view.m, caseOnly, today]);

  useEffect(() => {
    void load();
    // 個案在 LINE 申請或其他人修改的行程會出現（分頁在背景、或正在編輯時不更新）
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible" && !editingRef.current) void load();
    }, REFRESH);
    return () => window.clearInterval(t);
  }, [load]);

  useEffect(() => {
    source.cases().then(setCases, () => setCases([]));
  }, [source]);

  const visible = useMemo(
    () => (appts ?? []).filter((a) => showCancelled || a.status !== "cancelled"),
    [appts, showCancelled],
  );
  const byDay = useMemo(() => {
    const m: Record<string, Appt[]> = {};
    for (const a of visible) (m[a.starts_at.slice(0, 10)] ||= []).push(a);
    return m;
  }, [visible]);
  const cells = useMemo(() => monthCells(view.y, view.m, meta), [view.y, view.m, meta]);
  const dlByDay = useMemo(() => {
    const m: Record<string, Deadline[]> = {};
    for (const x of deadlines) (m[x.deadline] ||= []).push(x);
    return m;
  }, [deadlines]);

  const goDay = (key: string) => {
    setSel(key);
    const d = parseDay(key);
    if (d.getFullYear() !== view.y || d.getMonth() !== view.m) setView({ y: d.getFullYear(), m: d.getMonth() });
  };
  const step = (n: number) => {
    if (mode === "day") return goDay(addDays(sel, n));
    const d = new Date(view.y, view.m + n, 1);
    setView({ y: d.getFullYear(), m: d.getMonth() });
  };
  const setModeSaved = (m: "month" | "day") => {
    setMode(m);
    try {
      localStorage.setItem("sched_mode", m);
    } catch {
      /* 無痕模式等存不了就算了 */
    }
  };

  const { save, remove } = useApptSave(source);

  const quickConfirm = async (a: Appt) => {
    if (!(await confirm(`確認 ${apptName(a)} 申請的 ${a.label}？\n會用 LINE 通知個案。`, "確定"))) return;
    await save(a.id, { status: "confirmed", notify: true });
    void load();
  };

  const caseName = caseOnly ? cases.find((c) => c.id === caseOnly) : undefined;
  const dayList = byDay[sel] ?? [];
  const holSel = meta.holidays[sel];
  const label = mode === "day" ? `${sel.slice(0, 4)} 年 ${fmtDay(sel)}` : `${view.y} 年 ${view.m + 1} 月`;

  return (
    <main className="page sc">
      <div className="sc-bar">
        <div className="sc-nav">
          <button type="button" onClick={() => step(-1)} aria-label={mode === "day" ? "前一天" : "上個月"}>
            ‹
          </button>
          <h2>{label}</h2>
          <button type="button" onClick={() => step(1)} aria-label={mode === "day" ? "後一天" : "下個月"}>
            ›
          </button>
          <button type="button" onClick={() => goDay(today)}>
            今天
          </button>
        </div>
        <div className="cs-seg" role="group" aria-label="檢視">
          <button type="button" className={mode === "month" ? "on" : ""} onClick={() => setModeSaved("month")}>
            月
          </button>
          <button type="button" className={mode === "day" ? "on" : ""} onClick={() => setModeSaved("day")}>
            日
          </button>
        </div>
        <label className="check sc-cancel">
          <input type="checkbox" checked={showCancelled} onChange={(e) => setShowCancelled(e.target.checked)} />
          顯示已取消
        </label>
        <button type="button" className="primary" onClick={() => setEditing({ appt: null, day: sel })}>
          ＋ 新增行程
        </button>
      </div>
      {caseOnly && (
        <div className="sc-filter">
          只看：<b>{caseName ? caseLabel(caseName) : `個案 #${caseOnly}`}</b>
          {onClearCase && (
            <button type="button" className="link" onClick={onClearCase}>
              看全部
            </button>
          )}
        </div>
      )}
      {err && <div className="msg err">{err}</div>}

      <div className="sc-body">
        <section className="card sc-main" aria-label={mode === "day" ? "日檢視" : "月曆"}>
          {appts === null ? (
            <div className="muted">載入中…</div>
          ) : mode === "month" ? (
            <div className="sc-grid">
              {"日一二三四五六".split("").map((w) => (
                <div key={w} className="sc-wd">
                  {w}
                </div>
              ))}
              {cells.map((c) => {
                const list = byDay[c.key] ?? [];
                const hol = c.holiday || c.makeup;
                return (
                  <div
                    key={c.key}
                    className={`sc-cell ${c.out ? "out" : ""} ${c.key === today ? "today" : ""} ${c.key === sel ? "sel" : ""} ${c.holiday ? "holiday" : ""}`}
                    title={hol || undefined}
                    onClick={() => goDay(c.key)}
                  >
                    <span className="num">{c.day}</span>
                    {hol && <span className="hname">{hol}</span>}
                    {list.slice(0, 3).map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        className={`sc-ev ${a.status}`}
                        title={`${a.kind_label}・${apptName(a)}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditing({ appt: a, day: c.key });
                        }}
                      >
                        <KindTag a={a} />
                        {a.starts_at.slice(11)} {apptName(a)}
                      </button>
                    ))}
                    {list.length > 3 && <div className="more">還有 {list.length - 3} 筆</div>}
                    {(dlByDay[c.key] ?? []).slice(0, 2).map((x, i) => (
                      <span key={i} className={`sc-dl ${lvCls(x.level)}`} title={deadlineText(x)}>
                        {deadlineText(x)}
                      </span>
                    ))}
                    {(dlByDay[c.key]?.length ?? 0) > 2 && <div className="more">期限還有 {dlByDay[c.key]!.length - 2} 件</div>}
                  </div>
                );
              })}
            </div>
          ) : (
            <DayView
              day={sel}
              list={dayList}
              meta={meta}
              onOpen={(a) => setEditing({ appt: a, day: sel })}
              onAdd={(time) => setEditing({ appt: null, day: sel, time })}
            />
          )}
        </section>

        <aside className="sc-side">
          {pending.length > 0 && (
            <div className="card sc-pending">
              <h3>待確認的申請（{pending.length}）</h3>
              {pending.map((a) => (
                <Item key={a.id} a={a} meta={meta} withDate onOpen={() => setEditing({ appt: a, day: a.starts_at.slice(0, 10) })}>
                  <div className="tools">
                    <button type="button" className="primary" onClick={() => void quickConfirm(a)}>
                      確認
                    </button>
                    <button type="button" onClick={() => setEditing({ appt: a, day: a.starts_at.slice(0, 10) })}>
                      改時間
                    </button>
                    <button type="button" className="danger" onClick={() => void remove(a).then((ok) => { if (ok) void load(); })}>
                      刪除
                    </button>
                  </div>
                </Item>
              ))}
            </div>
          )}
          <div className="card">
            <h3>
              {fmtDay(sel)} 的行程{holSel ? `（國定假日：${holSel}）` : ""}
            </h3>
            {(dlByDay[sel] ?? []).length > 0 && (
              <div className="sc-dls">
                <div className="small muted">⏰ 這天到期的工作（{dlByDay[sel]!.length}）</div>
                {dlByDay[sel]!.map((x, i) => (
                  <div key={i} className={`sc-dl-item ${lvCls(x.level)}`}>
                    {deadlineText(x)}
                    {x.owner_name ? `（${x.owner_name}）` : ""}
                  </div>
                ))}
              </div>
            )}
            {dayList.length ? (
              dayList.map((a) => <Item key={a.id} a={a} meta={meta} onOpen={() => setEditing({ appt: a, day: sel })} />)
            ) : (
              <div className="small muted">
                這天沒有行程。
                <button type="button" className="link" onClick={() => setEditing({ appt: null, day: sel })}>
                  在這天新增
                </button>
              </div>
            )}
          </div>
        </aside>
      </div>

      {editing && (
        <Editor
          key={editing.appt?.id ?? "new"}
          appt={editing.appt}
          day={editing.day}
          time={editing.time}
          kind0={editing.kind0}
          meta={meta}
          cases={cases}
          caseOnly={caseOnly}
          readOnly={readOnly}
          onClose={() => setEditing(null)}
          onSave={async (id, data) => {
            const ok = await save(id, data);
            if (ok) {
              setEditing(null);
              goDay(String(data.starts_at ?? editing.appt?.starts_at ?? sel).slice(0, 10));
              void load();
            }
          }}
          onDelete={async (a) => {
            if (await remove(a)) {
              setEditing(null);
              void load();
            }
          }}
        />
      )}
    </main>
  );
}

