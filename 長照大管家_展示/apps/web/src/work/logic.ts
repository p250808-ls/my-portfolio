/** 工作管理的顯示規則（後台與手機共用）。文字、顏色、篩選同舊系統 static/crm.js、schedule_staff.js。 */

export type Level = "warn" | "urgent" | "overdue" | null;
export interface Call {
  id: number;
  case_id: number;
  staff_id: number | null;
  called_at: string;
  result: string;
  note: string;
  keyed_on: string | null;
  keyin_late_reason: string | null;
}
export interface Visit {
  id: number;
  kind: string;
  kind_label: string;
  starts_at: string;
}
export interface Keyin {
  call_id: number;
  called_at: string;
  deadline: string;
  left: number;
  level: Level;
}
export interface Review {
  status: "later" | "waiting" | "long" | "booked";
  due: string;
  basis: string;
  booked?: Visit;
}
export interface FlowBrief {
  id: number;
  kind_label: string;
  level: Level;
  deadline: string | null;
  left: number | null;
}
export interface CaseWork {
  month: string;
  phone: { done: boolean; status: "done" | "exempt" | "visit_booked" | "todo"; level: Level; done_at: string | null; attempts: number; calls: Call[] };
  home: {
    status: "done" | "booked" | "due" | "overdue" | "later" | "nodata" | "review_wait";
    due: string | null;
    basis: string | null;
    basis_src: string;
    done: Visit | null;
    booked: Visit | null;
    level: Level;
    note: string;
  };
  plan: { appt_id: number; visit_on: string; deadline: string; overdue: boolean; left: number; level: Level; kind_label: string } | null;
  plan_base: string | null;
  keyin: Keyin[];
  review: Review | null;
  alert: "urgent" | "overdue" | null;
  flows?: FlowBrief[];
}
export interface Params {
  plan_days: number;
  keyin_days: number;
  month_red_day: number;
  [k: string]: number;
}
export interface WorkCase {
  id: number;
  display_name: string;
  alias: string;
  owner_id: number;
  owner_name: string | null;
  work: CaseWork;
  next_home?: string | null;
}
export interface Summary {
  cases: number;
  phone_done: number;
  phone_exempt: number;
  phone_todo: number;
  phone_urgent: number;
  home_due: number;
  home_todo: number;
  home_booked: number;
  home_done: number;
  home_overdue: number;
  nodata: number;
  plan_pending: number;
  keyin_pending: number;
  keyin_urgent: number;
  alert_urgent: number;
  alert_overdue: number;
  review_wait: number;
  review_long: number;
  flows_open: number;
  flows_urgent: number;
  flows_nocase: number;
}
export interface Overview {
  month: string;
  summary: Summary;
  cases: WorkCase[];
  preview: { month: string; home_due: number; home_booked: number; phone: number; ids: number[] } | null;
  unassigned: { id: number; display_name: string; alias: string }[];
  call_results: Record<string, string>;
  home_labels: Record<string, string>;
  params: Params;
}
export interface FlowLog {
  id: number;
  at: string;
  who: string;
  planned_on: string | null;
  text: string;
}
export interface Flow {
  id: number;
  kind: "new_case" | "discharge" | "refer_b" | "plan_change" | "event";
  kind_label: string;
  case_id: number | null;
  case_name?: string | null;
  case_alias?: string | null;
  person: string;
  owner_name?: string | null;
  start_on: string | null;
  data: { planned_on?: string | null; actual_on?: string | null; hospital?: string; items?: { name: string; done_on: string | null }[]; type?: string };
  note: string;
  done_on: string | null;
  late_reason: string | null;
  logs: FlowLog[];
  status: { deadline: string | null; left: number | null; level: Level; hint: string; auto_done: string | null; done: string | null };
}
export interface FlowsPayload {
  flows: Flow[];
  kinds: Record<string, string>;
  event_types: Record<string, string>;
  cases: { id: number; display_name: string; alias: string }[];
}
export interface Deadline {
  case_id: number | null;
  case_name: string;
  owner_name: string;
  kind: string;
  label: string;
  deadline: string;
  left: number | null;
  level: Level;
  text: string;
}

/** 「2026-11-05」→「11/5」 */
export const mmdd = (iso: string | null | undefined) => (iso ? `${+iso.slice(5, 7)}/${+iso.slice(8, 10)}` : "");
const ym = (s: string) => s.replace("-", "/");

/** 預警等級的顏色：urgent／overdue＝紅、warn＝黃，其他用 base。 */
export const lvCls = (lv: Level | undefined, base = "") => (lv === "urgent" || lv === "overdue" ? "bad" : lv === "warn" ? "todo" : base);
export const leftText = (x: { level: Level; deadline: string; left: number | null }) =>
  x.level === "overdue" ? `已逾期（期限 ${mmdd(x.deadline)}）` : `剩 ${x.left} 個工作日（期限 ${mmdd(x.deadline)}）`;

export const HOME_CLS: Record<string, string> = { done: "ok", booked: "info", due: "todo", overdue: "bad", later: "gray", nodata: "gray", review_wait: "info" };

