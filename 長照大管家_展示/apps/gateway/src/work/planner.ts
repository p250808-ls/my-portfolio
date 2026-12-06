/** 📋 今日待辦的另外兩種畫面（新功能，docs/14）：
 *  ・個案 × 週時間軸：每位個案接下來 8 週，各件事「可以做的時間窗」
 *  ・週行事曆＋每日容量條：每天已排的時間（行程＋電訪）占可用時間的比例，右邊是還沒約時間的家訪與複評
 *
 * 不新增期限規則：時間窗直接從本月工作（caseWork）與 alertItems 的結果往後推，期限本身不變；只讀，不寫資料。 */
import type { Staff } from "../auth.js";
import { RULES, toTuples } from "../rules.js";
import { visibleOwnerIds } from "../routes/cases.js";
import { alertItems } from "./alerts.js";
import { addDays, addMonths, isoDate, isWorkday, monthEnd, monthFirst, weekday } from "./days.js";
import { activeSnoozes, byUrgency, itemKey, SNOOZE_MAX_DAYS } from "./today.js";
import { CALL_RESULTS, local, workOverview, type Row, type WorkCtx } from "./work.js";

export const TIMELINE_WEEKS = 8;
/** 週行事曆的容量設定（app.settings 的 capacity；不放進「期限與預警」，那組參數有新舊比對）。 */
export const CAPACITY_PARAMS: Record<string, [number, number, number, string]> = toTuples(RULES.capacity_params);
export interface Capacity {
  day_minutes: number;
  call_minutes: number;
}
export function capacityOf(raw: unknown): Capacity {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const [k, [d, lo, hi]] of Object.entries(CAPACITY_PARAMS)) {
    const n = Number(v[k]);
    out[k] = Number.isInteger(n) && n >= lo && n <= hi ? n : d;
  }
  return out as unknown as Capacity;
}

const RANK: Record<string, number> = { overdue: 0, urgent: 1, warn: 2 };
const rankOf = (lv: string | null | undefined) => (lv ? (RANK[lv] ?? 3) : 3);
const maxS = (a: string, b: string) => (a > b ? a : b);
const minS = (a: string, b: string) => (a < b ? a : b);
/** 這一天所在那週的週一。 */
export const mondayOf = (d: string) => addDays(d, -weekday(d));

/** 範圍：管理員 owner＝""（自己）／"all"（全機構）／人員 id；個管師一律自己（含代理）；展示帳號看全部虛擬個案。 */
function ownerOf(s: Staff, owner: string, allowAll: boolean): number | null | "bad" {
  const admin = s.role === "admin" && s.demo !== 1;
  if (s.demo === 1) return s.viewing ? s.id : null; // 展示帳號選看某位虛擬個管師時，照那位個管師
  if (!admin) return s.id;
  if (!owner) return s.id;
  if (owner === "all") return allowAll ? null : "bad";
  return /^\d+$/.test(owner) ? Number(owner) : "bad";
}

// ---------------- 個案 × 週時間軸 ----------------
export interface Bar extends Row {
  kind: "phone" | "home" | "review" | "plan" | "keyin" | "flow";
  start: string;
  end: string;
  /** overdue／urgent／warn；還沒到預警的未來時間窗是 null */
  level: string | null;
  label: string;
  booked_on?: string | null;
  /** 今日待辦清單上對應的那一筆（有的話，畫面可以直接處理或延後） */
  item?: Row | null;
  snooze?: Row | null;
}

