/** ⑦ 備忘錄、通訊錄、代理、管理頁的前端規則（同舊系統 static/crm.js 的對應段落）。 */

export interface Memo {
  id: number;
  staff_id: number;
  memo_date: string;
  title: string;
  items: string[];
  case_id: number | null;
  notice: number;
  created_at: string;
  updated_at: string;
}
export interface Contact {
  id: number;
  name: string;
  unit: string;
  title: string;
  phone: string;
  ext: string;
  mobile: string;
  note: string;
  updated_at: string;
}
export const CT_KEYS = ["unit", "name", "title", "phone", "ext", "mobile", "note"] as const;
export type CtKey = (typeof CT_KEYS)[number];
export const CT_LABEL: Record<CtKey, string> = { unit: "單位", name: "姓名", title: "職稱／負責", phone: "電話", ext: "分機", mobile: "手機", note: "備註" };
export interface PreviewItem {
  row: number;
  data: Record<CtKey, string>;
  action: "add" | "update" | "same" | "error";
  error?: string;
  changed?: CtKey[];
  before?: Partial<Record<CtKey, string>>;
}
export interface Preview {
  items: PreviewItem[];
  add: number;
  update: number;
  same: number;
  errors: number;
  total: number;
  ignored_columns: number;
}
export interface Delegation {
  id: number;
  from_staff: number;
  to_staff: number;
  starts_on: string;
  ends_on: string;
  reason: string;
  from_name: string;
  to_name: string;
}
export interface StaffRow {
  id: number;
  username: string;
  display_name: string;
  role: "admin" | "manager";
  active: boolean;
  email: string | null;
  demo: number;
  login_bound: boolean;
  created_at: string;
  line_case_id: number | null;
  line_name: string | null;
  /** 已刪除（2026-11-29）：人員清單不顯示，稽核的人員篩選還看得到 */
  deleted?: boolean;
}
export interface AuditRow {
  id: number;
  staff_id: number | null;
  action: string;
  case_id: number | null;
  detail: string;
  ip: string;
  created_at: string;
  staff_name: string | null;
  case_name: string | null;
  case_alias: string | null;
}
export interface WorkParamDef {
  value: number;
  default: number;
  min: number;
  max: number;
  label: string;
}
export interface Settings {
  bot_mode: "auto" | "off_hours" | "record_only";
  work_days: number[];
  work_start: string;
  work_end: string;
  keep_files_days: number;
  keep_text_days: number;
  demo_enabled: boolean;
  push_enabled: boolean;
  push_time: string;
  holidays: string[];
  holiday_names: Record<string, string>;
  makeup_days: string[];
  makeup_names: Record<string, string>;
  retention_last?: { at: string; files: number; messages: number } | null;
  storage: { files: number | null; bytes: number | null };
  keep_ranges: { files: [number, number]; text: [number, number] };
  work_params_def: Record<string, WorkParamDef>;
  /** 週行事曆的容量（docs/14） */
  capacity_def?: Record<string, WorkParamDef>;
  /** 國定假日自動匯入的狀態（core/holidays.py；沒跑過就沒有） */
  holiday_import?: HolidayImport;
}
export interface HolidayImport {
  year: number;
  status: "ok" | "failed";
  fails: number;
  via?: "auto" | "manual";
  ok_at?: string;
  last_try?: string;
  last_error?: string;
  holidays?: number;
  makeup_days?: number;
  notified?: boolean;
}
/** 自動匯入連續失敗幾次才在管理頁顯示紅色警示（和 LINE 通知管理員同一個門檻）。 */
export const HOLIDAY_ALERT_FAILS = 3;
/** 國定假日自動匯入的說明：紅色警示（連續 3 次失敗）、一般狀態，以及「立即匯入」預設的年份。 */
export function holidayImportStatus(st: HolidayImport | undefined, today: string): { alert: string; note: string; year: number } {
  const next = +today.slice(0, 4) + 1;
  if (!st) return { alert: "", note: "", year: next };
  if (st.status === "failed") {
    const why = st.last_error ? `（${st.last_error}）` : "";
    if (st.fails >= HOLIDAY_ALERT_FAILS)
      return {
        alert: `${st.year} 年的國定行事曆尚未匯入：自動匯入已連續 ${st.fails} 天失敗${why}。期限計算與每日推播會把 ${st.year} 年的國定假日當成工作日，請按「立即匯入」再試，或在下面手動新增。`,
        note: "",
        year: st.year,
      };
    return { alert: "", note: `自動匯入 ${st.year} 年失敗 ${st.fails} 次${why}，明天會再試。`, year: st.year };
  }
  return {
    alert: "",
    note: `✔ ${st.ok_at ?? ""} ${st.via === "manual" ? "手動" : "自動"}匯入 ${st.year} 年：國定假日 ${st.holidays ?? 0} 天、補班日 ${st.makeup_days ?? 0} 天。`,
    year: st.year >= next ? st.year : next,
  };
}

