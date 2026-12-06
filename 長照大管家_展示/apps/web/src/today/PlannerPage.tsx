/** 📋 今日待辦的三種畫面（docs/14）：上方切換「清單｜時間軸｜週行事曆」，記住上次看的。後台與手機（LIFF）共用。
 *  ・清單：TodayPage（期限倒數清單，docs/13）
 *  ・時間軸：每位個案接下來 8 週（手機 4 週）各件事可以做的時間窗；點色塊直接處理
 *  ・週行事曆：每天的行程＋容量條；右邊「待排入」拖到某一天＝開新增行程（按儲存才建立）；行程拖到別天＝改期 */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { ApiError } from "../api";
import { Editor } from "../schedule/ApptEditor";
import { EMPTY_META, useApptSave, type SchedSource } from "../schedule/scheduleShared";
import type { Appt, CaseOpt, Meta } from "../schedule/logic";
import { useFeedback } from "../ui/feedback";
import type { WorkSource } from "../work/sources";
import {
  addDaysIso,
  barPos,
  capLevel,
  daysFrom,
  freeSlot,
  hours,
  lanes,
  md,
  quietestDay,
  shownDays,
  TL_KIND,
  WD,
  wdOf,
  type Pending,
  type TimelinePayload,
  type WeekAppt,
  type WeekPayload,
} from "./planner";
import TodayPage, { ItemActions, type TodaySource } from "./TodayPage";

type View = "list" | "timeline" | "week";
const VIEWS: [View, string][] = [
  ["list", "清單"],
  ["timeline", "時間軸"],
  ["week", "週行事曆"],
];
function loadView(): View {
  try {
    const v = localStorage.getItem("today_view");
    return v === "timeline" || v === "week" ? v : "list";
  } catch {
    return "list";
  }
}

interface StaffOpt {
  id: number;
  display_name: string;
  active?: boolean;
}
interface Props {
  source: TodaySource;
  work: WorkSource;
  sched: SchedSource;
  /** 手機版行事曆的設定（後台從 /api/appointments 讀） */
  meta?: Partial<Meta>;
  isAdmin: boolean;
  /** 管理員切換「看誰的」 */
  staff?: StaffOpt[];
  readOnly?: boolean;
  onOpenCase?: (caseId: number) => void;
  onSchedule: (caseId: number) => void;
  onFlows?: (caseId: number | null) => void;
}

export default function PlannerPage(props: Props) {
  const [view, setView] = useState<View>(loadView);
  const pick = (v: View) => {
    setView(v);
    try {
      localStorage.setItem("today_view", v);
    } catch {
      /* 無痕模式存不了就算了 */
    }
  };
  return (
    <div className="pl">
      <div className="cs-seg pl-views" role="group" aria-label="檢視方式">
        {VIEWS.map(([k, label]) => (
          <button key={k} type="button" className={view === k ? "on" : ""} aria-pressed={view === k} onClick={() => pick(k)}>
            {label}
          </button>
        ))}
      </div>
      {view === "list" ? (
        <TodayPage source={props.source} work={props.work} isAdmin={props.isAdmin} onOpenCase={props.onOpenCase} onSchedule={props.onSchedule} onFlows={props.onFlows} />
      ) : view === "timeline" ? (
        <TimelineView {...props} />
      ) : (
        <WeekView {...props} />
      )}
    </div>
  );
}

/** 管理員：看誰的（時間軸多一個「全機構」）。 */
function OwnerPick({ staff, owner, setOwner, all }: { staff: StaffOpt[]; owner: string; setOwner: (v: string) => void; all: boolean }) {
  return (
    <label className="small pl-owner">
      看誰的
      <select value={owner} onChange={(e) => setOwner(e.target.value)}>
        <option value="">我的</option>
        {all && <option value="all">全機構</option>}
        {staff
          .filter((s) => s.active !== false)
          .map((s) => (
            <option key={s.id} value={String(s.id)}>
              {s.display_name}
            </option>
          ))}
      </select>
    </label>
  );
}

function useRun(reload: () => Promise<void>) {
  const fb = useFeedback();
  return async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      fb.toast(ok);
      await reload();
      return true;
    } catch (e) {
      fb.toast(e instanceof ApiError ? e.message : "儲存失敗");
      return false;
    }
  };
}

// ---------------- 個案 × 週時間軸 ----------------
/** 刻度：週（一眼看完整段期間）或日（每天一格、可左右拉；2026-11-29 使用者要求），記在瀏覽器。 */
type Scale = "week" | "day";
const SCALE_KEY = "tl-scale";
const readScale = (): Scale => {
  try {
    return localStorage.getItem(SCALE_KEY) === "day" ? "day" : "week";
  } catch {
    return "week";
  }
};
/** 日檢視每天的寬度（px）：一週約 220px，大部分色塊放得下「內容・起訖」 */
const DAY_W = 32;

