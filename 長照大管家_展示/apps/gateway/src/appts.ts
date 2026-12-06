/** 訪談行程的規則與資料存取（後台行事曆、個管師手機行事曆共用）。
 *
 * 移植自舊專案 crm_store.py「訪談行程」一節（APPT_*、REMIND_*、remind_time、_clean_appt、_check_kind、_remind_cols、
 * can_access_appt、list_appointments、find_conflicts、conflict_brief、create／update／delete_appointment），
 * 規則、常數、錯誤訊息不變。時間一律用台灣時間的字串「YYYY-MM-DD HH:MM」計算（同舊系統），寫進資料庫時才轉成 timestamptz。
 *
 * 和舊系統資料格式的差別：舊的 remind*_sent 是文字（送出時間或 'skipped'），新的是 timestamptz＋remind*_skipped；
 * 回傳給前端時組回舊格式（略過的顯示 'skipped'）。 */
import type pg from "pg";
import type { Staff } from "./auth.js";
import type { CoreClient } from "./core.js";
import { AppError } from "./errors.js";
import { RULES } from "./rules.js";
import { canAccess, cut, visibleOwnerIds } from "./routes/cases.js";

type Db = pg.Pool | pg.PoolClient;
export type Appt = Record<string, any>;  

export const APPT_STATUS: Record<string, string> = RULES.appt_status;
export const APPT_KINDS: Record<string, string> = { new: "新案", home: "家訪", review: "複評", other: "其他" };
export const APPT_PLACES = ["到府訪視", "電話訪談", "視訊訪談", "機構／辦公室"];
export const APPT_HOURS = ["08:00", "20:00"]; // 可排的時段（開始時間）
export const REMIND_OPTIONS: Record<string, string> = {
  "60": "1 小時前",
  "180": "3 小時前",
  "1440": "前一天",
  "2880": "2 天前",
  "4320": "3 天前",
  "10080": "1 週前",
};
export const REMIND_WINDOW = ["08:00", "20:00"]; // 提醒只在這段時間送出
export const USER_DAYS_AHEAD = 90;
const ACTIVE_STATUS = ["requested", "confirmed"];
const WEEKDAYS = "一二三四五六日";
const TW = "'Asia/Taipei'";

/** 行程的業務錯誤（手機版一律 400，同舊系統）。 */
export class ApptError extends AppError {
  constructor(message: string, status: 400 | 404 = 400) {
    super(message, status);
  }
}
export class ApptConflict extends Error {
  constructor(readonly conflicts: Appt[]) {
    super("這個時段和其他行程重疊");
  }
}

/** 目前時間（毫秒）；測試可替換。 */
export const clock = { now: () => Date.now() };

// ---------------- 台灣時間字串 ----------------
const pad = (n: number) => String(n).padStart(2, "0");
/** 「YYYY-MM-DD HH:MM」→ 當成 UTC 的毫秒數（只用來加減與比較，台灣沒有日光節約）。 */
function ms(s: string): number {
  return Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +s.slice(11, 13), +s.slice(14, 16));
}
function fmt(t: number): string {
  const d = new Date(t);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}
/** 現在的台灣時間「YYYY-MM-DD HH:MM」。 */
export function nowLocal(): string {
  return fmt(clock.now() + 8 * 3600_000);
}