/** 虛擬資料每天的模擬（2026-11-29）上次的結果（gateway job_state「demo_daily」）。 */
export interface DemoDaily {
  day: string;
  at?: string;
  running?: boolean;
  error?: string;
  skipped?: string;
  new_cases?: number;
  closed?: number;
  discharge_new?: number;
  discharge_done?: number;
  done_appts?: number;
  calls?: number;
  visits?: number;
  open_cases?: number;
}
/** 「每天自動模擬：上次 11/29 10:05，新個案 1、結案 0……」 */
export function dailyText(d: DemoDaily | null): string {
  if (!d?.day) return "每天自動模擬：還沒跑過（每天 10:00 以後第一次排程時跑）";
  const when = `${+d.day.slice(5, 7)}/${+d.day.slice(8, 10)}${d.at ? ` ${d.at.slice(11, 16)}` : ""}`;
  if (d.error) return `每天自動模擬：${when} 失敗（${d.error}），明天會再試`;
  if (d.skipped) return `每天自動模擬：${when} ${d.skipped}`;
  if (d.running) return `每天自動模擬：${when} 執行中`;
  return (
    `每天自動模擬：上次 ${when}，新個案 ${d.new_cases ?? 0}、結案 ${d.closed ?? 0}、出院準備新增 ${d.discharge_new ?? 0}／完成 ${d.discharge_done ?? 0}、` +
    `完成行程 ${d.done_appts ?? 0}、電訪 ${d.calls ?? 0}、家訪 ${d.visits ?? 0}` +
    (d.open_cases !== undefined ? `（目前 ${d.open_cases} 位）` : "")
  );
}

/** 稽核的動作名稱（同舊系統 ACTIONS；⑦ 新增「解除登入綁定」「展示資料」）。 */
export const ACTIONS: Record<string, string> = {
  login: "登入", logout: "登出", login_failed: "登入失敗", view: "查看個案", view_file: "查看檔案", update: "修改個案", add_note: "新增記事",
  edit_note: "修改記事", delete_note: "刪除記事", reply: "回覆", denied: "權限不足被拒", change_password: "修改密碼", reset_password: "重設密碼",
  create_staff: "新增人員", update_staff: "修改人員", delete_staff: "刪除人員", create_tag: "新增標籤", delete_tag: "刪除標籤", create_delegation: "新增代理",
  revoke_delegation: "取消代理", settings: "修改設定", retention: "保存期限清理", holiday_import: "匯入國定假日", restart: "重啟服務（已停用）",
  appt_create: "新增訪談", appt_update: "修改訪談", appt_delete: "刪除行程", call_log: "記錄電訪", call_delete: "刪除電訪紀錄",
  call_keyin: "AA02 登打照管系統", push_test: "推播測試", flow_create: "新增流程", flow_update: "更新流程", plan_base: "設定上次計畫生效日",
  plan_sent: "送出照顧計畫", bind_line: "綁定 LINE", unbind_line: "解除 LINE 綁定",
  create_contact: "新增聯絡人", update_contact: "修改聯絡人", delete_contact: "刪除聯絡人", create_memo: "新增備忘錄", update_memo: "修改備忘錄",
  delete_memo: "刪除備忘錄", import_contacts: "匯入通訊錄",
  plan_create: "新增個案計畫", plan_view: "查看個案計畫", plan_edit: "編輯個案計畫", plan_delete: "刪除個案計畫", plan_restore: "還原個案計畫版本",
  unbind_login: "解除登入綁定", demo_data: "展示資料", law_query: "法規查詢",
};

