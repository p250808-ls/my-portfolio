/** 📋 今日待辦的資料來源與型別（後台／手機只差網址，docs/15 C3 從 TodayPage 搬出）。 */
import { caller, type GetToken } from "../api";
import type { TimelinePayload, WeekPayload } from "./planner";
import type { ProgressBrief } from "../work/progress";

export interface Snooze {
  id: number;
  until_on: string;
  reason: string;
  staff_name: string;
  created_at: string;
}
export interface TodayItem {
  key: string;
  kind: "phone" | "home" | "plan" | "keyin" | "flow" | "todo";
  case_id: number | null;
  case_name: string;
  owner_name: string;
  label: string;
  deadline: string | null;
  left: number | null;
  level: "overdue" | "urgent" | "warn";
  text?: string;
  appt_id?: number;
  call_id?: number;
  flow_id?: number;
  todo_id?: number;
  others?: TodayItem[];
  snooze?: Snooze;
}
export interface Payload {
  today: string;
  scope: "mine" | "all";
  counts: { overdue: number; urgent: number; warn: number; snoozed: number; ok_cases: number };
  items: TodayItem[];
  snoozed: TodayItem[];
  max_days: number;
  call_results: Record<string, string>;
  params: { keyin_days: number; plan_days: number };
}

/** 後台與手機的網址不同，規則相同。 */
export interface CaseChoice {
  id: number;
  display_name: string;
  alias: string;
}
export interface TodaySource {
  load(scope: "mine" | "all"): Promise<Payload>;
  snooze(b: Record<string, unknown>): Promise<unknown>;
  unsnooze(id: number): Promise<unknown>;
  cases(): Promise<CaseChoice[]>;
  saveTodo(id: number | null, b: Record<string, unknown>): Promise<unknown>;
  doneTodo(id: number): Promise<unknown>;
  deleteTodo(id: number): Promise<unknown>;
  /** 個案 × 週時間軸、週行事曆（docs/14） */
  timeline(from: string, owner: string): Promise<TimelinePayload>;
  week(start: string, owner: string): Promise<WeekPayload>;
  /** 個案的流程進度（docs/18） */
  progress?(caseIds: number[]): Promise<Record<number, ProgressBrief[]>>;
}
export function todaySource(getToken: GetToken, mobile: boolean): TodaySource {
  const qs = (o: Record<string, string>) => {
    const q = new URLSearchParams(Object.entries(o).filter(([, v]) => v)).toString();
    return q ? `?${q}` : "";
  };
  const base = mobile ? "/api/liff/schedule/staff/today" : "/api/today";
  const call = caller(getToken);
  return {
    load: (scope) => call<Payload>(`${base}${scope === "all" ? "?scope=all" : ""}`),
    snooze: (b) => call(`${base}/snooze`, b),
    unsnooze: (id) => call(`${base}/unsnooze`, { id }),
    cases: async () => (await call<{ cases: CaseChoice[] }>(mobile ? "/api/liff/schedule/staff/case_choices" : "/api/case_choices")).cases,
    saveTodo: (id, b) => call(id ? `${base}/todos/${id}` : `${base}/todos`, b),
    doneTodo: (id) => call(`${base}/todos/${id}/done`, { done: true }),
    deleteTodo: (id) => call(`${base}/todos/${id}/delete`, {}),
    // 手機的時間軸只看 4 週（8 欄太擠）
    timeline: (from, owner) => call<TimelinePayload>(`${base}/timeline${qs({ from, owner, weeks: mobile ? "4" : "" })}`),
    week: (start, owner) => call<WeekPayload>(`${base}/week${qs({ start, owner })}`),
    progress: async (ids) => (ids.length ? (await call<{ progress: Record<number, ProgressBrief[]> }>(`${base}/progress?cases=${ids.join(",")}`)).progress : {}),
  };
}
