/** 📋 今日待辦（新功能，docs/13）：期限倒數清單＋延後處理。
 *
 * 清單直接用 alertItems()（行事曆期限、儀表板、每日推播共用的同一套計算），這裡只做：
 * 依「延後處理」分出延後中的、每位個案只留最急的一件（其餘算 more）、算各等級件數。
 * 另外加上個管師自己新增的「自訂待辦」（app.todos，依期限排進同樣的等級；不會被收成「還有 N 件」）。 */
import { AppError } from "../errors.js";
import type { Staff } from "../auth.js";
import { canAccess, cut } from "../routes/cases.js";
import { pyStrip } from "../plans/clean.js";
import { alertItems } from "./alerts.js";
import { addDays, dueLevel, isoDate } from "./days.js";
import { canAccessFlow, getFlow } from "./flows.js";
import { CALL_RESULTS, workOverview, type Row, type WorkCtx } from "./work.js";

export const SNOOZE_MAX_DAYS = 60;
export const TODO_TITLE_LEN = 100;
const RANK: Record<string, number> = { overdue: 0, urgent: 1, warn: 2 };
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** 同 alertItems 的排序：等級 → 期限 → 個案名稱。 */
export const byUrgency = (a: Row, b: Row) =>
  RANK[a.level]! - RANK[b.level]! || cmp(a.deadline || "0000", b.deadline || "0000") || cmp(a.case_name || "", b.case_name || "");
export const SNOOZE_REASON_LEN = 100;
export const KIND_LABEL: Record<string, string> = { phone: "本月電訪", home: "半年家訪", plan: "照顧計畫送出", keyin: "AA02 登打", flow: "流程待辦" };

/** 今日待辦（新功能）的錯誤：後台、手機都照 status。 */
export class TodayError extends AppError {
  constructor(msg: string, status: 400 | 404 = 400) {
    super(msg, status, status);
  }
}

/** 一件事的識別：電訪、家訪以「個案＋月份」為準（換月自動失效）；其他以 AA02 電訪、行程、流程的 id 為準。 */
export function itemKey(x: Row, month: string): string {
  if (x.kind === "phone" || x.kind === "home") return `${x.kind}:${x.case_id}:${month}`;
  if (x.kind === "plan") return `plan:${x.appt_id}`;
  if (x.kind === "keyin") return `keyin:${x.call_id}`;
  return `flow:${x.flow_id}`;
}
const snoozeKey = (r: Row) => (r.kind === "phone" || r.kind === "home" ? `${r.kind}:${r.case_id}:${r.period}` : `${r.kind}:${r.ref_id}`);

/** 目前有效的延後（今天還沒到延後的日期）：key → 延後資料。 */
export async function activeSnoozes(ctx: WorkCtx): Promise<Map<string, Row>> {
  const r = await ctx.db.query(
    `SELECT z.id::int AS id, z.case_id::int AS case_id, z.kind, z.ref_id::int AS ref_id, z.period,
            to_char(z.until_on, 'YYYY-MM-DD') AS until_on, z.reason, z.staff_id::int AS staff_id, s.display_name AS staff_name,
            to_char(z.created_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD HH24:MI') AS created_at
       FROM app.work_snooze z JOIN app.staff s ON s.id = z.staff_id
      WHERE NOT z.cancelled AND z.until_on > $1::date ORDER BY z.id`,
    [ctx.today],
  );
  const out = new Map<string, Row>();
  for (const x of r.rows) {
    if ((x.kind === "phone" || x.kind === "home") && x.period !== ctx.today.slice(0, 7)) continue; // 換月失效
    out.set(snoozeKey(x), x);
  }
  return out;
}

/** 每日推播用：拿掉延後中的事項（期限本身不變）。 */
export async function dropSnoozed(ctx: WorkCtx, items: Row[]): Promise<Row[]> {
  const z = await activeSnoozes(ctx);
  if (!z.size) return items;
  const m = ctx.today.slice(0, 7);
  return items.filter((x) => !z.has(itemKey(x, m)));
}