/** 2026-11-20 14:00 → 11/20（四）14:00 */
export function apptLabel(startsAt: string): string {
  const d = new Date(ms(startsAt));
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${WEEKDAYS[(d.getUTCDay() + 6) % 7]}）${startsAt.slice(11, 16)}`;
}

export function endOf(startsAt: string, duration: number): string {
  return fmt(ms(startsAt) + duration * 60_000);
}

/** 提前 minutes 分鐘；落在夜間就提前到前一個可送出時間（當天或前一晚 20:00）。 */
export function remindTime(startsAt: string, minutes: number | null): string | null {
  if (!minutes) return null;
  const t = fmt(ms(startsAt) - minutes * 60_000);
  const hm = t.slice(11);
  if (hm > REMIND_WINDOW[1]!) return `${t.slice(0, 10)} ${REMIND_WINDOW[1]}`;
  if (hm < REMIND_WINDOW[0]!) return `${fmt(ms(t) - 86_400_000).slice(0, 10)} ${REMIND_WINDOW[1]}`;
  return t;
}

// ---------------- 同 Python 的轉型（舊系統的 API 收什麼、拒絕什麼都一樣） ----------------
/** Python int(v)：數字取整數部分、布林是 0／1、字串要是整數。失敗回 null。 */
export function pyInt(v: unknown): number | null {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : null;
  if (typeof v === "string" && /^\s*[+-]?\d+\s*$/.test(v)) return parseInt(v, 10);
  return null;
}
/** v in (None, "", 0, "0")（Python 的 False == 0 也算）。 */
export const isNoneish = (v: unknown) => v === null || v === undefined || v === "" || v === 0 || v === "0" || v === false;
/** Python 的真假值。 */
export function pyTruthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v && typeof v === "object") return Object.keys(v).length > 0;
  return Boolean(v);
}
function pyStr(v: unknown): string {
  if (typeof v === "boolean") return v ? "True" : "False";
  if (v === null || v === undefined) return "None";
  return String(v);
}
const strip = (s: string) => s.replace(/^\s+|\s+$/gu, "");

// ---------------- 驗證 ----------------
export interface Clean {
  starts_at: string;
  duration: number;
  place: string;
  note: string;
  staff_note?: string;
  status?: string;
  kind?: string;
  person?: string;
  remind1: number | null;
  remind2: number | null;
}

export function cleanAppt(f: Record<string, unknown>): Clean {
  const raw = strip(pyStr(f.starts_at)).replaceAll("T", " ").slice(0, 16);
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2})$/.exec(raw);
  const startsAt = m ? `${m[1]}-${pad(+m[2]!)}-${pad(+m[3]!)} ${pad(+m[4]!)}:${pad(+m[5]!)}` : "";
  if (!m || +m[4]! > 23 || +m[5]! > 59 || fmt(ms(startsAt)) !== startsAt) throw new ApptError("日期時間格式不正確");
  if (+m[5]! % 5) throw new ApptError("時間請以 5 分鐘為單位");
  const hm = startsAt.slice(11);
  if (!(APPT_HOURS[0]! <= hm && hm <= APPT_HOURS[1]!)) throw new ApptError(`時間需在 ${APPT_HOURS[0]}～${APPT_HOURS[1]} 之間`);
  const duration = pyInt(f.duration === undefined ? 60 : f.duration);
  if (duration === null) throw new ApptError("時長不正確");
  if (!(duration >= 10 && duration <= 480)) throw new ApptError("時長需在 10～480 分鐘");
  const out: Clean = {
    starts_at: startsAt,
    duration,
    place: cut(strip(f.place ? pyStr(f.place) : ""), 40),
    note: cut(strip(f.note ? pyStr(f.note) : ""), 300),
    remind1: null,
    remind2: null,
  };
  if (f.staff_note !== undefined && f.staff_note !== null) out.staff_note = cut(strip(pyStr(f.staff_note)), 1000);
  if (f.status !== undefined && f.status !== null) {
    if (typeof f.status !== "string" || !(f.status in APPT_STATUS)) throw new ApptError("狀態不正確");
    out.status = f.status;
  }
  if (f.kind !== undefined && f.kind !== null) {
    if (typeof f.kind !== "string" || !(f.kind in APPT_KINDS)) throw new ApptError("類型不正確");
    out.kind = f.kind;
  }
  if (f.person !== undefined && f.person !== null) out.person = cut(strip(pyStr(f.person)), 40);
  for (const k of ["remind1", "remind2"] as const) {
    const v = f[k];
    if (isNoneish(v)) continue;
    const n = pyInt(v);
    if (n === null || !(String(n) in REMIND_OPTIONS)) throw new ApptError("提醒時間不正確");
    out[k] = n;
  }
  if (out.remind1 && out.remind1 === out.remind2) out.remind2 = null;
  return out;
}

export function checkKind(kind: string, caseId: number | null, person: string): void {
  if (kind === "review" && !caseId) throw new ApptError("複評請選擇個案");
  if (kind === "home" && !caseId) throw new ApptError("家訪請選擇個案");
  if (kind === "new" && !(person || caseId)) throw new ApptError("新案請填姓名");
  if (kind === "other" && !(person || caseId)) throw new ApptError("其他行程請填事由或選擇個案");
}

/** 每次提醒的送出時間與處理方式：keep＝沿用原本的送出紀錄、pending＝等待送出、skipped＝不送。 */
export type RemindCols = { remind1_at: string | null; remind2_at: string | null; r1: "keep" | "pending" | "skipped"; r2: "keep" | "pending" | "skipped" };

/** 時間與提前量都沒變就沿用原本的送出紀錄，變了就重來；設定當下已過送出時間的不送（立即通知已經涵蓋）。 */
export function remindCols(v: Clean, old: Appt | null = null): RemindCols {
  const cur = nowLocal();
  const out = {} as RemindCols;
  for (const [k, n] of [["remind1", "r1"], ["remind2", "r2"]] as const) {
    const at = remindTime(v.starts_at, v[k]);
    // 剛確認（原本不是「已確認」）也重算：申請時設的提醒若已過送出時間，不要在確認通知後又馬上提醒
    const same = old && old.status === "confirmed" && old[k] === v[k] && old.starts_at === v.starts_at;
    out[`${k}_at`] = at;
    out[n] = same ? "keep" : !at || at > cur ? "pending" : "skipped";
  }
  if (out.remind1_at && out.remind1_at === out.remind2_at) out.r2 = "skipped"; // 兩次算出同一時間只送一次
  return out;
}

// ---------------- 查詢 ----------------
const ts = (col: string) => `to_char(${col} AT TIME ZONE ${TW}, 'YYYY-MM-DD HH24:MI')`;
const iso = (col: string) => `to_char(${col} AT TIME ZONE ${TW}, 'YYYY-MM-DD"T"HH24:MI:SS')`;
const sent = (n: 1 | 2) => `CASE WHEN a.remind${n}_skipped THEN 'skipped' ELSE ${iso(`a.remind${n}_sent`)} END`;
/** app.appointments 的欄位，格式同舊系統 SQLite（時間是台灣時間字串）。 */
export const APPT_SELECT = `a.id::int AS id, a.case_id::int AS case_id, a.kind, a.person, ${ts("a.starts_at")} AS starts_at,
  a.duration, a.place, a.note, a.staff_note, a.status, a.created_by, a.staff_id::int AS staff_id, a.remind1, a.remind2,
  ${ts("a.remind1_at")} AS remind1_at, ${sent(1)} AS remind1_sent, ${ts("a.remind2_at")} AS remind2_at, ${sent(2)} AS remind2_sent,
  ${iso("a.created_at")} AS created_at, ${iso("a.updated_at")} AS updated_at,
  a.plan_sent_on::text AS plan_sent_on, a.plan_effective::text AS plan_effective, a.plan_late_reason`;
/** 台灣時間字串 → timestamptz 的 SQL。 */
const local = (p: string) => `(${p}::timestamp AT TIME ZONE ${TW})`;

export function apptRow(r: Appt): Appt {
  return {
    ...r,
    status_label: APPT_STATUS[r.status] ?? r.status,
    kind_label: APPT_KINDS[r.kind] ?? "",
    label: apptLabel(r.starts_at),
  };
}

export async function getAppt(db: Db, id: number): Promise<Appt | null> {
  const r = await db.query(`SELECT ${APPT_SELECT} FROM app.appointments a WHERE a.id = $1`, [id]);
  return r.rows[0] ? apptRow(r.rows[0]) : null;
}

/** 有連結個案：照個案的權限；沒有連結（新案還沒加好友、其他）：建立的人員（含代理）看得到。 */
export async function canAccessAppt(db: Db, s: Staff, a: Appt): Promise<boolean> {
  if (a.case_id) return canAccess(db, s, a.case_id);
  if (s.role === "admin") return true;
  const ids = await visibleOwnerIds(db, s);
  return ids === null || ids.includes(a.staff_id);
}

/** 行事曆：只列出看得到的（管理員全部；個管師是自己負責＋代理中的）。start／end 為 YYYY-MM-DD（end 不含）。 */
export async function listAppts(db: Db, s: Staff, start: string, end: string, caseId: number | null = null): Promise<Appt[]> {
  const ids = await visibleOwnerIds(db, s);
  const args: unknown[] = [start, end];
  const where = [`a.starts_at >= ${local("$1::date")}`, `a.starts_at < ${local("$2::date")}`];
  if (ids !== null) {
    args.push(ids);
    where.push(`(x.owner_id = ANY($${args.length}::bigint[]) OR (a.case_id IS NULL AND a.staff_id = ANY($${args.length}::bigint[])))`);
  }
  if (s.demo === 1) where.push("(a.case_id IS NULL OR x.demo = 1)"); // 展示帳號只看虛擬個案
  if (caseId) {
    args.push(caseId);
    where.push(`a.case_id = $${args.length}`);
  }
  const r = await db.query(
    `SELECT ${APPT_SELECT}, x.display_name AS case_name, x.alias AS case_alias, x.owner_id::int AS owner_id, x.followed,
            s.display_name AS staff_name
       FROM app.appointments a LEFT JOIN app.cases x ON x.id = a.case_id LEFT JOIN app.staff s ON s.id = a.staff_id
      WHERE ${where.join(" AND ")} ORDER BY a.starts_at, a.id LIMIT 2000`,
    args,
  );
  return r.rows.map(apptRow);
}

/** 和 [startsAt, startsAt+duration) 重疊的進行中行程：同一位負責人員（有個案看個案的負責人，否則看建立的人員）或同一個個案。 */
export async function findConflicts(
  db: Db,
  startsAt: string,
  duration: number,
  caseId: number | null,
  staffId: number | null,
  excludeId = 0,
): Promise<Appt[]> {
  let owner: number | null = null;
  if (caseId) {
    const r = await db.query<{ owner_id: number | null }>("SELECT owner_id::int AS owner_id FROM app.cases WHERE id = $1", [caseId]);
    owner = r.rows[0]?.owner_id ?? null;
  }
  const who = owner || staffId;
  const end = endOf(startsAt, duration);
  const day0 = fmt(ms(startsAt) - 86_400_000).slice(0, 10);
  const r = await db.query(
    `SELECT ${APPT_SELECT}, x.display_name AS case_name, x.alias AS case_alias, x.owner_id::int AS owner_id,
            s.display_name AS staff_name
       FROM app.appointments a LEFT JOIN app.cases x ON x.id = a.case_id
       LEFT JOIN app.staff s ON s.id = COALESCE(x.owner_id, a.staff_id)
      WHERE a.status = ANY($1::text[]) AND a.starts_at >= ${local("$2::date")} AND a.starts_at < ${local("$3")} AND a.id <> $4
      ORDER BY a.starts_at, a.id`,
    [ACTIVE_STATUS, day0, end, excludeId],
  );
  return r.rows
    .filter((x) => endOf(x.starts_at, x.duration) > startsAt)
    .filter((x) => {
      const sameCase = caseId && x.case_id === caseId;
      const sameStaff = who && (x.case_id && x.owner_id ? x.owner_id : x.staff_id) === who;
      return sameCase || sameStaff;
    })
    .map(apptRow);
}

/** 給前端顯示的衝突摘要；看不到的行程只顯示時間。 */
export function conflictBrief(a: Appt, visible: boolean): Record<string, unknown> {
  const when = `${a.label}～${endOf(a.starts_at, a.duration).slice(11)}`;
  if (!visible) return { id: a.id, when, name: "（其他行程）", kind: "", status: a.status_label };
  let name = a.case_alias || a.case_name || a.person || "";
  if (a.kind === "new" && a.person) name = a.person;
  return { id: a.id, when, name, kind: a.kind_label, status: a.status_label, staff: a.staff_name || "" };
}

export async function conflictBriefs(db: Db, s: Staff, e: ApptConflict): Promise<Record<string, unknown>[]> {
  const out = [];
  for (const a of e.conflicts) out.push(conflictBrief(a, await canAccessAppt(db, s, a)));
  return out;
}

// ---------------- 寫入 ----------------
const KEYS = ["starts_at", "duration", "place", "note", "staff_note", "status", "kind", "person", "remind1", "remind2"] as const;
export const pickKeys = (b: Record<string, unknown>) =>
  Object.fromEntries(KEYS.filter((k) => k in b).map((k) => [k, b[k]])) as Record<string, unknown>;

function sentSql(n: 1 | 2, how: RemindCols["r1"]): string {
  if (how === "keep") return `remind${n}_sent = remind${n}_sent, remind${n}_skipped = remind${n}_skipped`;
  return how === "skipped" ? `remind${n}_sent = now(), remind${n}_skipped = true` : `remind${n}_sent = NULL, remind${n}_skipped = false`;
}

function need<T>(v: T | undefined, msg: string): T {
  if (v === undefined) throw new ApptError(msg);
  return v;
}

/** 個管師新增（預設「已確認」）。和其他行程重疊時丟 ApptConflict，allowOverlap 才照樣建立。回傳新行程 id。 */
export async function createAppt(
  pool: pg.Pool,
  caseId: number | null,
  staffId: number,
  fields: Record<string, unknown>,
  allowOverlap: boolean,
): Promise<number> {
  const v = cleanAppt({ status: "confirmed", kind: "review", person: "", ...fields, staff_note: fields.staff_note ?? "" });
  const kind = need(v.kind, "類型不正確");
  const status = need(v.status, "狀態不正確");
  const person = need(v.person, "請填寫姓名");
  checkKind(kind, caseId, person);
  if (!caseId) v.remind1 = v.remind2 = null; // 沒有連結 LINE 好友就無法提醒
  const rc = remindCols(v);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    if (caseId && !(await c.query("SELECT 1 FROM app.cases WHERE id = $1", [caseId])).rowCount)
      throw new ApptError("找不到個案", 404);
    if (ACTIVE_STATUS.includes(status) && !allowOverlap) {
      const hits = await findConflicts(c, v.starts_at, v.duration, caseId, staffId);
      if (hits.length) throw new ApptConflict(hits);
    }
    const r = await c.query<{ id: number }>(
      `INSERT INTO app.appointments (case_id, kind, person, starts_at, duration, place, note, staff_note, status, remind1, remind2,
              remind1_at, remind2_at, remind1_sent, remind1_skipped, remind2_sent, remind2_skipped, created_by, staff_id)
       VALUES ($1, $2, $3, ${local("$4")}, $5, $6, $7, $8, $9, $10, $11, ${local("$12")}, ${local("$13")},
               ${rc.r1 === "skipped" ? "now(), true" : "NULL, false"}, ${rc.r2 === "skipped" ? "now(), true" : "NULL, false"},
               'staff', $14)
       RETURNING id::int AS id`,
      [caseId, kind, person, v.starts_at, v.duration, v.place, v.note, v.staff_note ?? "", status, v.remind1, v.remind2,
        rc.remind1_at, rc.remind2_at, staffId],
    );
    await c.query("COMMIT");
    return r.rows[0]!.id;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

/** 個管師修改。回傳 {old, new} 供通知個案用。時間、時長、個案或狀態有變且和其他行程重疊時丟 ApptConflict。 */
export async function updateAppt(
  pool: pg.Pool,
  old: Appt,
  staffId: number,
  fields: Record<string, unknown>,
  allowOverlap: boolean,
): Promise<{ old: Appt; new: Appt }> {
  let caseId: number | null = old.case_id;
  if (fields.case_id && !old.case_id) caseId = Number(fields.case_id); // 新案後來加了好友：可以補連結
  const merged = Object.fromEntries(KEYS.map((k) => [k, k in fields ? fields[k] : old[k]]));
  const v = cleanAppt(merged);
  const kind = need(v.kind, "類型不正確");
  const status = need(v.status, "狀態不正確");
  const person = need(v.person, "請填寫姓名");
  const staffNote = need(v.staff_note, "備註格式不正確");
  checkKind(kind, caseId, person);
  if (!caseId) v.remind1 = v.remind2 = null;
  const rc = remindCols(v, old);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    if (caseId && !(await c.query("SELECT 1 FROM app.cases WHERE id = $1", [caseId])).rowCount)
      throw new ApptError("找不到個案", 404);
    const changed =
      v.starts_at !== old.starts_at ||
      v.duration !== old.duration ||
      caseId !== old.case_id ||
      (status !== old.status && !ACTIVE_STATUS.includes(old.status)) ||
      (status === "confirmed" && old.status === "requested");
    if (ACTIVE_STATUS.includes(status) && changed && !allowOverlap) {
      const hits = await findConflicts(c, v.starts_at, v.duration, caseId, old.staff_id || staffId, old.id);
      if (hits.length) throw new ApptConflict(hits);
    }
    await c.query(
      `UPDATE app.appointments SET case_id = $1, kind = $2, person = $3, starts_at = ${local("$4")}, duration = $5, place = $6,
              note = $7, staff_note = $8, status = $9, remind1 = $10, remind2 = $11,
              remind1_at = ${local("$12")}, remind2_at = ${local("$13")}, ${sentSql(1, rc.r1)}, ${sentSql(2, rc.r2)},
              staff_id = COALESCE(staff_id, $14), updated_at = now()
        WHERE id = $15`,
      [caseId, kind, person, v.starts_at, v.duration, v.place, v.note, staffNote, status, v.remind1, v.remind2,
        rc.remind1_at, rc.remind2_at, staffId, old.id],
    );
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
  return { old, new: (await getAppt(pool, old.id))! };
}

/** 刪除行程（整筆移除，提醒也不會再送）；回傳刪除前的資料供稽核紀錄。 */
export async function deleteAppt(db: Db, id: number): Promise<Appt> {
  const a = await getAppt(db, id);
  if (!a) throw new ApptError("找不到行程", 404);
  await db.query("DELETE FROM app.appointments WHERE id = $1", [id]);
  return a;
}

/** 比較修改前後，決定要送哪一種卡片（安排／確認／改時間／取消）；不需要通知回傳空字串（同舊 appt_notify.notice_kind）。 */
export function noticeKind(old: Appt | null, nw: Appt): string {
  if (!nw.case_id) return "";
  const linkedNow = old !== null && !old.case_id; // 新案剛連結 LINE 好友，視同新安排
  if (nw.status === "cancelled") return old !== null && old.status !== "cancelled" && !linkedNow ? "cancelled" : "";
  if (nw.status !== "confirmed") return "";
  if (old === null || linkedNow) return "created";
  if (old.status !== "confirmed" && old.starts_at === nw.starts_at && old.place === nw.place) return "confirmed";
  if (old.starts_at !== nw.starts_at || old.place !== nw.place || old.status !== "confirmed") return "updated";
  return "";
}

// ---------------- 月曆的國定假日／補班日（設定畫面屬 ⑦；預設清單在 core，這裡快取 10 分鐘） ----------------
export type DayMaps = { holidays: Record<string, string>; makeup_days: Record<string, string> };
let dayCache: { at: number; v: DayMaps } | null = null;
export async function calendarDays(core: CoreClient): Promise<DayMaps> {
  if (dayCache && Date.now() - dayCache.at < 600_000) return dayCache.v;
  const v = await core.call<DayMaps>("/internal/calendar/days");
  dayCache = { at: Date.now(), v };
  return v;
}
export function clearDayCache(): void {
  dayCache = null;
}

/** 「YYYY-MM-DD」（月日可不補零，同 Python strptime）→ 補零後的字串；格式不對回 null。strict＝同 date.fromisoformat。 */
export function parseDay(s: string, strict = false): string | null {
  const m = (strict ? /^(\d{4})-(\d{2})-(\d{2})$/ : /^(\d{4})-(\d{1,2})-(\d{1,2})$/).exec(s);
  if (!m) return null;
  const d = `${m[1]}-${pad(+m[2]!)}-${pad(+m[3]!)}`;
  return fmt(ms(`${d} 00:00`)).slice(0, 10) === d ? d : null;
}
export const dayDiff = (a: string, b: string) => (ms(`${b} 00:00`) - ms(`${a} 00:00`)) / 86_400_000;
