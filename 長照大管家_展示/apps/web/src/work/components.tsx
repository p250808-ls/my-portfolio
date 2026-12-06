/** 工作管理的共用元件（後台與手機版）：工作統計、個案徽章、本月工作明細（電訪、AA02 登打、家訪、照顧計畫）、流程卡片與新增流程。
 * 文字與規則同舊系統 static/crm.js、schedule_staff.js。 */
import { useState, type ReactNode } from "react";
import { useFeedback } from "../ui/feedback";
import {
  FLOW_DATE_LABEL,
  flowBriefText,
  flowName,
  flowStartLabel,
  flowState,
  homeCls,
  homeFull,
  leftText,
  lvCls,
  mmdd,
  nowInput,
  phoneCls,
  phoneText,
  reviewText,
  showReview,
  todayInput,
  type CaseWork,
  type Flow,
  type FlowsPayload,
  type Overview,
  type Params,
} from "./logic";
import type { WorkSource } from "./sources";

const errText = (e: unknown) => (e instanceof Error ? e.message : "儲存失敗");

/** 執行動作：成功提示＋重新讀取；失敗顯示錯誤。 */
export function useRun(onChanged: () => Promise<unknown> | void) {
  const { toast } = useFeedback();
  return async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      toast(ok);
      await onChanged();
      return true;
    } catch (e) {
      toast(errText(e));
      return false;
    }
  };
}

// ---------------------------------------------------------------- 個案列的徽章
export function WorkBadges({ w, next }: { w: CaseWork; next?: string | null }) {
  const k = w.keyin;
  return (
    <span className="wk-line">
      <span className={`wk ${phoneCls(w)}`}>📞 {phoneText(w)}</span>
      <span className={`wk ${homeCls(w)}`}>🏠 {homeFull(w)}</span>
      {w.plan && <span className={`wk ${lvCls(w.plan.level, "todo")}`}>📝 計畫待送出・{leftText(w.plan)}</span>}
      {k.length > 0 && (
        <span className={`wk ${k.some((x) => x.level !== "warn") ? "bad" : "todo"}`}>
          ⌨ AA02 待登打 {k.length} 筆{k.some((x) => x.level === "overdue") ? "・有逾期" : ""}
        </span>
      )}
      {showReview(w) && <span className="wk info">🩺 {reviewText(w.review!)}</span>}
      {(w.flows ?? []).map((f) => (
        <span key={f.id} className={`wk ${lvCls(f.level, "todo")}`}>
          {flowBriefText(f)}
        </span>
      ))}
      {next && <span className="wk next">📅 下月{next === "booked" ? "已約家訪" : "應家訪"}</span>}
    </span>
  );
}