export async function timelinePayload(ctx: WorkCtx, s: Staff, o: { from?: string; owner?: string; weeks?: number } = {}): Promise<Row> {
  const weeks = Math.min(Math.max(Math.trunc(o.weeks ?? TIMELINE_WEEKS), 1), 12);
  const start = mondayOf(isoDate(o.from ?? "") ?? ctx.today);
  const end = addDays(start, weeks * 7 - 1);
  const ownerId = ownerOf(s, o.owner ?? "", true);
  const admin = s.role === "admin" && s.demo !== 1;
  const base = {
    today: ctx.today,
    start,
    end,
    weeks,
    scope: o.owner === "all" && admin ? "all" : "mine",
    call_results: CALL_RESULTS, // 點色塊直接處理（同今日待辦的按鈕）
    max_days: SNOOZE_MAX_DAYS,
  };
  if (ownerId === "bad") return { ...base, rows: [], week_totals: [] };
  const ov = await workOverview(ctx, s, "", ownerId);
  const includeDemo = s.demo === 1 || ownerId !== null;
  const items = await alertItems(ctx, s, { ownerId, refs: true, ov, includeDemo });
  const z = await activeSnoozes(ctx);
  const month = ctx.today.slice(0, 7);
  const demoCases = new Set<number>((await ctx.db.query("SELECT id::int AS id FROM app.cases WHERE demo = 1")).rows.map((r) => r.id));
  const byCase = new Map<number, Row[]>();
  for (const x of items) {
    if (!x.case_id) continue;
    if (!byCase.has(x.case_id)) byCase.set(x.case_id, []);
    byCase.get(x.case_id)!.push({ ...x, key: itemKey(x, month) });
  }

  const rows: Row[] = [];
  for (const c of ov.cases as Row[]) {
    if (!includeDemo && demoCases.has(c.id)) continue;
    const w = c.work;
    const its = byCase.get(c.id) ?? [];
    const bars: Bar[] = [];
    const push = (b: Bar) => {
      const s0 = maxS(b.start, start);
      const e0 = minS(b.end, end);
      if (s0 > e0) return;
      const snooze = b.item ? (z.get(b.item.key) ?? null) : null;
      bars.push({ ...b, start: s0, end: e0, snooze });
    };
    const find = (kind: string, f: (x: Row) => boolean = () => true) => its.find((x) => x.kind === kind && f(x)) ?? null;

    // 家訪：應訪月份整月；逾期＝從應訪月份到今天（紅）；複評期間改畫複評
    let homeMonth: string | null = null;
    const h = w.home;
    if (h.due && h.status !== "review_wait" && h.status !== "nodata") {
      homeMonth = h.due;
      const it = find("home");
      const m0 = `${h.due}-01`;
      if (h.status === "overdue") push({ kind: "home", start: m0, end: ctx.today, level: "overdue", label: it?.label ?? "半年家訪逾期", item: it });
      else
        push({
          kind: "home",
          start: m0,
          end: monthEnd(m0),
          level: it?.level ?? null,
          label: it?.label ?? (h.status === "booked" ? "半年家訪・已約" : "半年家訪"),
          booked_on: h.status === "booked" && h.booked ? String(h.booked.starts_at).slice(0, 10) : null,
          item: it,
        });
    }
    // 複評：到期月份前 1 個月起～到期月份底；超過一個月還沒通知＝紅
    const rv = w.review;
    if (rv && rv.due) {
      const m0 = addMonths(`${rv.due}-01`, -1);
      const e0 = monthEnd(`${rv.due}-01`);
      if (rv.status === "long") push({ kind: "review", start: m0, end: ctx.today, level: "overdue", label: "計畫複評・等待照專通知較久" });
      else
        push({
          kind: "review",
          start: m0,
          end: e0,
          level: null,
          label: rv.status === "booked" ? "計畫複評・已約" : rv.status === "later" ? "計畫複評" : "計畫複評・等待照專通知",
          booked_on: rv.status === "booked" && rv.booked ? String(rv.booked.starts_at).slice(0, 10) : null,
        });
    }
    // 每月電訪：每月整月；本月已完成／家訪免電訪／已約家訪的不畫；未來家訪那個月免電訪
    for (let m = monthFirst(start); m <= end; m = addMonths(m, 1)) {
      const ym = m.slice(0, 7);
      if (ym < month) continue;
      if (ym === month) {
        if (w.phone.status !== "todo") continue;
        const it = find("phone");
        push({ kind: "phone", start: m, end: monthEnd(m), level: it?.level ?? w.phone.level ?? null, label: it?.label ?? "每月電訪", item: it });
      } else {
        if (ym === homeMonth) continue;
        push({ kind: "phone", start: m, end: monthEnd(m), level: null, label: "每月電訪" });
      }
    }
    // 照顧計畫送出、AA02 登打、流程：事件發生日～期限；逾期＝期限～今天（紅）
    for (const it of its) {
      if (it.kind !== "plan" && it.kind !== "keyin" && it.kind !== "flow") continue;
      const dl = it.deadline as string | null;
      const from =
        it.kind === "plan" && w.plan ? w.plan.visit_on : it.kind === "keyin" ? (w.keyin.find((k: Row) => k.call_id === it.call_id)?.called_at ?? "").slice(0, 10) : "";
      if (it.level === "overdue") push({ kind: it.kind, start: dl ?? from ?? ctx.today, end: ctx.today, level: "overdue", label: it.label, item: it });
      else push({ kind: it.kind, start: minS(from || ctx.today, ctx.today), end: dl ?? ctx.today, level: it.level, label: it.label, item: it });
    }
    if (!bars.length) continue;
    bars.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
    const live = bars.filter((b) => !b.snooze);
    const worst = live.reduce((m, b) => Math.min(m, rankOf(b.level)), 3);
    rows.push({
      case_id: c.id,
      case_name: c.alias || c.display_name,
      owner_name: c.owner_name || "",
      level: ["overdue", "urgent", "warn"][worst] ?? null,
      bars,
    });
  }
  rows.sort((a, b) => rankOf(a.level) - rankOf(b.level)); // 同等級維持原本的名稱順序（sort 是穩定的）
  const week_totals = Array.from({ length: weeks }, (_, i) => {
    const w0 = addDays(start, i * 7);
    const w1 = addDays(w0, 6);
    let n = 0;
    for (const r of rows) for (const b of r.bars as Bar[]) if (!b.snooze && b.start <= w1 && b.end >= w0) n += 1;
    return n;
  });
  return { ...base, rows, week_totals };
}

