/** 📋 今日待辦（新功能，docs/13）：期限倒數清單。一列一件事、依緊急程度分組、每位個案只顯示最急的一件，
 * 右邊直接放動作（記電訪、AA02 登打、送出照顧計畫、排入行程、打開流程、延後）。後台與手機（LIFF）共用。
 * 「自訂待辦」：自己新增的事項＋期限，在同一頁新增、編輯、完成、刪除（docs/13 第 10 節）。 */
import { useCallback, useEffect, useState } from "react";
import { ApiError } from "../api";
import { useFeedback } from "../ui/feedback";
import { nowInput, todayInput } from "../work/logic";
import type { WorkSource } from "../work/sources";
import { briefText, type ProgressBrief } from "../work/progress";

export type { CaseChoice, Payload, TodayItem, TodaySource } from "./sources";
import type { CaseChoice, Payload, TodayItem, TodaySource } from "./sources";

const LEVEL: Record<string, [string, string]> = { overdue: ["🔴", "逾期"], urgent: ["🟠", "緊急"], warn: ["🟡", "注意"] };
const md = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
export function whenText(x: Pick<TodayItem, "level" | "left" | "deadline">): string {
  const parts = [x.level === "overdue" ? "已逾期" : x.left ? `剩 ${x.left} 個工作日` : "", x.deadline ? `期限 ${md(x.deadline)}` : ""];
  return parts.filter(Boolean).join("・");
}
/** 左邊的「逾 2 天／今天到期／剩 3 天」（日曆天；等級仍照原本的工作日規則）。 */
export function dueBadge(x: Pick<TodayItem, "level" | "deadline">, today: string): string {
  if (!x.deadline) return x.level === "overdue" ? "已逾期" : "";
  const n = Math.round((Date.parse(`${x.deadline}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  return n < 0 ? `逾 ${-n} 天` : n === 0 ? "今天到期" : `剩 ${n} 天`;
}
const addDaysIso = (d: string, n: number) => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};

interface Props {
  source: TodaySource;
  work: WorkSource;
  isAdmin: boolean;
  /** 後台：點個案名稱打開個案頁 */
  onOpenCase?: (caseId: number) => void;
  /** 排入行程（家訪）：後台跳行事曆、手機切到行事曆分頁 */
  onSchedule: (caseId: number) => void;
  /** 打開流程（手機版沒有：流程在同一頁下方） */
  onFlows?: (caseId: number | null) => void;
}

export default function TodayPage({ source, work, isAdmin, onOpenCase, onSchedule, onFlows }: Props) {
  const fb = useFeedback();
  const [scope, setScope] = useState<"mine" | "all">("mine");
  const [p, setP] = useState<Payload | null>(null);
  const [err, setErr] = useState("");
  const [only, setOnly] = useState<"" | "overdue" | "urgent" | "warn" | "snoozed">("");
  const [adding, setAdding] = useState(false);
  const [cases, setCases] = useState<CaseChoice[] | null>(null);
  /** 選個案的清單（第一次開新增／編輯表單時才讀） */
  const needCases = useCallback(() => {
    if (cases === null) void source.cases().then(setCases, () => setCases([]));
  }, [cases, source]);
  const load = useCallback(async () => {
    try {
      setP(await source.load(scope));
      setErr("");
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "讀取失敗");
    }
  }, [source, scope]);
  useEffect(() => void load(), [load]);
  // 個案的流程進度標示（docs/18）：清單讀好後再查，查不到就不顯示
  const [briefs, setBriefs] = useState<Record<number, ProgressBrief[]>>({});
  useEffect(() => {
    if (!p || !source.progress) return;
    const ids = [...new Set(p.items.map((x) => x.case_id).filter((x): x is number => !!x))].slice(0, 100);
    void source.progress(ids).then(setBriefs, () => setBriefs({}));
  }, [p, source]);

  /** 執行動作：成功提示＋重新讀取。 */
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      fb.toast(ok);
      await load();
      return true;
    } catch (e) {
      fb.toast(e instanceof ApiError ? e.message : "儲存失敗");
      return false;
    }
  };

  if (err) return <div className="msg err">{err}</div>;
  if (!p) return <div className="muted">載入中…</div>;
  const c = p.counts;
  const group = (lv: string) => p.items.filter((x) => x.level === lv);
  const chip = (k: typeof only, n: number, label: string, cls: string) => (
    <button type="button" className={`td-chip ${cls} ${only === k ? "on" : ""}`} onClick={() => setOnly(only === k ? "" : k)} aria-pressed={only === k}>
      {label} <b>{n}</b>
    </button>
  );
  const show = (k: typeof only) => !only || only === k;
  const rowProps = { p, work, source, run, onOpenCase, onSchedule, onFlows, showOwner: scope === "all", cases, needCases, briefs };

  return (
    <div className="td">
      <div className="td-head">
        <h2>
          📋 今日待辦　<span className="muted small">{md(p.today)}</span>
        </h2>
        {isAdmin && (
          <div className="td-scope" role="group" aria-label="範圍">
            <button type="button" className={scope === "mine" ? "on" : ""} onClick={() => setScope("mine")}>
              我的
            </button>
            <button type="button" className={scope === "all" ? "on" : ""} onClick={() => setScope("all")}>
              全機構
            </button>
          </div>
        )}
      </div>
      <div className="td-add">
        {adding ? (
          <TodoForm
            cases={cases}
            today={p.today}
            onCancel={() => setAdding(false)}
            onSave={async (b) => {
              if (await run(() => source.saveTodo(null, b), "已新增待辦")) setAdding(false);
            }}
          />
        ) : (
          <button
            type="button"
            onClick={() => {
              needCases();
              setAdding(true);
            }}
          >
            ＋ 新增待辦
          </button>
        )}
      </div>
      <div className="td-chips">
        {chip("overdue", c.overdue, "逾期", "overdue")}
        {chip("urgent", c.urgent, "緊急", "urgent")}
        {chip("warn", c.warn, "注意", "warn")}
        {chip("snoozed", c.snoozed, "延後中", "snoozed")}
        <span className="small muted">本月工作正常 {c.ok_cases} 位</span>
      </div>
      {!p.items.length && !p.snoozed.length && <div className="msg ok">今天沒有待辦，所有期限都還很充裕 👍</div>}
      {(["overdue", "urgent"] as const).map(
        (lv) =>
          show(lv) &&
          group(lv).length > 0 && (
            <section key={lv} className={`td-sec ${lv}`}>
              <h3>
                {LEVEL[lv]![0]} {LEVEL[lv]![1]}
                {lv === "urgent" && <span className="small muted">（剩 2 個工作日內，或每月 20 號後還沒完成電訪／約家訪）</span>}
              </h3>
              {group(lv).map((x) => (
                <Row key={x.key} x={x} {...rowProps} />
              ))}
            </section>
          ),
      )}
      {show("warn") && group("warn").length > 0 && (
        <details className="td-sec warn" open={only === "warn"}>
          <summary>
            <h3>
              {LEVEL.warn![0]} 注意（{group("warn").length}）
            </h3>
          </summary>
          {group("warn").map((x) => (
            <Row key={x.key} x={x} {...rowProps} />
          ))}
        </details>
      )}
      {show("snoozed") && p.snoozed.length > 0 && (
        <details className="td-sec snoozed" open={only === "snoozed"}>
          <summary>
            <h3>⏸ 延後中（{p.snoozed.length}）</h3>
          </summary>
          {p.snoozed.map((x) => (
            <div key={x.key} className="td-row snoozed">
              <div className="td-due">⏸</div>
              <div className="td-main">
                <div>
                  <b>{x.case_name}</b>　{x.label}
                  {scope === "all" && x.owner_name && <span className="small muted">（{x.owner_name}）</span>}
                </div>
                <div className="small muted">
                  延到 {md(x.snooze!.until_on)}：{x.snooze!.reason}（{x.snooze!.staff_name} {x.snooze!.created_at.slice(5, 10).replace("-", "/")} 設定）・原本 {whenText(x)}
                </div>
              </div>
              <div className="td-acts">
                <button type="button" onClick={() => void run(() => source.unsnooze(x.snooze!.id), "已取消延後")}>
                  取消延後
                </button>
              </div>
            </div>
          ))}
        </details>
      )}
    </div>
  );
}

interface RowProps {
  x: TodayItem;
  p: Payload;
  work: WorkSource;
  source: TodaySource;
  run: (fn: () => Promise<unknown>, ok: string) => Promise<boolean>;
  onOpenCase?: (caseId: number) => void;
  onSchedule: (caseId: number) => void;
  onFlows?: (caseId: number | null) => void;
  showOwner: boolean;
  cases: CaseChoice[] | null;
  needCases: () => void;
  /** 個案的流程進度標示（只有第一層的列顯示） */
  briefs?: Record<number, ProgressBrief[]>;
}

function Row({ x, p, work, source, run, onOpenCase, onSchedule, onFlows, showOwner, cases, needCases, briefs }: RowProps) {
  const fb = useFeedback();
  const [open, setOpen] = useState<"" | "edit">("");
  const [more, setMore] = useState(false);
  const others = x.others ?? [];
  return (
    <div className={`td-row ${x.level}`}>
      <div className={`td-due ${x.level}`}>{dueBadge(x, p.today)}</div>
      <div className="td-main">
        <div>
          {x.case_id && onOpenCase ? (
            <button type="button" className="link td-case" onClick={() => onOpenCase(x.case_id!)}>
              {x.case_name}
            </button>
          ) : (
            <b>{x.case_name}</b>
          )}
          　{x.label}
          {showOwner && x.owner_name && <span className="small muted">（{x.owner_name}）</span>}
          {x.case_id &&
            briefs?.[x.case_id]?.map((b) => {
              const cls = `td-pg${b.level === "urgent" || b.level === "overdue" ? " hot" : ""}`;
              // 手機版沒有個案頁，只顯示
              return onOpenCase ? (
                <button type="button" key={b.kind + b.label} className={cls} title="打開個案看流程進度" onClick={() => onOpenCase(x.case_id!)}>
                  {briefText(b)}
                </button>
              ) : (
                <span key={b.kind + b.label} className={cls}>
                  {briefText(b)}
                </span>
              );
            })}
        </div>
        <div className="small muted">
          {whenText(x)}
          {x.text ? `・${x.text}` : ""}
        </div>
        {others.length > 0 && (
          <button type="button" className="link small" onClick={() => setMore(!more)} aria-expanded={more}>
            {more ? "收起" : `還有 ${others.length} 件`}
          </button>
        )}
        {more && (
          <div className="td-others">
            {others.map((o) => (
              <Row
                key={o.key}
                x={{ ...o, others: [] }}
                p={p}
                work={work}
                source={source}
                run={run}
                onSchedule={onSchedule}
                onFlows={onFlows}
                showOwner={false}
                cases={cases}
                needCases={needCases}
              />
            ))}
          </div>
        )}
      </div>
      {x.kind === "todo" ? (
        <div className="td-acts">
          <button type="button" className="primary small" onClick={() => void run(() => source.doneTodo(x.todo_id!), "已完成")}>
            ✔ 完成
          </button>
          <button
            type="button"
            className="small"
            onClick={() => {
              needCases();
              setOpen(open === "edit" ? "" : "edit");
            }}
          >
            編輯
          </button>
          <button
            type="button"
            className="small danger-text"
            onClick={async () => {
              if (await fb.confirm(`刪除這筆待辦？\n${x.label}（期限 ${md(x.deadline!)}）`, "刪除", true))
                await run(() => source.deleteTodo(x.todo_id!), "已刪除");
            }}
          >
            刪除
          </button>
        </div>
      ) : (
        <ItemActions x={x} p={p} work={work} source={source} run={run} onSchedule={onSchedule} onFlows={onFlows} />
      )}
      {open === "edit" && (
        <TodoForm
          cases={cases}
          today={p.today}
          init={{ title: x.label, due_on: x.deadline!, case_id: x.case_id }}
          onCancel={() => setOpen("")}
          onSave={async (b) => {
            if (await run(() => source.saveTodo(x.todo_id!, b), "已儲存")) setOpen("");
          }}
        />
      )}
    </div>
  );
}

/** 動作需要的設定（今日待辦、時間軸都有）。 */
export type ActMeta = Pick<Payload, "today" | "call_results" | "max_days">;

/** 一件事的動作按鈕＋展開的表單（記電訪／登打／送出計畫、排入行程、打開流程、延後）；清單與時間軸共用。 */
export function ItemActions({
  x,
  p,
  work,
  source,
  run,
  onSchedule,
  onFlows,
}: {
  x: TodayItem;
  p: ActMeta;
  work: WorkSource;
  source: TodaySource;
  run: RowProps["run"];
  onSchedule: (caseId: number) => void;
  onFlows?: (caseId: number | null) => void;
}) {
  const [open, setOpen] = useState<"" | "act" | "snooze">("");
  return (
    <>
      <div className="td-acts">
        <MainAction x={x} onToggle={() => setOpen(open === "act" ? "" : "act")} onSchedule={onSchedule} onFlows={onFlows} />
        <button type="button" className="small" onClick={() => setOpen(open === "snooze" ? "" : "snooze")}>
          延後…
        </button>
      </div>
      {open === "act" && <ActForm x={x} p={p} work={work} run={run} onDone={() => setOpen("")} />}
      {open === "snooze" && <SnoozeForm x={x} p={p} source={source} run={run} onDone={() => setOpen("")} />}
    </>
  );
}

function MainAction({ x, onToggle, onSchedule, onFlows }: { x: TodayItem; onToggle: () => void; onSchedule: (id: number) => void; onFlows?: (id: number | null) => void }) {
  if (x.kind === "home")
    return (
      <button type="button" className="primary small" onClick={() => onSchedule(x.case_id!)}>
        排入行程
      </button>
    );
  if (x.kind === "flow")
    return !onFlows ? null : (
      <button type="button" className="primary small" onClick={() => onFlows(x.case_id)}>
        打開流程
      </button>
    );
  const label = x.kind === "phone" ? "記電訪" : x.kind === "keyin" ? "登打" : "送出計畫";
  return (
    <button type="button" className="primary small" onClick={onToggle}>
      {label}
    </button>
  );
}

/** 記電訪／AA02 登打／送出照顧計畫：同個案頁「本月工作」的欄位。 */
function ActForm({ x, p, work, run, onDone }: { x: TodayItem; p: ActMeta; work: WorkSource; run: RowProps["run"]; onDone: () => void }) {
  const [res, setRes] = useState("done");
  const [note, setNote] = useState("");
  const [d, setD] = useState(todayInput());
  const [eff, setEff] = useState("");
  const [why, setWhy] = useState("");
  const late = x.level === "overdue" || (!!x.deadline && d > x.deadline);
  const ok = async (fn: () => Promise<unknown>, msg: string) => {
    if (await run(fn, msg)) onDone();
  };
  if (x.kind === "phone")
    return (
      <div className="td-form">
        <label className="small">
          結果
          <select value={res} onChange={(e) => setRes(e.target.value)}>
            {Object.entries(p.call_results).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <input maxLength={300} placeholder="備註（選填）" value={note} onChange={(e) => setNote(e.target.value)} aria-label="電訪備註" />
        <button
          type="button"
          className="primary"
          onClick={() => void ok(() => work.addCall(x.case_id!, { called_at: nowInput(), result: res, note: note.trim() }), res === "done" ? "已記錄：本月電訪完成" : "已記錄這通電訪")}
        >
          ✔ 記錄（時間＝現在）
        </button>
      </div>
    );
  return (
    <div className="td-form">
      <label className="small">
        {x.kind === "keyin" ? "登打日期" : "送出日期"}
        <input type="date" value={d} max={todayInput()} onChange={(e) => setD(e.target.value)} />
      </label>
      {x.kind === "plan" && (
        <label className="small">
          計畫生效日（選填）
          <input type="date" value={eff} onChange={(e) => setEff(e.target.value)} />
        </label>
      )}
      {late && (
        <label className="small td-late">
          逾期說明（必填）
          <textarea rows={2} maxLength={500} value={why} onChange={(e) => setWhy(e.target.value)} />
        </label>
      )}
      <button
        type="button"
        className="primary"
        onClick={() =>
          void (x.kind === "keyin"
            ? ok(() => work.keyin(x.call_id!, { keyed_on: d, late_reason: why }), "已記錄：AA02 已登打照管系統")
            : ok(() => work.plan(x.appt_id!, { plan_sent_on: d, plan_effective: eff || null, late_reason: why }), "已記錄照顧計畫送出"))
        }
      >
        ✔ {x.kind === "keyin" ? "已登打" : "已送出照顧計畫"}
      </button>
    </div>
  );
}

function SnoozeForm({ x, p, source, run, onDone }: { x: TodayItem; p: ActMeta; source: TodaySource; run: RowProps["run"]; onDone: () => void }) {
  const [until, setUntil] = useState(addDaysIso(p.today, 7));
  const [reason, setReason] = useState("");
  const body = {
    kind: x.kind,
    case_id: x.case_id,
    ref_id: x.kind === "plan" ? x.appt_id : x.kind === "keyin" ? x.call_id : x.kind === "flow" ? x.flow_id : null,
    until_on: until,
    reason,
  };
  return (
    <div className="td-form">
      <label className="small">
        延到
        <input type="date" value={until} min={addDaysIso(p.today, 1)} max={addDaysIso(p.today, p.max_days)} onChange={(e) => setUntil(e.target.value)} />
      </label>
      <input maxLength={100} placeholder="原因（必填），例如：個案住院中" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="延後原因" />
      <button
        type="button"
        className="primary"
        onClick={async () => {
          if (await run(() => source.snooze(body), `已延到 ${md(until)}`)) onDone();
        }}
      >
        延後
      </button>
      <span className="small muted">期限本身不變，儀表板的逾期統計照算；延後中不會推播。最多 {p.max_days} 天。</span>
    </div>
  );
}

/** 新增／編輯自訂待辦：事項、期限、相關個案（選填）。 */
function TodoForm({
  cases,
  today,
  init,
  onSave,
  onCancel,
}: {
  cases: CaseChoice[] | null;
  today: string;
  init?: { title: string; due_on: string; case_id: number | null };
  onSave: (b: Record<string, unknown>) => Promise<void>;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(init?.title ?? "");
  const [due, setDue] = useState(init?.due_on ?? today);
  const [caseId, setCaseId] = useState<number | "">(init?.case_id ?? "");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="td-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        await onSave({ title, due_on: due, case_id: caseId || null });
        setBusy(false);
      }}
    >
      <input
        autoFocus
        maxLength={100}
        placeholder="待辦事項，例如：回電給醫院社工"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        aria-label="待辦事項"
      />
      <label className="small">
        期限
        <input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
      </label>
      <label className="small">
        相關個案（選填）
        <select value={caseId} onChange={(e) => setCaseId(e.target.value ? Number(e.target.value) : "")}>
          <option value="">（不連結個案）</option>
          {(cases ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {c.alias || c.display_name}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" className="primary" disabled={busy}>
        {init ? "儲存" : "新增"}
      </button>
      <button type="button" onClick={onCancel}>
        取消
      </button>
    </form>
  );
}