/** 「隱藏例行工作」開關記在瀏覽器（無痕視窗存不了就用預設：顯示）。 */
const HIDE_KEY = "tl-hide-routine";
const readHide = () => {
  try {
    return localStorage.getItem(HIDE_KEY) === "1";
  } catch {
    return false;
  }
};

function TimelineView({ source, work, isAdmin, staff = [], onOpenCase, onSchedule, onFlows }: Props) {
  const [from, setFrom] = useState("");
  const [owner, setOwner] = useState("");
  const [p, setP] = useState<TimelinePayload | null>(null);
  const [err, setErr] = useState("");
  const [sel, setSel] = useState<{ row: number; bar: number } | null>(null);
  const [scale, setScaleState] = useState<Scale>(readScale);
  const setScale = (v: Scale) => {
    setScaleState(v);
    try {
      localStorage.setItem(SCALE_KEY, v);
    } catch {
      /* 存不了就只在這次有效 */
    }
  };
  const scroller = useRef<HTMLDivElement>(null);
  // 例行工作＝還沒到預警的色塊（每月電訪、家訪窗口、複評……）：平常畫成白底虛框；打開開關就整個不畫
  const [hide, setHideState] = useState(readHide);
  const setHide = (v: boolean) => {
    setSel(null);
    setHideState(v);
    try {
      localStorage.setItem(HIDE_KEY, v ? "1" : "0");
    } catch {
      /* 存不了就只在這次有效 */
    }
  };
  const rows = useMemo(() => (p && hide ? p.rows.map((r) => ({ ...r, bars: r.bars.filter((b) => b.level) })).filter((r) => r.bars.length) : (p?.rows ?? [])), [p, hide]);
  const load = useCallback(async () => {
    try {
      setP(await source.timeline(from, owner));
      setErr("");
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "讀取失敗");
    }
  }, [source, from, owner]);
  useEffect(() => void load(), [load]);
  const run = useRun(load);
  // 日檢視：打開、換期間時捲到「這週的週一」（這週開始的色塊從頭看得到）；今天不在這段期間就從頭看
  useEffect(() => {
    const el = scroller.current;
    if (!el || !p || scale !== "day") return;
    const t = daysFrom(p.start, p.today);
    el.scrollLeft = t >= 0 && t < p.weeks * 7 ? Math.max(0, (t - wdOf(p.today)) * DAY_W) : 0;
  }, [p, scale]);

  if (err) return <div className="msg err">{err}</div>;
  if (!p) return <div className="muted">載入中…</div>;
  const total = p.weeks * 7;
  const day = scale === "day";
  const todayPos = daysFrom(p.start, p.today);
  const picked = sel ? rows[sel.row]?.bars[sel.bar] : undefined;
  const pickedRow = sel ? rows[sel.row] : undefined;
  const step = (n: number) => {
    setSel(null);
    setFrom(addDaysIso(p.start, n * 7));
  };
  return (
    <div className="tl">
      <div className="pl-bar">
        <div className="sc-nav">
          <button type="button" onClick={() => step(-p.weeks)} aria-label="往前">
            ‹
          </button>
          <b>
            {md(p.start)}～{md(p.end)}
          </b>
          <button type="button" onClick={() => step(p.weeks)} aria-label="往後">
            ›
          </button>
          {from && (
            <button type="button" onClick={() => (setSel(null), setFrom(""))}>
              本週
            </button>
          )}
        </div>
        <div className="cs-seg tl-scale" role="group" aria-label="時間刻度">
          {(
            [
              ["week", "週"],
              ["day", "日"],
            ] as const
          ).map(([k, label]) => (
            <button key={k} type="button" className={scale === k ? "on" : ""} aria-pressed={scale === k} onClick={() => setScale(k)}>
              {label}
            </button>
          ))}
        </div>
        {isAdmin && <OwnerPick staff={staff} owner={owner} setOwner={(v) => (setSel(null), setOwner(v))} all />}
      </div>
      <div className="tl-legend small muted">
        <span className="tl-sw phone" /> 電訪　<span className="tl-sw home" /> 家訪窗口　<span className="tl-sw review" /> 計畫複評
        <span className="tl-sw plan" /> 送計畫／AA02／流程　<span className="tl-sw overdue" /> 已逾期　<span className="tl-sw snoozed" /> 延後中
        {!hide && (
          <>
            <span className="tl-sw future" /> 還沒到預警（例行工作）
          </>
        )}
        <label className="tl-hide">
          <input type="checkbox" checked={hide} onChange={(e) => setHide(e.target.checked)} /> 隱藏例行工作
        </label>
      </div>
      {!rows.length ? (
        <div className="msg ok">{hide && p.rows.length ? "這段期間沒有快到期或逾期的工作。取消「隱藏例行工作」可以看全部排程。" : "這段期間沒有要做的事。"}</div>
      ) : (
        <div ref={scroller} className={day ? "tl-scroll card" : "card"}>
        <div
          className={day ? "tl-grid day" : "tl-grid"}
          style={{ ["--weeks" as string]: p.weeks, ["--days" as string]: total, ["--day-w" as string]: `${DAY_W}px`, ["--off" as string]: wdOf(p.start) }}
        >
          <div className="tl-name tl-h" />
          {day ? (
            <div className="tl-days tl-h">
              {Array.from({ length: total }, (_, i) => {
                const d = addDaysIso(p.start, i);
                const w = wdOf(d);
                return (
                  <div key={i} className={`${i === todayPos ? "now" : ""} ${w >= 5 ? "we" : ""} ${w === 0 ? "mk" : ""}`}>
                    {/* 日期只標在每週一（和第一天），其他天只寫幾號 */}
                    <small>{w === 0 || i === 0 ? md(d) : " "}</small>
                    {+d.slice(8, 10)}
                    <small>{WD[w]}</small>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="tl-weeks tl-h">
              {Array.from({ length: p.weeks }, (_, i) => (
                <div key={i} className={todayPos >= i * 7 && todayPos < i * 7 + 7 ? "now" : ""}>
                  W{i + 1}
                  <small>{md(addDaysIso(p.start, i * 7))}</small>
                </div>
              ))}
            </div>
          )}
          {rows.map((r, ri) => {
            const { lane, count } = lanes(r.bars);
            return (
              <div key={r.case_id} className="tl-r">
                <div className={`tl-name ${r.level ?? ""}`}>
                  {onOpenCase ? (
                    <button type="button" className="link td-case" onClick={() => onOpenCase(r.case_id)}>
                      {r.case_name}
                    </button>
                  ) : (
                    <b>{r.case_name}</b>
                  )}
                  {p.scope === "all" && r.owner_name && <small className="muted">{r.owner_name}</small>}
                </div>
                <div className="tl-track" style={{ height: count * 24 + 4 }}>
                  {todayPos >= 0 && todayPos < total && <div className="tl-today" style={{ left: `${((todayPos + 0.5) * 100) / total}%` }} />}
                  {r.bars.map((b, bi) => {
                    const pos = barPos(b, p.start, total);
                    const cls = b.snooze ? "snoozed" : b.level === "overdue" ? "overdue" : b.kind === "keyin" || b.kind === "flow" ? "plan" : b.kind;
                    const on = sel?.row === ri && sel.bar === bi;
                    return (
                      <button
                        key={bi}
                        type="button"
                        className={`tl-b ${cls} ${b.level ? "lv-" + b.level : "future"} ${on ? "on" : ""}`}
                        style={{ left: `${pos.left}%`, width: `${pos.width}%`, top: lane[bi]! * 24 + 2 }}
                        title={`${r.case_name}・${b.label}（${md(b.start)}～${md(b.end)}）`}
                        aria-label={`${r.case_name} ${b.label} ${md(b.start)} 到 ${md(b.end)}`}
                        onClick={() => setSel(on ? null : { row: ri, bar: bi })}
                      >
                        {/* 2026-11-29 使用者要求：色塊夠長就直接顯示內容，太短才只寫種類（寬度判斷在 styles.css 的 @container tl-b）；游標指著的提示照舊 */}
                        <span className="tl-txt tl-long">
                          {b.label}・{md(b.start)}～{md(b.end)}
                        </span>
                        <span className="tl-txt tl-mid">{b.label}</span>
                        <span className="tl-txt tl-short">{TL_KIND[b.kind].short}</span>
                        {b.booked_on && <span className="tl-dot" style={{ left: `${(daysFrom(b.start, b.booked_on) * 100) / Math.max(daysFrom(b.start, b.end) + 1, 1)}%` }} title={`已約 ${md(b.booked_on)}`} />}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
          <div className="tl-name tl-f small muted">每週件數</div>
          <div className="tl-weeks tl-f">
            {p.week_totals.map((n, i) => (
              <div key={i} className={n >= Math.max(...p.week_totals) && n > 0 ? "peak" : ""}>
                {n}
              </div>
            ))}
          </div>
        </div>
        </div>
      )}
      {picked && pickedRow && (
        <div className="card tl-detail">
          <div className="td-row">
            <div className={`td-due ${picked.level ?? ""}`}>{TL_KIND[picked.kind].short}</div>
            <div className="td-main">
              <div>
                <b>{pickedRow.case_name}</b>　{picked.label}
              </div>
              <div className="small muted">
                {picked.level === "overdue" ? "已逾期（紅色畫到今天）" : `時間窗 ${md(picked.start)}～${md(picked.end)}`}
                {picked.booked_on ? `・已約 ${md(picked.booked_on)}` : ""}
                {picked.snooze ? `・延到 ${md(picked.snooze.until_on)}：${picked.snooze.reason}（${picked.snooze.staff_name}）` : ""}
                {!picked.level && !picked.snooze ? "・還沒到預警" : ""}
              </div>
            </div>
            {picked.item && !picked.snooze ? (
              <ItemActions x={picked.item} p={p} work={work} source={source} run={run} onSchedule={onSchedule} onFlows={onFlows} />
            ) : picked.snooze ? (
              <div className="td-acts">
                <button type="button" className="small" onClick={() => void run(() => source.unsnooze(picked.snooze!.id), "已取消延後")}>
                  取消延後
                </button>
              </div>
            ) : (picked.kind === "home" || picked.kind === "review") && !picked.booked_on ? (
              <div className="td-acts">
                <button type="button" className="primary small" onClick={() => onSchedule(pickedRow.case_id)}>
                  排入行程
                </button>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------- 週行事曆＋每日容量條 ----------------
type Drag = { t: "p"; i: number } | { t: "a"; id: number };
interface Editing {
  appt: Appt | null;
  day: string;
  time?: string;
  kind0?: Appt["kind"];
  moveTo?: string;
  caseId?: number | null;
}

function WeekView({ source, sched, meta: meta0, isAdmin, staff = [], readOnly = false, onOpenCase }: Props) {
  const fb = useFeedback();
  const [start, setStart] = useState("");
  const [owner, setOwner] = useState("");
  const [p, setP] = useState<WeekPayload | null>(null);
  const [full, setFull] = useState<Map<number, Appt>>(new Map());
  const [meta, setMeta] = useState<Meta>({ ...EMPTY_META, ...meta0 });
  const [cases, setCases] = useState<CaseOpt[]>([]);
  const [err, setErr] = useState("");
  const [editing, setEditing] = useState<Editing | null>(null);
  const [over, setOver] = useState("");
  const { save, remove } = useApptSave(sched);

  const load = useCallback(async () => {
    try {
      const w = await source.week(start, owner);
      setP(w);
      setErr("");
      if (w.start) {
        // 編輯對話框要完整的行程資料（提醒、備註…）；用行事曆同一個 API
        const r = await sched.list(w.start, addDaysIso(w.end, 1), null);
        setFull(new Map(r.appointments.map((a) => [a.id, a])));
        if (r.meta) setMeta((m) => ({ ...m, ...r.meta }));
      }
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "讀取失敗");
    }
  }, [source, sched, start, owner]);
  useEffect(() => void load(), [load]);
  useEffect(() => {
    sched.cases().then(setCases, () => setCases([]));
  }, [sched]);

  const days = useMemo(() => (p ? shownDays(p.days) : []), [p]);
  if (err) return <div className="msg err">{err}</div>;
  if (!p) return <div className="muted">載入中…</div>;

  const openPending = (x: Pending, day: string) => {
    const d = p.days.find((y) => y.date === day);
    setEditing({ appt: null, day, time: freeSlot(d?.appointments ?? []), kind0: x.kind, caseId: x.case_id });
  };
  const openAppt = (a: WeekAppt, moveTo?: string) => {
    const f = full.get(a.id);
    if (!f) return fb.toast("找不到這筆行程，請重新整理");
    if (moveTo && moveTo === a.starts_at.slice(0, 10)) return;
    setEditing({ appt: f, day: a.starts_at.slice(0, 10), moveTo });
  };
  const onDrop = (day: string) => (e: DragEvent) => {
    e.preventDefault();
    setOver("");
    let d: Drag;
    try {
      d = JSON.parse(e.dataTransfer.getData("text/plain")) as Drag;
    } catch {
      return;
    }
    if (d.t === "p" && p.pending[d.i]) openPending(p.pending[d.i]!, day);
    else if (d.t === "a") {
      const a = p.days.flatMap((x) => x.appointments).find((x) => x.id === d.id);
      if (a) openAppt(a, day);
    }
  };
  const drag = (d: Drag) => (e: DragEvent) => {
    e.dataTransfer.setData("text/plain", JSON.stringify(d));
    e.dataTransfer.effectAllowed = "move";
  };
  const cap = p.capacity;

  return (
    <div className="wk-view">
      <div className="pl-bar">
        <div className="sc-nav">
          <button type="button" onClick={() => setStart(addDaysIso(p.start, -7))} aria-label="上一週">
            ‹
          </button>
          <b>
            {md(p.start)}～{md(p.end)}
          </b>
          <button type="button" onClick={() => setStart(addDaysIso(p.start, 7))} aria-label="下一週">
            ›
          </button>
          {start && (
            <button type="button" onClick={() => setStart("")}>
              本週
            </button>
          )}
        </div>
        {isAdmin && <OwnerPick staff={staff} owner={owner} setOwner={setOwner} all={false} />}
        <span className="small muted">
          每天可用 {hours(cap.day_minutes)} 小時；電訪每通算 {cap.call_minutes} 分鐘（不含車程）
        </span>
      </div>
      <div className="wk-body">
        <div className="wk-days" style={{ ["--days" as string]: days.length }}>
          {days.map((d) => (
            <section
              key={d.date}
              className={`wk-day card ${d.date === p.today ? "today" : ""} ${!d.workday ? "off" : ""} ${over === d.date ? "over" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setOver(d.date);
              }}
              onDragLeave={() => setOver((o) => (o === d.date ? "" : o))}
              onDrop={onDrop(d.date)}
              aria-label={`${md(d.date)}（${WD[wdOf(d.date)]}）`}
            >
              <div className="wk-dh">
                <b>{WD[wdOf(d.date)]}</b> <span className="small muted">{md(d.date)}</span>
                {d.holiday && <span className="small muted">　國定假日</span>}
              </div>
              {d.pct !== null && (
                <>
                  <div className="wk-cap" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={d.pct} aria-label="已排時間比例">
                    <span className={capLevel(d.pct)} style={{ width: `${Math.min(d.pct, 100)}%` }} />
                  </div>
                  <div className={`small wk-pct ${capLevel(d.pct)}`}>
                    已排 {hours(d.minutes)}／{hours(cap.day_minutes)} 小時（{d.pct}%）
                  </div>
                </>
              )}
              {d.appointments.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className={`wk-ev ${a.kind} ${a.status}`}
                  draggable={!readOnly}
                  onDragStart={drag({ t: "a", id: a.id })}
                  onClick={() => openAppt(a)}
                  title="點一下修改；拖到別天改期"
                >
                  <span className="small">{a.starts_at.slice(11, 16)}</span> {meta.kinds[a.kind] ?? a.kind} {a.case_name || a.person}
                  <small> {a.duration} 分</small>
                </button>
              ))}
              {d.calls > 0 && <div className="wk-ev calls">電訪 ×{d.calls}</div>}
              <button type="button" className="link small wk-add" onClick={() => setEditing({ appt: null, day: d.date, time: freeSlot(d.appointments) })}>
                ＋ 新增
              </button>
            </section>
          ))}
        </div>
        <aside className="wk-side card">
          <h3>待排入（{p.pending.length}）</h3>
          <p className="small muted">拖到某一天，或按「排入」（預設這週最空的那天）；開新增行程，按儲存才會建立。</p>
          {!p.pending.length && <div className="small muted">沒有要約時間的家訪或複評 👍</div>}
          {p.pending.map((x, i) => (
            <div key={`${x.kind}-${x.case_id}`} className={`wk-p ${x.level ?? "future"}`} draggable={!readOnly} onDragStart={drag({ t: "p", i })}>
              <div>
                {onOpenCase ? (
                  <button type="button" className="link td-case" onClick={() => onOpenCase(x.case_id)}>
                    {x.case_name}
                  </button>
                ) : (
                  <b>{x.case_name}</b>
                )}
                <div className="small muted">
                  {x.label}・{md(x.deadline)} 前
                </div>
              </div>
              <button type="button" className="small" onClick={() => openPending(x, quietestDay(p.days, p.today))}>
                排入
              </button>
            </div>
          ))}
        </aside>
      </div>
      {editing && (
        <Editor
          key={editing.appt?.id ?? `new-${editing.day}-${editing.caseId ?? ""}`}
          appt={editing.appt}
          day={editing.day}
          time={editing.time}
          kind0={editing.kind0}
          moveTo={editing.moveTo}
          meta={meta}
          cases={cases}
          caseOnly={editing.caseId ?? null}
          readOnly={readOnly}
          onClose={() => setEditing(null)}
          onSave={async (id, data) => {
            if (await save(id, data)) {
              setEditing(null);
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
    </div>
  );
}
