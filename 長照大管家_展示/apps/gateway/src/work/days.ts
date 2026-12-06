/** 工作日、期限、預警等級（規則同舊專案 crm_store.py 的 is_workday、workdays_left、due_level、add_months、add_workdays、
 * _month_range、_month_end、_cal_level）。日期一律是台灣日期字串「YYYY-MM-DD」，字串比較就是日期先後。 */
import type { CoreClient } from "../core.js";
import { clock, nowLocal } from "../appts.js";
import { RULES, toTuples } from "../rules.js";

const pad = (n: number) => String(n).padStart(2, "0");
const DAY = 86_400_000;
const msOf = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
const dOf = (t: number) => {
  const x = new Date(t);
  return `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}`;
};

export const addDays = (d: string, n: number) => dOf(msOf(d) + n * DAY);
export const daysBetween = (a: string, b: string) => Math.round((msOf(b) - msOf(a)) / DAY); // b − a
/** Python 的 weekday()：週一＝0 … 週日＝6。 */
export const weekday = (d: string) => (new Date(msOf(d)).getUTCDay() + 6) % 7;
export const WEEKDAYS = "一二三四五六日";
/** 今天（台灣日期）。 */
export const todayLocal = () => nowLocal().slice(0, 10);

export function addMonths(d: string, n: number): string {
  const total = +d.slice(5, 7) - 1 + n;
  const y = +d.slice(0, 4) + Math.floor(total / 12);
  const m = ((total % 12) + 12) % 12; // 0～11
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return `${y}-${pad(m + 1)}-${pad(Math.min(+d.slice(8, 10), last))}`;
}
export const monthFirst = (d: string) => `${d.slice(0, 7)}-01`;
export const monthEnd = (d: string) => addDays(addMonths(monthFirst(d), 1), -1);

/** 國定假日＋補班日（補班日算工作日）。 */
export interface Hs {
  holidays: Set<string>;
  makeup: Set<string>;
}
export function isWorkday(d: string, hs: Hs): boolean {
  if (hs.makeup.has(d)) return true;
  return weekday(d) < 5 && !hs.holidays.has(d);
}
/** 往後算 n 個工作日（隔天起算）。 */
export function addWorkdays(d: string, n: number, hs: Hs): string {
  while (n > 0) {
    d = addDays(d, 1);
    if (isWorkday(d, hs)) n -= 1;
  }
  return d;
}
/** 今天到期限（兩端都算）還有幾個工作日；過了回 0。 */
export function workdaysLeft(today: string, deadline: string, hs: Hs): number {
  let n = 0;
  for (let d = today; d <= deadline; d = addDays(d, 1)) n += isWorkday(d, hs) ? 1 : 0;
  return n;
}
export type Level = "warn" | "urgent" | "overdue";
/** [剩幾個工作日, 等級]：urgent＝剩 urgent_left 個工作日以內（含今天）；overdue＝已逾期（只是紀錄）。 */
export function dueLevel(deadline: string, today: string, hs: Hs, urgentLeft: number): [number, Level] {
  if (today > deadline) return [0, "overdue"];
  const left = workdaysLeft(today, deadline, hs);
  return [left, left <= urgentLeft ? "urgent" : "warn"];
}
/** 日曆日期限（出院準備）。 */
export function calLevel(deadline: string, today: string, urgentLeft: number): [number, Level] {
  if (today > deadline) return [0, "overdue"];
  const left = daysBetween(today, deadline) + 1;
  return [left, left <= urgentLeft ? "urgent" : "warn"];
}

/** Python int(s)：允許前後空白與正負號。 */
function pyIntStr(s: string): number | null {
  return /^\s*[+-]?\d+\s*$/.test(s) ? parseInt(s, 10) : null;
}
/** 舊 _month_range：月份格式不對就用本月。回傳 [這個月 1 號, 下個月 1 號]。 */
export function monthRange(month: string, today: string): [string, string] {
  const y = pyIntStr(month.slice(0, 4));
  const m = pyIntStr(month.slice(5, 7));
  const first = y !== null && m !== null && y >= 1 && y <= 9999 && m >= 1 && m <= 12 ? `${String(y).padStart(4, "0")}-${pad(m)}-01` : monthFirst(today);
  return [first, addMonths(first, 1)];
}

/** date.fromisoformat(str(x)[:10])：YYYY-MM-DD（也接受 YYYYMMDD）；不對回 null。 */
export function isoDate(v: unknown): string | null {
  const s = String(v).slice(0, 10);
  const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(s);
  if (!m || (s.includes("-") && s.length !== 10)) return null;
  const d = `${m[1]}-${m[2]}-${m[3]}`;
  return +m[1]! >= 1 && dOf(msOf(d)) === d ? d : null;
}

/** 「1/2（五）」格式的日期清單。 */
export const daysText = (days: string[]) => days.map((d) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}（${WEEKDAYS[weekday(d)]}）`).join("、");

// ---------------- 設定：期限參數、國定假日、補班日、推播（設定畫面屬 ⑦；值由 core 讀 app.settings＋預設） ----------------
/** 期限參數：[預設, 最小, 最大, 說明]；定義在 shared/rules.json（和 core 共用）。 */
export const WORK_PARAMS: Record<string, [number, number, number, string]> = toTuples(RULES.work_params);
export interface Params {
  new_case_days: number;
  plan_days: number;
  keyin_days: number;
  refer_days: number;
  discharge_days: number;
  urgent_left: number;
  month_red_day: number;
  month_tight_days: number;
}

export interface WorkSettings {
  holidays: string[];
  makeup_days: string[];
  work_params: Record<string, unknown>;
  push_enabled: boolean;
  push_time: string;
  /** 週行事曆的容量（docs/14）：{day_minutes, call_minutes}，沒設定用預設 */
  capacity?: Record<string, unknown>;
}
let cache: { at: number; v: WorkSettings } | null = null;
/** 快取 10 秒（同舊系統 wp）。 */
export async function workSettings(core: CoreClient): Promise<WorkSettings> {
  if (cache && Date.now() - cache.at < 10_000) return cache.v;
  const v = await core.call<WorkSettings>("/internal/settings/work");
  cache = { at: Date.now(), v };
  return v;
}
export function clearWorkSettings(): void {
  cache = null;
}

function paramInt(v: unknown, dflt: number): number {
  if (v === undefined) return dflt;
  if (typeof v === "number") return Math.trunc(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  const n = pyIntStr(String(v));
  return n === null ? dflt : n;
}
export function params(s: WorkSettings): Params {
  const out: Record<string, number> = {};
  for (const [k, d] of Object.entries(WORK_PARAMS)) out[k] = paramInt(s.work_params?.[k], d[0]);
  return out as unknown as Params;
}
/** 管理頁（⑦）與儀表板顯示用：每個參數的值、預設、範圍、說明。 */
export function paramsDetail(s: WorkSettings) {
  const p = params(s);
  return Object.fromEntries(
    Object.entries(WORK_PARAMS).map(([k, d]) => [k, { value: (p as unknown as Record<string, number>)[k], default: d[0], min: d[1], max: d[2], label: d[3] }]),
  );
}
export const hsOf = (s: WorkSettings): Hs => ({ holidays: new Set(s.holidays ?? []), makeup: new Set(s.makeup_days ?? []) });

export { clock };