/** 自訂待辦（還沒完成的）→ 和 alertItems 同樣格式的清單。ownerId＝null 是全機構（不含展示帳號與虛擬人員）。 */
export async function todoItems(ctx: WorkCtx, ownerId: number | null, levels = ["warn", "urgent", "overdue"]): Promise<Row[]> {
  const r = await ctx.db.query(
    `SELECT t.id::int AS todo_id, t.staff_id::int AS owner_id, s.display_name AS owner_name, t.case_id::int AS case_id,
            COALESCE(NULLIF(x.alias, ''), x.display_name, '') AS case_name, t.title, to_char(t.due_on, 'YYYY-MM-DD') AS due_on
       FROM app.todos t JOIN app.staff s ON s.id = t.staff_id LEFT JOIN app.cases x ON x.id = t.case_id
      WHERE t.done_at IS NULL AND ${ownerId === null ? "COALESCE(s.demo, 0) = 0" : "t.staff_id = $1"}
      ORDER BY t.due_on, t.id`,
    ownerId === null ? [] : [ownerId],
  );
  const out: Row[] = [];
  for (const t of r.rows) {
    const [left, level] = dueLevel(t.due_on, ctx.today, ctx.hs, ctx.p.urgent_left);
    if (!levels.includes(level)) continue;
    out.push({
      kind: "todo",
      todo_id: t.todo_id,
      owner_id: t.owner_id,
      owner_name: t.owner_name,
      case_id: t.case_id,
      case_name: t.case_name || "（自訂待辦）",
      label: t.title,
      deadline: t.due_on,
      left: level === "overdue" ? 0 : left,
      level,
      text: "",
    });
  }
  return out;
}

/** scope：mine＝自己的（管理員預設）；all＝全機構（管理員）。個管師一律是自己負責＋代理中的。 */
export async function todayPayload(ctx: WorkCtx, s: Staff, scope: "mine" | "all"): Promise<Row> {
  const admin = s.role === "admin" && s.demo !== 1;
  const ownerId = admin && scope === "mine" ? s.id : null;
  const ov = await workOverview(ctx, s, "", ownerId);
  const includeDemo = s.demo === 1 || !(admin && scope === "all"); // 全機構不列虛擬個案（同儀表板、推播）
  const all = await alertItems(ctx, s, { ownerId, refs: true, ov, includeDemo });
  const demoCases = includeDemo
    ? new Set<number>()
    : new Set<number>((await ctx.db.query("SELECT id::int AS id FROM app.cases WHERE demo = 1")).rows.map((r) => r.id));
  const z = await activeSnoozes(ctx);
  const m = ctx.today.slice(0, 7);
  const live: Row[] = [];
  const snoozed: Row[] = [];
  for (const x of all) {
    const k = itemKey(x, m);
    const hit = z.get(k);
    if (hit) snoozed.push({ ...x, key: k, snooze: hit });
    else live.push({ ...x, key: k });
  }
  // 自訂待辦：自己的（管理員看全機構時是所有人的）；展示帳號只看自己的
  for (const t of await todoItems(ctx, admin && scope === "all" ? null : s.id)) live.push({ ...t, key: `todo:${t.todo_id}` });
  live.sort(byUrgency);
  // 每位個案只留最急的一件；其他的放 others，畫面上收成「還有 N 件」。自訂待辦每筆都單獨顯示
  const firsts = new Map<string, Row>();
  const items: Row[] = [];
  for (const x of live) {
    const g = x.kind === "todo" ? `t${x.todo_id}` : x.case_id ? `c${x.case_id}` : `f${x.flow_id}`;
    const head = firsts.get(g);
    if (head) head.others.push(x);
    else {
      const it = { ...x, others: [] as Row[] };
      firsts.set(g, it);
      items.push(it);
    }
  }
  const busy = new Set<number>([...live, ...snoozed].map((x) => x.case_id).filter(Boolean));
  const count = (lv: string) => live.filter((x) => x.level === lv).length;
  return {
    today: ctx.today,
    scope: ownerId === null && admin ? "all" : "mine",
    counts: {
      overdue: count("overdue"),
      urgent: count("urgent"),
      warn: count("warn"),
      snoozed: snoozed.length,
      ok_cases: (ov.cases as Row[]).filter((c) => !busy.has(c.id) && !demoCases.has(c.id)).length,
    },
    items,
    snoozed,
    max_days: SNOOZE_MAX_DAYS,
    call_results: CALL_RESULTS,
    params: { keyin_days: ctx.p.keyin_days, plan_days: ctx.p.plan_days },
  };
}

