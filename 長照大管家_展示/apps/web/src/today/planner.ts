/** 個案 × 週時間軸、週行事曆＋容量條（docs/14）的資料型別與純計算（畫面在 PlannerPage.tsx）。 */
import type { TodayItem } from "./sources";

export interface Bar {
  kind: "phone" | "home" | "review" | "plan" | "keyin" | "flow";
  start: string;
  end: string;
  level: "overdue" | "urgent" | "warn" | null;
  label: string;
  booked_on?: string | null;
  item?: TodayItem | null;
  snooze?: { id: number; until_on: string; reason: string; staff_name: string } | null;
}
export interface TimelineRow {
  case_id: number;
  case_name: string;
  owner_name: string;
  level: "overdue" | "urgent" | "warn" | null;
  bars: Bar[];
}
export interface TimelinePayload {
  today: string;
  start: string;
  end: string;
  weeks: number;
  scope: "mine" | "all";
  rows: TimelineRow[];
  week_totals: number[];
  call_results: Record<string, string>;
  max_days: number;
}
export interface WeekAppt {
  id: number;
  case_id: number | null;
  kind: "new" | "home" | "review" | "other";
  person: string;
  place: string;
  status: string;
  duration: number;
  starts_at: string;
  case_name: string;
}
export interface WeekDay {
  date: string;
  workday: boolean;
  holiday: boolean;
  appointments: WeekAppt[];
  calls: number;
  minutes: number;
  pct: number | null;
}
export interface Pending {
  case_id: number;
  case_name: string;
  owner_name: string;
  kind: "home" | "review";
  label: string;
  level: "overdue" | "urgent" | "warn" | null;
  deadline: string;
}
export interface WeekPayload {
  today: string;
  start: string;
  end: string;
  capacity: { day_minutes: number; call_minutes: number };
  days: WeekDay[];
  pending: Pending[];
}

/** 時間軸的顏色與簡稱：藍＝電訪、黃＝家訪、綠＝複評、紫＝送出計畫／AA02／流程（逾期一律紅、延後中灰）。 */
export const TL_KIND: Record<Bar["kind"], { short: string; name: string }> = {
  phone: { short: "電訪", name: "每月電訪" },
  home: { short: "家訪", name: "半年家訪窗口" },
  review: { short: "複評", name: "計畫複評" },
  plan: { short: "計畫", name: "照顧計畫送出" },
  keyin: { short: "AA02", name: "AA02 登打" },
  flow: { short: "流程", name: "流程待辦" },
};
export const WD = "一二三四五六日";

const DAY = 86_400_000;
const ms = (d: string) => Date.parse(`${d}T00:00:00Z`);
export const addDaysIso = (d: string, n: number) => new Date(ms(d) + n * DAY).toISOString().slice(0, 10);
export const daysFrom = (a: string, b: string) => Math.round((ms(b) - ms(a)) / DAY); // b − a
export const md = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
/** 0＝週一 … 6＝週日。 */
export const wdOf = (d: string) => (new Date(ms(d)).getUTCDay() + 6) % 7;

/** 色塊在軌道上的位置（%）：start、end 兩端都算一整天。 */
export function barPos(b: Pick<Bar, "start" | "end">, start: string, totalDays: number): { left: number; width: number } {
  const s = Math.max(0, daysFrom(start, b.start));
  const e = Math.min(totalDays, daysFrom(start, b.end) + 1);
  return { left: (s * 100) / totalDays, width: (Math.max(e - s, 0.4) * 100) / totalDays };
}

/** 重疊的色塊分到不同的「列」（貪婪法），回傳每個色塊的列號與總列數。 */
export function lanes(bars: Pick<Bar, "start" | "end">[]): { lane: number[]; count: number } {
  const order = bars.map((b, i) => i).sort((a, b) => (bars[a]!.start < bars[b]!.start ? -1 : bars[a]!.start > bars[b]!.start ? 1 : 0));
  const ends: string[] = [];
  const lane = new Array<number>(bars.length).fill(0);
  for (const i of order) {
    let k = ends.findIndex((e) => e < bars[i]!.start);
    if (k < 0) {
      k = ends.length;
      ends.push("");
    }
    ends[k] = bars[i]!.end;
    lane[i] = k;
  }
  return { lane, count: Math.max(ends.length, 1) };
}

/** 容量條顏色：≤60% 綠、60～90% 黃、>90% 紅。 */
export const capLevel = (pct: number | null) => (pct === null ? "off" : pct > 90 ? "full" : pct > 60 ? "mid" : "ok");
export const hours = (min: number) => {
  const h = Math.round((min / 60) * 10) / 10;
  return Number.isInteger(h) ? String(h) : h.toFixed(1);
};

const hm = (t: string) => +t.slice(0, 2) * 60 + +t.slice(3, 5);
const fmt = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
/** 這天第一個空檔（9:00～17:00、以半小時為單位、需要 need 分鐘）；排不下就回 10:00 讓個管師自己改。 */
export function freeSlot(appts: Pick<WeekAppt, "starts_at" | "duration">[], need = 60): string {
  const busy = appts.map((a) => [hm(a.starts_at.slice(11, 16)), hm(a.starts_at.slice(11, 16)) + (a.duration || 0)] as const).sort((a, b) => a[0] - b[0]);
  let t = 9 * 60;
  for (const [s, e] of busy) {
    if (t + need <= s) break;
    if (e > t) t = Math.ceil(e / 30) * 30;
  }
  return t + need <= 17 * 60 ? fmt(t) : "10:00";
}

/** 從今天起最空的工作日（點「排入」時預設的日期）；這週都過了就回今天。 */
export function quietestDay(days: WeekDay[], today: string): string {
  const ok = days.filter((d) => d.workday && d.date >= today);
  if (!ok.length) return today;
  return ok.reduce((m, d) => ((d.pct ?? 0) < (m.pct ?? 0) ? d : m)).date;
}

/** 週行事曆要顯示的日子：週一～週五，週末有行程或電訪才顯示。 */
export const shownDays = (days: WeekDay[]) => days.filter((d) => wdOf(d.date) < 5 || d.appointments.length > 0 || d.calls > 0);
