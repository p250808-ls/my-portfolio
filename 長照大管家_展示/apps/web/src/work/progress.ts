/** 個案流程進度圖（docs/18）：型別與純函式（畫面在 ProgressGraph.tsx）。 */

export type StepState = "done" | "current" | "booked" | "wait" | "nodate" | "todo";
export type StepEdit =
  | { via: "flow"; flow_id: number; action: "edit" | "item" | "actual" | "done" | "log"; field: string; index?: number }
  | { via: "plan"; appt_id: number; field: "plan_sent_on" | "plan_effective"; sent_on: string | null; effective: string | null; late_reason: string | null }
  | { via: "manual"; track: string; step: string };
export interface Step {
  key: string;
  label: string;
  state: StepState;
  date: string | null;
  manual?: boolean;
  sub: string;
  deadline: string | null;
  left: number | null;
  level: "warn" | "urgent" | "overdue" | null;
  link: "schedule" | "plans" | "flows" | null;
  edit: StepEdit | null;
  appt_id?: number;
  children?: Step[];
}
export interface Track {
  key: string;
  kind: "new_case" | "home" | "review" | "discharge" | "refer_b" | "plan_change";
  label: string;
  flow_id: number | null;
  done: boolean;
  steps: Step[];
}
export interface ProgressPayload {
  tracks: Track[];
  today: string;
}

/** 11/20 */
export const md = (d: string | null) => (d ? `${+d.slice(5, 7)}/${+d.slice(8, 10)}` : "");

/** 格子下面那一行：日期優先；進行中的標期限與剩幾天。只放需要的，沒有就空白。 */
export function stepLine(s: Step): string {
  if (s.state === "current" && s.deadline) {
    const when = s.level === "overdue" ? "已逾期" : s.left === 1 ? "今天到期" : s.left != null ? `剩 ${s.left} 天` : "";
    return [`期限 ${md(s.deadline)}`, when].filter(Boolean).join("・");
  }
  if (s.state === "booked") return `約 ${md(s.date)}${s.sub ? ` ${s.sub}` : ""}`;
  if (s.date) return md(s.date);
  return s.sub;
}

/** 格子的樣式：完成、進行中（依預警等級）、已約、等待、未填日期、還沒到。 */
export function stepClass(s: Step): string {
  if (s.state === "current" || s.state === "wait") return `pg-${s.state}${s.level ? ` pg-${s.level}` : ""}`;
  return `pg-${s.state}`;
}

/** 進度：完成幾步／共幾步（未填日期也算走過）。 */
export function progressCount(t: Track): [number, number] {
  return [t.steps.filter((s) => s.state === "done" || s.state === "nodate").length, t.steps.length];
}

/** 目前這一步（第一個沒完成的）。 */
export function currentStep(t: Track): Step | null {
  return t.steps.find((s) => s.state !== "done" && s.state !== "nodate") ?? null;
}

/** 格子連到哪裡（hash 網址）。 */
export function stepHref(s: Step, caseId: number): string | null {
  if (s.link === "schedule") return `#schedule:${caseId}`;
  if (s.link === "plans") return `#plans:${caseId}`;
  if (s.link === "flows") return "#flows";
  return null;
}

/** 改日期要送的請求：[路徑, 內容]。value 空白＝清除（只有手動日期可以清）。 */
export function editRequest(e: StepEdit, caseId: number, value: string, lateReason = ""): [string, Record<string, unknown>] | null {
  if (e.via === "manual") return [`/api/cases/${caseId}/progress`, { track: e.track, step: e.step, date: value || null }];
  if (!value) return null;
  if (e.via === "plan") {
    const reason = lateReason || e.late_reason || "";
    if (e.field === "plan_sent_on") return [`/api/appointments/${e.appt_id}/plan`, { plan_sent_on: value, plan_effective: e.effective, late_reason: reason }];
    return [`/api/appointments/${e.appt_id}/plan`, { plan_sent_on: e.sent_on, plan_effective: value, late_reason: reason }];
  }
  const b: Record<string, unknown> = { action: e.action, [e.field]: value };
  if (e.index !== undefined) b.index = e.index;
  return [`/api/flows/${e.flow_id}`, b];
}

/** 派案服務名稱：用頓號、逗號、空白分開，去掉重複與空白（最多 15 項，同後端）。 */
export function splitItems(text: string): string[] {
  const out: string[] = [];
  for (const x of text.split(/[、,，;；\s]+/)) {
    const v = x.trim().slice(0, 30);
    if (v && !out.includes(v)) out.push(v);
  }
  return out.slice(0, 15);
}

/** 這一格可以直接做的事（第二階段）。 */
export type StepAction = "book" | "visit_done" | "send" | "create_refer" | "refer_today" | "log_call";
export function stepActions(t: Track, s: Step, today: string): StepAction[] {
  const a: StepAction[] = [];
  const open = s.state === "current" || s.state === "todo";
  if (s.key === "book" && open) a.push("book");
  if (s.key === "visit" && s.state === "booked" && s.appt_id && (s.date ?? "") <= today) a.push("visit_done");
  if (s.key === "send" && s.state === "current" && s.edit?.via === "plan") a.push("send");
  if (s.key === "refer" && s.state === "todo" && (t.kind === "new_case" || t.kind === "review" || t.kind === "discharge")) {
    const prev = t.steps[t.steps.indexOf(s) - 1];
    if (prev && (prev.state === "done" || prev.state === "nodate")) a.push("create_refer");
  }
  if (s.key.startsWith("refer-") && s.state === "current" && s.edit) a.push("refer_today");
  if (s.key === "call" && t.kind === "discharge" && t.flow_id) a.push("log_call");
  return a;
}

/** 今日待辦的進度標示（GET /api/today/progress）。 */
export interface ProgressBrief {
  kind: Track["kind"];
  label: string;
  n: number;
  total: number;
  step: string;
  level: Step["level"];
}
/** 「新案 4／7・送出計畫」；目前這一步跟流程同名時不重複 */
export const briefText = (b: ProgressBrief) => `${b.label} ${b.n}／${b.total}${b.step && b.step !== b.label ? `・${b.step}` : ""}`;