/** 延後一件事。回傳 [新的延後 id, 個案 id, 稽核說明]。 */
export async function snooze(ctx: WorkCtx, s: Staff, b: Row): Promise<[number, number | null, string]> {
  const kind = String(b.kind ?? "");
  if (!KIND_LABEL[kind]) throw new TodayError("不明的事項");
  const until = isoDate(b.until_on ?? "");
  if (!until || until <= ctx.today || until > addDays(ctx.today, SNOOZE_MAX_DAYS))
    throw new TodayError(`延後日期要在明天到 ${SNOOZE_MAX_DAYS} 天內`);
  const reason = cut(pyStrip(String(b.reason ?? "")).replace(/\s+/g, " "), SNOOZE_REASON_LEN);
  if (!reason) throw new TodayError("請寫延後的原因");
  const ref = b.ref_id === undefined || b.ref_id === null || b.ref_id === "" ? null : Number(b.ref_id);
  let caseId: number | null = null;
  let refId: number | null = null;
  let period: string | null = null;
  const NONE = "找不到這件事或沒有權限";
  if (kind === "phone" || kind === "home") {
    caseId = Number(b.case_id);
    if (!Number.isInteger(caseId) || !(await canAccess(ctx.db, s, caseId))) throw new TodayError(NONE, 404);
    period = ctx.today.slice(0, 7);
  } else if (ref === null || !Number.isInteger(ref)) {
    throw new TodayError(NONE, 404);
  } else if (kind === "flow") {
    const f = await getFlow(ctx, ref);
    if (!f || !(await canAccessFlow(ctx.db, s, f))) throw new TodayError(NONE, 404);
    caseId = f.case_id ?? null;
    refId = ref;
  } else {
    const sql = kind === "plan" ? "SELECT case_id::int AS case_id FROM app.appointments WHERE id = $1" : "SELECT case_id::int AS case_id FROM app.calls WHERE id = $1";
    const row = (await ctx.db.query<{ case_id: number | null }>(sql, [ref])).rows[0];
    if (!row?.case_id || !(await canAccess(ctx.db, s, row.case_id))) throw new TodayError(NONE, 404);
    caseId = row.case_id;
    refId = ref;
  }
  // 同一件事只留一筆有效的延後
  await ctx.db.query(
    `UPDATE app.work_snooze SET cancelled = true
      WHERE NOT cancelled AND kind = $1 AND ${refId === null ? "case_id = $2 AND period = $3" : "ref_id = $2"}`,
    refId === null ? [kind, caseId, period] : [kind, refId],
  );
  const id = (
    await ctx.db.query<{ id: number }>(
      `INSERT INTO app.work_snooze (case_id, kind, ref_id, period, until_on, reason, staff_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id::int AS id`,
      [caseId, kind, refId, period, until, reason, s.id],
    )
  ).rows[0]!.id;
  return [id, caseId, `${KIND_LABEL[kind]} 延到 ${until}：${reason}`];
}

/** 取消延後。回傳 [個案 id, 稽核說明]。 */
export async function unsnooze(ctx: WorkCtx, s: Staff, raw: unknown): Promise<[number | null, string]> {
  const id = Number(raw);
  const r = Number.isInteger(id)
    ? (await ctx.db.query("SELECT case_id::int AS case_id, kind, ref_id::int AS ref_id, until_on FROM app.work_snooze WHERE id = $1 AND NOT cancelled", [id])).rows[0]
    : null;
  if (!r) throw new TodayError("找不到這筆延後", 404);
  let ok: boolean;
  if (r.case_id) ok = await canAccess(ctx.db, s, r.case_id);
  else {
    const f = r.kind === "flow" ? await getFlow(ctx, r.ref_id) : null;
    ok = !!f && (await canAccessFlow(ctx.db, s, f));
  }
  if (!ok) throw new TodayError("找不到這筆延後", 404);
  await ctx.db.query("UPDATE app.work_snooze SET cancelled = true WHERE id = $1", [id]);
  return [r.case_id ?? null, `${KIND_LABEL[r.kind] ?? r.kind} #${id}`];
}