// ---------------------------------------------------------------- 工作統計（點數字篩選）
interface SummaryProps {
  ov: Overview;
  filter: string | null;
  onFilter: (f: string | null) => void;
  extra?: ReactNode; // 標題旁（管理員選人員）
  onFlows?: () => void;
  onUnassigned?: () => void;
}
export function WorkSummary({ ov, filter, onFilter, extra, onFlows, onUnassigned }: SummaryProps) {
  const s = ov.summary;
  const chip = (key: string, label: string, n: number, cls = "") => (
    <button
      type="button"
      key={key}
      className={`wb-chip ${cls} ${filter === key ? "on" : ""}`}
      aria-pressed={filter === key}
      onClick={() => onFilter(key === "all" || filter === key ? null : key)}
    >
      {label}
      <span className="n">{n}</span>
    </button>
  );
  return (
    <div className="wb" aria-label="本月工作統計">
      <span className="wb-title">📋 {+ov.month.slice(5)} 月工作</span>
      {extra}
      {chip("all", "負責個案", s.cases)}
      {(s.alert_urgent > 0 || s.alert_overdue > 0 || s.keyin_pending > 0) && (
        <span className="wb-grp alert">
          <b>預警</b>
          {chip("alerts", "⚠ 紅色預警", s.alert_urgent, s.alert_urgent ? "bad" : "")}
          {chip("overdue", "已逾期", s.alert_overdue, s.alert_overdue ? "bad" : "")}
          {chip("keyin", "AA02 待登打", s.keyin_pending, s.keyin_urgent ? "bad" : "todo")}
        </span>
      )}
      <span className="wb-grp">
        <b>電訪</b>
        {chip("phone_done", s.phone_exempt ? `已完成（含家訪免電訪 ${s.phone_exempt}）` : "已完成", s.phone_done, "ok")}
        {chip("phone_todo", "待完成", s.phone_todo, s.phone_urgent ? "bad" : "todo")}
      </span>
      <span className="wb-grp">
        <b>家訪</b>
        {chip("home_due", "應家訪", s.home_due)}
        {chip("home_todo", "待安排", s.home_todo, s.home_overdue ? "bad" : "todo")}
        {chip("home_booked", "已約訪未完成", s.home_booked, "info")}
        {chip("home_done", "已完成（含複評）", s.home_done, "ok")}
      </span>
      <span className="wb-grp">
        {chip("plan_pending", "照顧計畫待送出", s.plan_pending, s.plan_pending ? "bad" : "")}
        {chip("nodata", "無前期資料", s.nodata)}
        {chip("review", "等待複評", s.review_wait, s.review_long ? "todo" : "info")}
      </span>
      {onFlows && (
        <button type="button" className={`wb-chip ${s.flows_urgent ? "bad" : ""}`} title="新案、出院準備、派案 B單位、計畫異動、事件" onClick={onFlows}>
          ⏱ 流程待辦<span className="n">{s.flows_open}</span>
          {s.flows_nocase > 0 && <span className="small">（未連結個案 {s.flows_nocase}）</span>}
        </button>
      )}
      {ov.preview && (
        <span className="wb-grp preview" title="本月最後 7 天開始預告下個月要做的事，和本月的數字分開">
          <b>📅 {+ov.preview.month.slice(5)} 月預告</b>
          {chip("next_home", "應家訪", ov.preview.home_due, "info")}
          <span className="small muted">
            （已約 {ov.preview.home_booked}）・電訪 {ov.preview.phone} 位
          </span>
        </span>
      )}
      {filter && (
        <button type="button" className="small" onClick={() => onFilter(null)}>
          ✕ 取消篩選
        </button>
      )}
      {onUnassigned && ov.unassigned.length > 0 && (
        <button
          type="button"
          className="wb-warn"
          title={ov.unassigned.slice(0, 15).map((c) => c.alias || c.display_name).join("、")}
          onClick={onUnassigned}
        >
          ⚠ 未指派負責人員 {ov.unassigned.length} 位
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 本月工作明細
interface DetailProps {
  caseId: number;
  w: CaseWork;
  results: Record<string, string>;
  params: Params;
  source: WorkSource;
  myId?: number;
  isAdmin?: boolean;
  onChanged: () => Promise<unknown> | void;
  /** 安排家訪／記錄複評（後台：到行事曆；手機：切到行事曆分頁） */
  onSchedule?: (kind: "home" | "review") => void;
}
export function CaseWorkDetail({ caseId, w, results, params, source, myId, isAdmin, onChanged, onSchedule }: DetailProps) {
  const { confirm } = useFeedback();
  const run = useRun(onChanged);
  const [at, setAt] = useState(nowInput());
  const [res, setRes] = useState("done");
  const [note, setNote] = useState("");
  const [base, setBase] = useState(w.plan_base ?? "");
  const h = w.home;
  const calls = w.phone.calls.slice().reverse();
  return (
    <div className="cw">
      <div className="cw-row">
        <span className="cw-label">📞 電訪</span>
        <span className={`wk ${phoneCls(w)}`}>{w.phone.status === "done" ? `本月已完成 ${mmdd(w.phone.done_at)}` : phoneText(w)}</span>
        <span className="small muted">本月打了 {w.phone.attempts} 次・AA02 只認電話（LINE 訊息、簡訊不算）</span>
      </div>
      {calls.length > 0 && (
        <ul className="cw-calls">
          {calls.map((x) => (
            <li key={x.id}>
              <span className="t">
                {mmdd(x.called_at)} {x.called_at.slice(11)}
              </span>
              <span className={`wk ${x.result === "done" ? "ok" : "todo"}`}>{results[x.result] ?? x.result}</span>
              {x.result === "done" &&
                (x.keyed_on ? (
                  <span className="wk gray" title={x.keyin_late_reason ? `逾期說明：${x.keyin_late_reason}` : ""}>
                    ⌨ 已登打 {mmdd(x.keyed_on)}
                    {x.keyin_late_reason ? "（逾期）" : ""}
                  </span>
                ) : (
                  <span className="wk todo">⌨ 待登打</span>
                ))}
              <span className="small">{x.note}</span>
              {source.deleteCall && (x.staff_id === myId || isAdmin) && (
                <button
                  type="button"
                  className="link danger-text"
                  title="刪除這筆紀錄"
                  onClick={async () => {
                    if (!(await confirm("刪除這筆電訪紀錄？", "確定刪除", true))) return;
                    await run(() => source.deleteCall!(x.id), "已刪除");
                  }}
                >
                  ✕
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="cw-form">
        {!source.mobile && (
          <label className="small">
            時間
            <input type="datetime-local" value={at} max={nowInput()} onChange={(e) => setAt(e.target.value)} />
          </label>
        )}
        {!source.mobile && (
          <label className="small">
            結果
            <select value={res} onChange={(e) => setRes(e.target.value)}>
              {Object.entries(results).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        )}
        <input className="full" maxLength={300} placeholder="備註（選填）：例如 家屬說下午再打" value={note} onChange={(e) => setNote(e.target.value)} />
        {source.mobile ? (
          <div className="cw-results full">
            {Object.entries(results).map(([k, v]) => (
              <button
                type="button"
                key={k}
                className={k === "done" ? "primary" : ""}
                onClick={() =>
                  void run(async () => {
                    await source.addCall(caseId, { called_at: nowInput(), result: k, note });
                    setNote("");
                  }, k === "done" ? "已記錄：本月電訪完成" : "已記錄這通電訪")
                }
              >
                {v}
              </button>
            ))}
          </div>
        ) : (
          <button
            type="button"
            className="primary full"
            onClick={() =>
              void run(async () => {
                await source.addCall(caseId, { called_at: at, result: res, note: note.trim() });
                setNote("");
              }, res === "done" ? "已記錄：本月電訪完成" : "已記錄這通電訪")
            }
          >
            ＋ 記錄這通電訪
          </button>
        )}
      </div>
      {w.keyin.map((k) => (
        <Keyin key={k.call_id} k={k} days={params.keyin_days} onSave={(b) => run(() => source.keyin(k.call_id, b), "已記錄：AA02 已登打照管系統")} />
      ))}

      <div className="cw-row mt">
        <span className="cw-label">🏠 家訪</span>
        <span className={`wk ${homeCls(w)}`}>{homeFull(w)}</span>
      </div>
      {h.level === "urgent" && h.status === "due" && (
        <div className="small cs-err">已過本月 {params.month_red_day} 日還沒約家訪，請盡快安排（月底前沒完成就逾期）。</div>
      )}
      <div className="small muted">
        {h.basis
          ? `起算：${h.basis_src} ${h.basis}，每 6 個月家訪一次（複評也算一次家訪）`
          : "沒有上次家訪或計畫生效日的資料，請填下面的「上次計畫生效日」，或在行事曆記錄一次家訪"}
      </div>
      {onSchedule && (
        <div className="cw-row">
          <button type="button" className="small" onClick={() => onSchedule("home")}>
            📅 安排家訪
          </button>
          <button type="button" className="small" onClick={() => onSchedule("review")}>
            📅 記錄複評時間
          </button>
        </div>
      )}
      {w.review && w.review.status !== "later" && (
        <div className="small muted">🩺 {reviewText(w.review)}。複評由照專約時間後通知；約定前照常每月電訪，收到通知請按「記錄複評時間」。</div>
      )}
      {source.planBase && (
        <details open={h.status === "nodata"}>
          <summary className="small muted">上次計畫生效日（沒有舊資料時手動填寫）</summary>
          <div className="cw-row">
            <input type="date" aria-label="上次計畫生效日" value={base} max={todayInput()} onChange={(e) => setBase(e.target.value)} />
            <button type="button" onClick={() => void run(() => source.planBase!(caseId, base || null), "已儲存")}>
              儲存
            </button>
            {w.plan_base && (
              <button type="button" className="small" onClick={() => void run(() => source.planBase!(caseId, null), "已儲存")}>
                清除
              </button>
            )}
          </div>
        </details>
      )}
      {w.plan && <PlanSend p={w.plan} days={params.plan_days} onSave={(b) => run(() => source.plan(w.plan!.appt_id, b), "已記錄照顧計畫送出")} />}
    </div>
  );
}

function Keyin({ k, days, onSave }: { k: CaseWork["keyin"][number]; days: number; onSave: (b: Record<string, unknown>) => Promise<boolean> }) {
  const [d, setD] = useState(todayInput());
  const [why, setWhy] = useState("");
  const late = k.level === "overdue" || (!!d && d > k.deadline);
  return (
    <div className={`cw-box ${k.level !== "warn" ? "bad" : ""}`}>
      <b>⌨ AA02 待登打照管系統</b>：{mmdd(k.called_at)} 的電訪，隔天起 {days} 個工作日內登打・<b>{leftText(k)}</b>
      <div className="cw-row">
        <label className="small">
          登打日期
          <input type="date" value={d} onChange={(e) => setD(e.target.value)} />
        </label>
        <button type="button" className="primary" onClick={() => void onSave({ keyed_on: d, late_reason: why })}>
          ✔ 已登打
        </button>
      </div>
      {late && (
        <label className="small cw-late">
          逾期說明（必填，評鑑會看）
          <textarea rows={2} maxLength={500} placeholder="例如：個管師請假，回來後補登" value={why} onChange={(e) => setWhy(e.target.value)} />
        </label>
      )}
    </div>
  );
}

function PlanSend({ p, days, onSave }: { p: NonNullable<CaseWork["plan"]>; days: number; onSave: (b: Record<string, unknown>) => Promise<boolean> }) {
  const [sent, setSent] = useState(todayInput());
  const [eff, setEff] = useState("");
  const [why, setWhy] = useState("");
  const late = p.level === "overdue" || (!!sent && sent > p.deadline);
  return (
    <div className={`cw-box ${p.level !== "warn" ? "bad" : ""}`}>
      <b>📝 照顧計畫待送出</b>：{p.kind_label} {mmdd(p.visit_on)} 後 {days} 個工作日內・<b>{leftText(p)}</b>
      <div className="cw-row">
        <label className="small">
          送出日期
          <input type="date" value={sent} onChange={(e) => setSent(e.target.value)} />
        </label>
        <label className="small">
          計畫生效日（選填）
          <input type="date" value={eff} onChange={(e) => setEff(e.target.value)} />
        </label>
        <button type="button" className="primary" onClick={() => void onSave({ plan_sent_on: sent, plan_effective: eff || null, late_reason: why })}>
          ✔ 已送出照顧計畫
        </button>
      </div>
      {late && (
        <label className="small cw-late">
          逾期說明（必填）
          <textarea rows={2} maxLength={500} placeholder="例如：個案家屬要求延後、等待醫師意見" value={why} onChange={(e) => setWhy(e.target.value)} />
        </label>
      )}
      <div className="small muted">填了生效日，下次家訪就從生效日起算 6 個月；沒填就從家訪日起算。</div>
    </div>
  );
}

// ---------------------------------------------------------------- 流程卡片
interface FlowCardProps {
  f: Flow;
  compact?: boolean;
  cases?: FlowsPayload["cases"];
  showOwner?: boolean;
  /** 可收合（流程頁）：平常只顯示第一行，點了才展開細節與操作。expanded 沒給時視為展開。 */
  expanded?: boolean;
  onToggle?: () => void;
  onAction: (body: Record<string, unknown>, ok?: string) => Promise<boolean>;
}
export function FlowCard({ f, compact, cases = [], showOwner, expanded = true, onToggle, onAction }: FlowCardProps) {
  const { confirm } = useFeedback();
  const s = f.status;
  const d = f.data ?? {};
  const open = !s.done;
  const st = flowState(f);
  const [log, setLog] = useState({ at: nowInput(), who: "", planned_on: "", text: "" });
  const [actual, setActual] = useState(d.actual_on ?? "");
  const [doneOn, setDoneOn] = useState(todayInput());
  const [why, setWhy] = useState("");
  const [link, setLink] = useState("");
  const top = (
    <>
      <b>{f.kind_label}</b>
      {!compact && <span className="fl-who">{flowName(f)}</span>}
      <span className={`wk ${st.cls}`}>{st.text}</span>
      {showOwner && f.owner_name && <span className="small muted">負責：{f.owner_name}</span>}
      {f.start_on && (
        <span className="small muted">
          {flowStartLabel(f.kind)} {mmdd(f.start_on)}
        </span>
      )}
    </>
  );
  const cls = `fl-card ${open ? lvCls(s.level) : "done"}`;
  if (onToggle && !expanded)
    return (
      <div className={`${cls} fl-fold`}>
        <button type="button" className="fl-top fl-toggle" aria-expanded={false} onClick={onToggle}>
          <span className="fl-chev" aria-hidden="true">▸</span>
          {top}
        </button>
      </div>
    );
  return (
    <div className={`${cls}${onToggle ? " fl-fold fl-open" : ""}`}>
      {onToggle ? (
        <button type="button" className="fl-top fl-toggle" aria-expanded={true} onClick={onToggle}>
          <span className="fl-chev" aria-hidden="true">▸</span>
          {top}
        </button>
      ) : (
        <div className="fl-top">{top}</div>
      )}
      {f.kind === "discharge" && (
        <>
          <div className="small">
            {d.hospital ? `醫院：${d.hospital}・` : ""}預定出院：<b>{d.planned_on ? mmdd(d.planned_on) : "未知"}</b>・實際出院：
            <b>{d.actual_on ? mmdd(d.actual_on) : "尚未"}</b>
          </div>
          {f.logs.length > 0 && (
            <ul className="fl-logs">
              {f.logs.map((l) => (
                <li key={l.id}>
                  📞 {l.at.slice(5).replace("-", "/")} {l.who}
                  {l.planned_on ? `・預定 ${mmdd(l.planned_on)} 出院` : ""}
                  {l.text ? `・${l.text}` : ""}
                </li>
              ))}
            </ul>
          )}
          {open && !compact && (
            <details className="fl-more">
              <summary>更多操作：記錄電話通知、實際出院日</summary>
              <div className="fl-act">
                <label className="small">
                  通知時間
                  <input type="datetime-local" value={log.at} onChange={(e) => setLog({ ...log, at: e.target.value })} />
                </label>
                <label className="small">
                  誰通知
                  <input maxLength={40} placeholder="出備護理師" value={log.who} onChange={(e) => setLog({ ...log, who: e.target.value })} />
                </label>
                <label className="small">
                  預定出院日
                  <input type="date" value={log.planned_on} onChange={(e) => setLog({ ...log, planned_on: e.target.value })} />
                </label>
                <label className="small grow">
                  內容
                  <input maxLength={300} placeholder="例如：病情變化，延後出院" value={log.text} onChange={(e) => setLog({ ...log, text: e.target.value })} />
                </label>
                <button
                  type="button"
                  onClick={async () => {
                    if (await onAction({ action: "log", ...log }, "已記錄電話通知")) setLog({ at: nowInput(), who: "", planned_on: "", text: "" });
                  }}
                >
                  📞 記錄電話通知
                </button>
              </div>
              <div className="fl-act">
                <label className="small">
                  實際出院日
                  <input type="date" value={actual} onChange={(e) => setActual(e.target.value)} />
                </label>
                <button type="button" onClick={() => void onAction({ action: "actual", actual_on: actual }, "已儲存實際出院日")}>
                  儲存實際出院日
                </button>
              </div>
            </details>
          )}
        </>
      )}
      {(f.kind === "refer_b" || f.kind === "plan_change") && (
        <ul className="fl-items">
          {(d.items ?? []).map((it, i) => (
            <li key={i}>
              {it.done_on ? (
                <>
                  ✔ {it.name} <span className="small muted">{mmdd(it.done_on)}</span>
                  {open && !compact && (
                    <button type="button" className="small" title="取消勾選" onClick={() => void onAction({ action: "item", index: i, done_on: null })}>
                      ↺
                    </button>
                  )}
                </>
              ) : (
                <>
                  ☐ {it.name}{" "}
                  {open && !compact && (
                    <button type="button" className="small primary" onClick={() => void onAction({ action: "item", index: i, done_on: todayInput() })}>
                      ✔ {f.kind === "refer_b" ? "已派案" : "已通知"}（今天）
                    </button>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {s.hint && open && <div className={`small ${s.level === "urgent" || s.level === "overdue" ? "cs-err" : "muted"}`}>{s.hint}</div>}
      {f.note && <div className="small muted fl-note">備註：{f.note}</div>}
      {f.late_reason && <div className="small muted">逾期說明：{f.late_reason}</div>}
      {!compact && open && (
        <div className="fl-act">
          {!f.case_id && (
            <>
              <label className="small">
                連結個案
                <select value={link} onChange={(e) => setLink(e.target.value)}>
                  <option value="">（選擇）</option>
                  {cases.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.alias || c.display_name}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" disabled={!link} onClick={() => void onAction({ action: "edit", case_id: Number(link) }, "已連結個案")}>
                連結
              </button>
            </>
          )}
          <label className="small">
            完成日期
            <input type="date" value={doneOn} onChange={(e) => setDoneOn(e.target.value)} />
          </label>
          {s.level === "overdue" && (
            <label className="small grow">
              逾期說明
              <input maxLength={500} placeholder="例如：個案住院延後" value={why} onChange={(e) => setWhy(e.target.value)} />
            </label>
          )}
          <button type="button" className="primary" onClick={() => void onAction({ action: "done", done_on: doneOn, late_reason: why }, "已完成")}>
            ✔ 完成
          </button>
          <button
            type="button"
            className="danger-text small"
            onClick={async () => {
              if (await confirm("刪除這筆流程？（只是不再追蹤，紀錄會保留在稽核紀錄）", "確定刪除", true)) await onAction({ action: "cancel" }, "已刪除");
            }}
          >
            刪除
          </button>
        </div>
      )}
      {!compact && !open && f.done_on && (
        <div className="fl-act">
          <button type="button" className="small" onClick={() => void onAction({ action: "undo" }, "已取消完成")}>
            ↺ 取消完成
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 新增流程
export function FlowForm({ p, presetCase, onCreate }: { p: FlowsPayload; presetCase?: number | null; onCreate: (b: Record<string, unknown>) => Promise<boolean> }) {
  const [kind, setKind] = useState("new_case");
  const [caseId, setCaseId] = useState(presetCase ? String(presetCase) : "");
  const [v, setV] = useState({ person: "", start_on: "", planned_on: "", actual_on: "", hospital: "", items: "", type: "condition", note: "" });
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV({ ...v, [k]: e.target.value });
  const submit = async () => {
    const b: Record<string, unknown> = { kind, case_id: caseId || null, note: v.note.trim() };
    if (kind === "new_case") Object.assign(b, { person: v.person.trim(), start_on: v.start_on });
    if (kind === "discharge") Object.assign(b, { hospital: v.hospital.trim(), planned_on: v.planned_on, actual_on: v.actual_on });
    if (kind === "refer_b" || kind === "plan_change") Object.assign(b, { start_on: v.start_on, items: v.items.split(/\r?\n/).map((x) => x.trim()).filter(Boolean) });
    if (kind === "event") Object.assign(b, { type: v.type, start_on: v.start_on });
    if (await onCreate(b)) setV({ person: "", start_on: "", planned_on: "", actual_on: "", hospital: "", items: "", type: v.type, note: "" });
  };
  return (
    <div className="fl-form">
      <label className="small">
        類型
        <select value={kind} onChange={(e) => setKind(e.target.value)}>
          {Object.entries(p.kinds).map(([k, n]) => (
            <option key={k} value={k}>
              {n}
            </option>
          ))}
        </select>
      </label>
      <label className="small">
        個案
        <select value={caseId} onChange={(e) => setCaseId(e.target.value)}>
          <option value="">（選擇個案）</option>
          {p.cases.map((c) => (
            <option key={c.id} value={c.id}>
              {c.alias || c.display_name}
            </option>
          ))}
        </select>
      </label>
      {kind === "new_case" && (
        <label className="small">
          姓名（還沒加 LINE 的新案）
          <input maxLength={30} value={v.person} onChange={set("person")} />
        </label>
      )}
      {kind === "discharge" ? (
        <>
          <label className="small">
            醫院
            <input maxLength={40} value={v.hospital} onChange={set("hospital")} />
          </label>
          <label className="small">
            預定出院日
            <input type="date" value={v.planned_on} onChange={set("planned_on")} />
          </label>
          <label className="small">
            實際出院日
            <input type="date" value={v.actual_on} onChange={set("actual_on")} />
          </label>
        </>
      ) : (
        <label className="small">
          {FLOW_DATE_LABEL[kind]}
          <input type="date" value={v.start_on} onChange={set("start_on")} />
        </label>
      )}
      {kind === "event" && (
        <label className="small">
          事件類型
          <select value={v.type} onChange={set("type")}>
            {Object.entries(p.event_types).map(([k, n]) => (
              <option key={k} value={k}>
                {n}
              </option>
            ))}
          </select>
        </label>
      )}
      {(kind === "refer_b" || kind === "plan_change") && (
        <label className="small full">
          {kind === "refer_b" ? "要派案的服務" : "要通知的對象"}（一行一項）
          <textarea rows={3} value={v.items} placeholder={kind === "refer_b" ? "居家服務 B單位\n交通接送" : "居服 B單位\n個案家屬"} onChange={set("items")} />
        </label>
      )}
      <label className="small full">
        備註
        <input maxLength={500} value={v.note} onChange={set("note")} />
      </label>
      <button type="button" className="primary" onClick={() => void submit()}>
        ＋ 新增
      </button>
    </div>
  );
}
