/** 行事曆的純邏輯（後台與手機版共用）。規則同舊系統 static/schedule.js、schedule_staff.js。 */

export interface Appt {
  id: number;
  case_id: number | null;
  kind: "new" | "home" | "review" | "other";
  person: string;
  starts_at: string; // 台灣時間「YYYY-MM-DD HH:MM」
  duration: number;
  place: string;
  note: string;
  staff_note: string;
  status: "requested" | "confirmed" | "cancelled" | "done";
  created_by: "user" | "staff";
  staff_id: number | null;
  remind1: number | null;
  remind2: number | null;
  remind1_at: string | null;
  remind2_at: string | null;
  remind1_sent: string | null;
  remind2_sent: string | null;
  case_name?: string | null;
  case_alias?: string | null;
  staff_name?: string | null;
  status_label: string;
  kind_label: string;
  label: string;
}

export interface Meta {
  status: Record<string, string>;
  kinds: Record<string, string>;
  places: string[];
  hours: string[];
  remind_options: Record<string, string>;
  remind_window: string[];
  holidays: Record<string, string>;
  makeup_days: Record<string, string>;
}

export interface CaseOpt {
  id: number;
  display_name: string;
  alias: string;
  owner_name?: string | null;
  /** 1＝虛擬個案（LINE 帳號是假的，不通知、不提醒） */
  demo?: number;
  /** 未加 LINE（照管名冊匯入）：不通知、不提醒 */
  no_line?: boolean;
}

export interface Conflict {
  id: number;
  when: string;
  name: string;
  kind: string;
  status: string;
  staff?: string;
}

const WD = "日一二三四五六";
export const pad = (n: number) => String(n).padStart(2, "0");
export const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const parseDay = (key: string) => new Date(+key.slice(0, 4), +key.slice(5, 7) - 1, +key.slice(8, 10));
export const fmtDay = (key: string) => {
  const d = parseDay(key);
  return `${d.getMonth() + 1}/${d.getDate()}（${WD[d.getDay()]}）`;
};
export const addDays = (key: string, n: number) => {
  const d = parseDay(key);
  d.setDate(d.getDate() + n);
  return ymd(d);
};

export const caseLabel = (c: CaseOpt) => (c.alias ? `${c.alias}（${c.display_name}）` : c.display_name || `個案 #${c.id}`);

/** 行程顯示的名稱：新案用姓名；有個案用備註名稱／LINE 名稱（加上事由）；其他用事由。 */
export function apptName(a: Pick<Appt, "kind" | "person" | "case_id" | "case_alias" | "case_name">): string {
  if (a.kind === "new" && a.person) return a.person;
  if (a.case_id) return (a.case_alias || a.case_name || `個案 #${a.case_id}`) + (a.person ? `・${a.person}` : "");
  return a.person || "（未填）";
}

export interface Cell {
  key: string;
  day: number;
  out: boolean; // 不是這個月
  holiday: string; // 國定假日名稱（紅色）
  makeup: string; // 補班日（只標文字）
}

/** 月曆：從這個月 1 號那週的週日開始，補滿整週。 */
export function monthCells(year: number, month0: number, meta: Pick<Meta, "holidays" | "makeup_days">): Cell[] {
  const offset = new Date(year, month0, 1).getDay();
  const weeks = Math.ceil((offset + new Date(year, month0 + 1, 0).getDate()) / 7);
  const out: Cell[] = [];
  for (let i = 0; i < weeks * 7; i++) {
    const d = new Date(year, month0, 1 - offset + i);
    const key = ymd(d);
    const mk = meta.makeup_days?.[key];
    out.push({
      key,
      day: d.getDate(),
      out: d.getMonth() !== month0,
      holiday: meta.holidays?.[key] ?? "",
      makeup: mk ? "補班（算工作日）" + (mk !== "補班" ? "・" + mk : "") : "",
    });
  }
  return out;
}

/** 月曆要抓的範圍：前後各多 7 天（補滿的週）。 */
export function monthRange(year: number, month0: number): [string, string] {
  return [ymd(new Date(year, month0, 1 - 7)), ymd(new Date(year, month0 + 1, 1 + 7))];
}

const toMin = (hm: string) => +hm.slice(0, 2) * 60 + +hm.slice(3, 5);

export interface Placed {
  a: Appt;
  s: number; // 開始（分）
  e: number; // 結束（分，至少畫 20 分鐘高）
  lane: number;
  n: number; // 這一群互相重疊的有幾欄
}