// ---------------- 週行事曆＋每日容量條 ----------------
export async function weekPayload(ctx: WorkCtx, s: Staff, o: { start?: string; owner?: string } = {}): Promise<Row> {
  const start = mondayOf(isoDate(o.start ?? "") ?? ctx.today);
  const end = addDays(start, 6);
  const cap = capacityOf(ctx.settings.capacity);
  const ownerId = ownerOf(s, o.owner ?? "", false);
  const base = { today: ctx.today, start, end, capacity: cap };
  if (ownerId === "bad") return { ...base, days: [], pending: [] };
  // 誰的時間：一般是一個人；展示帳號是全部虛擬人員
  const owners = ownerId === null ? ((await visibleOwnerIds(ctx.db, s)) ?? []) : [ownerId];
  const ap = await ctx.db.query(
    `SELECT a.id::int AS id, a.case_id::int AS case_id, a.kind, a.person, a.place, a.status, a.duration,
            to_char(a.starts_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD HH24:MI') AS starts_at,
            COALESCE(NULLIF(x.alias, ''), x.display_name, '') AS case_name
       FROM app.appointments a LEFT JOIN app.cases x ON x.id = a.case_id
      WHERE a.status <> 'cancelled' AND COALESCE(x.owner_id, a.staff_id) = ANY($1::bigint[])${s.demo === 1 ? " AND (x.id IS NULL OR x.demo = 1)" : ""}
        AND a.starts_at >= ${local("$2::date")} AND a.starts_at < ${local("$3::date")}
      ORDER BY a.starts_at, a.id`,
    [owners, start, addDays(end, 1)],
  );
  const calls = await ctx.db.query(
    `SELECT to_char(c.called_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD') AS day, count(*)::int AS n
       FROM app.calls c WHERE c.staff_id = ANY($1::bigint[])
        AND c.called_at >= ${local("$2::date")} AND c.called_at < ${local("$3::date")}
      GROUP BY 1`,
    [owners, start, addDays(end, 1)],
  );
  const callN = new Map<string, number>(calls.rows.map((r) => [r.day, r.n]));
  const holidays = new Set(ctx.settings.holidays ?? []);
  const days: Row[] = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(start, i);
    const list = ap.rows.filter((a) => a.starts_at.slice(0, 10) === d);
    const n = callN.get(d) ?? 0;
    const minutes = list.reduce((t, a) => t + (a.duration || 0), 0) + n * cap.call_minutes;
    const work = isWorkday(d, ctx.hs);
    days.push({
      date: d,
      workday: work,
      holiday: holidays.has(d),
      appointments: list,
      calls: n,
      minutes,
      pct: work ? Math.round((minutes * 100) / cap.day_minutes) : null,
    });
  }

  // 待排入：本月該家訪還沒約的（含逾期）、下個月要家訪的、複評等待中的；依急迫排序
  const ov = await workOverview(ctx, s, "", ownerId);
  const items = await alertItems(ctx, s, { ownerId, refs: true, ov });
  const z = await activeSnoozes(ctx);
  const month = ctx.today.slice(0, 7);
  const next = addMonths(`${month}-01`, 1).slice(0, 7);
  const pending: Row[] = [];
  for (const c of ov.cases as Row[]) {
    const w = c.work;
    const name = c.alias || c.display_name;
    const row = { case_id: c.id, case_name: name, owner_name: c.owner_name || "" };
    const h = w.home;
    if (h.status === "due" || h.status === "overdue") {
      const it = items.find((x) => x.kind === "home" && x.case_id === c.id);
      if (it && z.has(itemKey(it, month))) continue;
      pending.push({ ...row, kind: "home", label: it?.label ?? "半年家訪", level: it?.level ?? "warn", deadline: monthEnd(ctx.today) });
    } else if (h.status === "later" && h.due === next) {
      pending.push({ ...row, kind: "home", label: `半年家訪（${+next.slice(5, 7)} 月應訪）`, level: null, deadline: monthEnd(`${next}-01`) });
    }
    if (w.review && (w.review.status === "waiting" || w.review.status === "long")) {
      pending.push({
        ...row,
        kind: "review",
        label: w.review.status === "long" ? "計畫複評・等待照專通知較久" : "計畫複評・等待照專通知",
        level: w.review.status === "long" ? "overdue" : null,
        deadline: monthEnd(`${w.review.due}-01`),
      });
    }
  }
  pending.sort((a, b) => rankOf(a.level) - rankOf(b.level) || byUrgency({ ...a, level: "warn" }, { ...b, level: "warn" }));
  return { ...base, days, pending };
}