export function homeText(w: CaseWork): string {
  const h = w.home;
  if (h.status === "done") return `本月已家訪 ${mmdd(h.done?.starts_at)}`;
  if (h.status === "booked") return `已約訪 ${mmdd(h.booked?.starts_at)} ${h.booked?.starts_at.slice(11, 16) ?? ""}`;
  if (h.status === "due") return "本月應家訪・待安排";
  if (h.status === "overdue") return `家訪逾期（${ym(h.due ?? "")} 應訪）・待安排`;
  if (h.status === "later") return `下次家訪 ${ym(h.due ?? "")}` + (h.booked ? `・已約 ${mmdd(h.booked.starts_at)}` : "");
  if (h.status === "review_wait") return "複評期間・等待照專通知（照常電訪）";
  return "無前期資料";
}
export const homeFull = (w: CaseWork) => (w.home.level === "urgent" ? "⚠ " : "") + homeText(w) + (w.home.note ? `（${w.home.note}）` : "");
export const homeCls = (w: CaseWork) => lvCls(w.home.level, HOME_CLS[w.home.status]);

export function phoneText(w: CaseWork): string {
  const p = w.phone;
  if (p.status === "exempt") return "本月已家訪，免電訪";
  if (p.status === "visit_booked") return "本月有約家訪，完成後免電訪";
  if (p.status === "done") return "電訪完成";
  return (p.level === "urgent" ? "⚠ " : "") + (p.attempts ? `電訪 ${p.attempts} 次未完成` : "未電訪") + (p.level === "overdue" ? "（當月未完成）" : "");
}
export const phoneCls = (w: CaseWork) => (w.phone.status === "visit_booked" ? "info" : w.phone.done ? "ok" : lvCls(w.phone.level, "todo"));

export function reviewText(r: Review): string {
  if (r.status === "booked") return `複評已約 ${mmdd(r.booked?.starts_at)}`;
  if (r.status === "long") return `等待複評較久（${ym(r.due)} 滿一年），可詢問照管中心`;
  if (r.status === "waiting") return `即將複評（${ym(r.due)} 滿一年），等待照專通知`;
  return `下次複評 ${ym(r.due)}`;
}
/** 個案列上要不要另外顯示複評（複評期間的家訪狀態已經寫了「等待照專通知」就不重複）。 */
export const showReview = (w: CaseWork) => !!w.review && ["waiting", "long", "booked"].includes(w.review.status) && w.home.status !== "review_wait";

export const flowBriefText = (f: FlowBrief) =>
  `⏱ ${f.kind_label}${f.deadline ? `・${f.level === "overdue" ? "已逾期" : `剩 ${f.left ?? "?"} 天`}` : ""}`;

/** 流程的狀態文字。 */
export function flowState(f: Flow): { cls: string; text: string } {
  const s = f.status;
  if (s.done) return { cls: "ok", text: `✔ 已完成 ${mmdd(s.done)}${s.auto_done && !f.done_on ? "（自動）" : ""}` };
  const t = s.deadline
    ? s.level === "overdue"
      ? `已逾期（期限 ${mmdd(s.deadline)}）`
      : `剩 ${s.left} ${f.kind === "discharge" ? "天" : "個工作日"}（期限 ${mmdd(s.deadline)}）`
    : s.level === "urgent"
      ? "請盡快處理"
      : "進行中";
  return { cls: lvCls(s.level, "todo"), text: (s.level === "urgent" ? "⚠ " : "") + t };
}
export const flowName = (f: Flow) => (f.case_id ? f.case_alias || f.case_name || `個案 #${f.case_id}` : `${f.person}（尚未連結個案）`);
export const FLOW_DATE_LABEL: Record<string, string> = {
  new_case: "收到派案日",
  discharge: "預定出院日",
  refer_b: "照專核定日",
  plan_change: "照專簽核異動日",
  event: "發生日期",
};
export const flowStartLabel = (k: Flow["kind"]) =>
  k === "new_case" ? "派案" : k === "refer_b" ? "核定" : k === "plan_change" ? "簽核" : "發生";

/** 工作列的篩選（點數字只看符合的個案）。 */
export const WORK_FILTERS: Record<string, (w: CaseWork, next: boolean) => boolean> = {
  phone_done: (w) => w.phone.done,
  phone_todo: (w) => !w.phone.done,
  home_due: (w) => ["due", "overdue", "booked", "done"].includes(w.home.status),
  home_todo: (w) => ["due", "overdue"].includes(w.home.status),
  home_booked: (w) => w.home.status === "booked",
  home_done: (w) => w.home.status === "done",
  nodata: (w) => w.home.status === "nodata",
  plan_pending: (w) => !!w.plan,
  next_home: (_w, next) => next,
  alerts: (w) => w.alert === "urgent",
  overdue: (w) => w.alert === "overdue",
  keyin: (w) => w.keyin.length > 0,
  review: (w) => !!w.review && ["waiting", "long"].includes(w.review.status),
};

/** 行事曆上的期限文字。 */
export const deadlineText = (x: Deadline) => `⏰ ${x.case_name}・${x.label}`;

/** 本機時間「YYYY-MM-DDTHH:MM」（datetime-local 的值）。 */
export function nowInput(d = new Date()): string {
  const t = new Date(d.getTime() - d.getTimezoneOffset() * 60_000);
  return t.toISOString().slice(0, 16);
}
export const todayInput = (d = new Date()) => nowInput(d).slice(0, 10);

/** 逾期紀錄匯出 CSV（Excel 可開：加 BOM、每格加引號）。 */
export function overdueCsv(rows: (string | number | null)[][]): string {
  return "﻿" + rows.map((r) => r.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
}