// ---------------- 日期（台灣時間） ----------------
const pad = (n: number) => String(n).padStart(2, "0");
/** 台灣的今天（YYYY-MM-DD）。 */
export function twToday(now = Date.now()): string {
  const d = new Date(now + 8 * 3600_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
const WD7 = "日一二三四五六";
export const weekdayOf = (iso: string) => WD7[new Date(`${iso}T00:00:00Z`).getUTCDay()]!;
/** 2026/11/27（五） */
export const memoDateLabel = (iso: string) => `${iso.replace(/-/g, "/")}（${weekdayOf(iso)}）`;
/** 11/27（五） */
export const mdLabel = (iso: string) => `${+iso.slice(5, 7)}/${+iso.slice(8, 10)}（${weekdayOf(iso)}）`;

/** 依月份分組（伺服器已經依日期新→舊排好）：[["2026 年 11 月", [...]], ...] */
export function groupByMonth<T extends { memo_date: string }>(list: T[]): [string, T[]][] {
  const out: [string, T[]][] = [];
  for (const m of list) {
    const g = `${m.memo_date.slice(0, 4)} 年 ${m.memo_date.slice(5, 7)} 月`;
    const last = out[out.length - 1];
    if (last && last[0] === g) last[1].push(m);
    else out.push([g, [m]]);
  }
  return out;
}

/** 備忘錄搜尋：標題或項目包含關鍵字（英文不分大小寫）。 */
export function memoMatch(m: Memo, q: string): boolean {
  const k = q.trim().toLowerCase();
  return !k || `${m.title} ${m.items.join(" ")}`.toLowerCase().includes(k);
}

/** 國定假日整年貼上（同舊系統 hBulkBtn）：每行「2026-10-10 國慶日」或「2026/1/1, 開國紀念日」。看不懂的行回傳錯誤。 */
export function parseHolidayLines(text: string): { ok: { date: string; name: string }[] } | { bad: string } {
  const out: { date: string; name: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l) continue;
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\s*(.*)$/.exec(l);
    if (!m) return { bad: l };
    out.push({ date: `${m[1]}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}`, name: m[4]!.replace(/^[\s,，、:：]+/, "") });
  }
  return { ok: out };
}
/** 合併：新的蓋掉舊的；新的沒給名稱就沿用舊名稱。 */
export function mergeDays(cur: { date: string; name: string }[], add: { date: string; name: string }[]) {
  const map = new Map(cur.map((x) => [x.date, x]));
  for (const x of add) map.set(x.date, { date: x.date, name: x.name || map.get(x.date)?.name || "" });
  return [...map.values()];
}
/** 依年份分組（新的年份在前）。 */
export function byYear(days: string[]): [string, string[]][] {
  const m = new Map<string, string[]>();
  for (const d of [...days].sort()) {
    const y = d.slice(0, 4);
    if (!m.has(y)) m.set(y, []);
    m.get(y)!.push(d);
  }
  return [...m.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1));
}

/** 每年 12/1 起，隔年的國定假日還沒匯入就提醒（同舊系統 holiday_warning）。 */
export function holidayWarning(today: string, holidays: string[]): string {
  if (today.slice(5, 7) !== "12") return "";
  const y = +today.slice(0, 4) + 1;
  if (holidays.some((d) => d.startsWith(String(y)))) return "";
  return `還沒有匯入 ${y} 年的國定假日。請到「管理 → 國定假日」依行政院人事行政總處 ${y - 1911} 年辦公日曆表匯入，否則照顧計畫「3 個工作日」期限與機器人回覆時間會算錯。`;
}

// ---------------- 通訊錄 ----------------
/** 通訊錄搜尋：空白分開的每個關鍵字都要符合；每個關鍵字可以出現在姓名、職稱／負責、備註（負責業務）或單位。 */
export const ctWords = (q: string) => q.trim().toLowerCase().split(/\s+/).filter(Boolean);
export const ctMatch = (c: Contact, q: string, unit: string, title = "") =>
  (!unit || c.unit === unit) &&
  (!title || c.title === title) &&
  ctWords(q).every((w) => [c.name, c.title, c.note, c.unit].some((f) => (f ?? "").toLowerCase().includes(w)));
/** 把文字切成一段一段，標出符合關鍵字的部分（搜尋結果標亮用；不分大小寫）。 */
export function ctMarks(text: string, words: string[]): { t: string; hit: boolean }[] {
  const low = text.toLowerCase();
  const hit = new Array<boolean>(text.length).fill(false);
  for (const w of words) for (let i = low.indexOf(w); w && i >= 0; i = low.indexOf(w, i + 1)) hit.fill(true, i, i + w.length);
  const out: { t: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const last = out[out.length - 1];
    const ch = text.charAt(i);
    const h = hit[i] === true;
    if (last && last.hit === h) last.t += ch;
    else out.push({ t: ch, hit: h });
  }
  return out;
}
/** 撥號用：只留數字與 +。 */
export const telHref = (s: string) => `tel:${s.replace(/[^0-9+]/g, "")}`;
/** LINE 好友的顯示名稱（綁定人員用；同舊系統 friendLabel）。 */
export const friendLabel = (c: { id: number; alias?: string | null; display_name?: string | null }) =>
  c.alias ? `${c.alias}（${c.display_name ?? ""}）` : c.display_name || `#${c.id}`;

/** 檔案轉 base64（匯入 Excel／CSV 用）。 */
export function bytesToBase64(buf: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** 系統服務狀態的一項（gateway /api/settings/status，2026-11-29）。ok：true 正常、false 異常、null 沒有設定。 */
export interface StatusItem {
  key: string;
  name: string;
  ok: boolean | null;
  ms?: number;
  detail?: string;
}

/** 卡片最上面的一句話：全部正常，或哪幾項異常。 */
export function statusSummary(items: StatusItem[]): { bad: boolean; text: string } {
  const bad = items.filter((x) => x.ok === false).map((x) => x.name);
  return bad.length ? { bad: true, text: `有 ${bad.length} 項異常：${bad.join("、")}` } : { bad: false, text: "所有服務正常" };
}