// ---------------- 自訂待辦（新增、編輯、完成、刪除） ----------------
async function cleanTodo(ctx: WorkCtx, s: Staff, b: Row): Promise<{ title: string; due: string; caseId: number | null }> {
  const title = cut(pyStrip(String(b.title ?? "")).replace(/\s+/g, " "), TODO_TITLE_LEN);
  if (!title) throw new TodayError("請輸入待辦事項");
  const due = isoDate(b.due_on ?? "");
  if (!due) throw new TodayError("請選擇期限");
  if (due < addDays(ctx.today, -365) || due > addDays(ctx.today, 365)) throw new TodayError("期限要在前後一年內");
  let caseId: number | null = null;
  if (b.case_id !== undefined && b.case_id !== null && b.case_id !== "" && b.case_id !== 0) {
    caseId = Number(b.case_id);
    if (!Number.isInteger(caseId) || !(await canAccess(ctx.db, s, caseId))) throw new TodayError("找不到個案或沒有權限", 404);
  }
  return { title, due, caseId };
}

/** 本人的待辦才能改（管理員也可以改別人的）。 */
async function ownTodo(ctx: WorkCtx, s: Staff, raw: unknown): Promise<Row> {
  const id = Number(raw);
  const r = Number.isInteger(id)
    ? (await ctx.db.query("SELECT id::int AS id, staff_id::int AS staff_id, case_id::int AS case_id, title FROM app.todos WHERE id = $1", [id]))
        .rows[0]
    : null;
  const admin = s.role === "admin" && s.demo !== 1;
  if (!r || (r.staff_id !== s.id && !admin)) throw new TodayError("找不到這筆待辦", 404);
  return r;
}

export async function createTodo(ctx: WorkCtx, s: Staff, b: Row): Promise<[number, number | null, string]> {
  const v = await cleanTodo(ctx, s, b);
  const id = (
    await ctx.db.query<{ id: number }>(
      "INSERT INTO app.todos (staff_id, case_id, title, due_on) VALUES ($1, $2, $3, $4) RETURNING id::int AS id",
      [s.id, v.caseId, v.title, v.due],
    )
  ).rows[0]!.id;
  return [id, v.caseId, `#${id} 期限 ${v.due}`];
}

export async function updateTodo(ctx: WorkCtx, s: Staff, raw: unknown, b: Row): Promise<[number | null, string]> {
  const t = await ownTodo(ctx, s, raw);
  const v = await cleanTodo(ctx, s, b);
  await ctx.db.query("UPDATE app.todos SET title = $1, due_on = $2, case_id = $3, updated_at = now() WHERE id = $4", [v.title, v.due, v.caseId, t.id]);
  return [v.caseId, `#${t.id} 期限 ${v.due}`];
}

export async function doneTodo(ctx: WorkCtx, s: Staff, raw: unknown, done: boolean): Promise<[number | null, string]> {
  const t = await ownTodo(ctx, s, raw);
  await ctx.db.query(`UPDATE app.todos SET done_at = ${done ? "now()" : "NULL"}, updated_at = now() WHERE id = $1`, [t.id]);
  return [t.case_id, `#${t.id}${done ? "" : "（取消完成）"}`];
}

export async function deleteTodo(ctx: WorkCtx, s: Staff, raw: unknown): Promise<[number | null, string]> {
  const t = await ownTodo(ctx, s, raw);
  await ctx.db.query("DELETE FROM app.todos WHERE id = $1", [t.id]);
  return [t.case_id, `#${t.id}`];
}