/** 日檢視：時間軸（預設 hours，當天有更早或更晚的就延伸），重疊的行程並排。 */
export function dayLayout(list: Appt[], hours: string[]): { h0: number; h1: number; placed: Placed[] } {
  const sorted = list.slice().sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  let h0 = Math.floor(toMin(hours[0] || "08:00") / 60);
  let h1 = Math.ceil(toMin(hours[1] || "20:00") / 60);
  for (const a of sorted) {
    const s = toMin(a.starts_at.slice(11));
    h0 = Math.min(h0, Math.floor(s / 60));
    h1 = Math.max(h1, Math.ceil((s + a.duration) / 60));
  }
  h1 = Math.min(h1, 24);
  const lanes: number[] = [];
  const placed: Placed[] = [];
  let group: Placed[] = [];
  let groupEnd = -1;
  const flush = () => {
    const n = Math.max(...group.map((g) => g.lane)) + 1;
    group.forEach((g) => (g.n = n));
    group = [];
    lanes.length = 0;
  };
  for (const a of sorted) {
    const s = toMin(a.starts_at.slice(11));
    const e = s + Math.max(a.duration, 20);
    if (group.length && s >= groupEnd) flush();
    let lane = lanes.findIndex((end) => end <= s);
    if (lane < 0) lane = lanes.length;
    lanes[lane] = e;
    groupEnd = Math.max(groupEnd, e);
    const g = { a, s, e, lane, n: 1 };
    group.push(g);
    placed.push(g);
  }
  if (group.length) flush();
  return { h0, h1, placed };
}

/** 編輯時預覽提醒送出時間（同 gateway remindTime；已過的標「已過，不送」）。 */
export function remindPreview(date: string, time: string, minutes: number, window: string[], now: Date = new Date()): string {
  if (!minutes || !date || !time) return "";
  const t = new Date(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), +time.slice(0, 2), +time.slice(3, 5));
  t.setMinutes(t.getMinutes() - minutes);
  const [w0 = "08:00", w1 = "20:00"] = window;
  const hm = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  if (hm > w1) t.setHours(+w1.slice(0, 2), +w1.slice(3), 0);
  else if (hm < w0) {
    t.setDate(t.getDate() - 1);
    t.setHours(+w1.slice(0, 2), +w1.slice(3), 0);
  }
  return `${t.getMonth() + 1}/${t.getDate()}（${WD[t.getDay()]}）${pad(t.getHours())}:${pad(t.getMinutes())}${t < now ? "（已過，不送）" : ""}`;
}

/** 列表上的提醒說明：「提醒：前一天（已送）、1 小時前」。 */
export function remindText(a: Appt, options: Record<string, string>): string {
  if (!a.case_id) return "";
  const r = (
    [
      [a.remind1, a.remind1_sent],
      [a.remind2, a.remind2_sent],
    ] as const
  ).filter((x) => x[0]);
  if (!r.length) return "";
  return (
    "提醒：" +
    r
      .map(([m, sent]) => `${options[String(m)] ?? `${m} 分鐘前`}${sent === "skipped" ? "（略過）" : sent ? "（已送）" : ""}`)
      .join("、")
  );
}

export function overlapText(conflicts: Conflict[]): string {
  return (
    "這個時段和下列行程重疊：\n\n" +
    conflicts
      .map((c) => `・${c.when}　${c.name || "（未命名）"}${c.kind ? `（${c.kind}）` : ""}　${c.status}${c.staff ? "・" + c.staff : ""}`)
      .join("\n") +
    "\n\n仍要儲存嗎？"
  );
}

export function savedText(notified: string): string {
  if (notified === "demo") return "已儲存（虛擬個案不會用 LINE 通知）";
  return notified === "push" ? "已儲存，已用推送通知個案（計入則數）" : notified === "reply" ? "已儲存，已通知個案（免費回覆）" : "已儲存";
}

export const KIND_UI: Record<Appt["kind"], { person: string | null; personPh?: string; caseLbl: string }> = {
  new: { person: "姓名（必填）", personPh: "新申請者的姓名", caseLbl: "連結 LINE 好友（選填；連結後才能通知與提醒）" },
  home: { person: null, caseLbl: "個案（必填）" },
  review: { person: null, caseLbl: "個案（必填；複評日期時間由衛生局專員安排，記錄下來即可）" },
  other: { person: "事由（必填，或選擇相關個案）", personPh: "例如：家屬會談、跨單位討論", caseLbl: "相關個案（選填）" },
};

/** 儲存前在畫面上先擋（同舊系統；伺服器也會檢查）。 */
export function formError(kind: Appt["kind"], caseId: number | null, person: string): string {
  if ((kind === "review" || kind === "home") && !caseId) return kind === "home" ? "家訪請選擇個案" : "複評請選擇個案";
  if (kind === "new" && !person.trim()) return "新案請填姓名";
  if (kind === "other" && !person.trim() && !caseId) return "請填事由或選擇相關個案";
  return "";
}

export const DURATIONS = [30, 60, 90, 120]; // 同舊系統；原本是其他時長的行程，編輯時另外加進選項
