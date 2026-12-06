/** 流程待辦：新案、出院準備、派案 B單位、計畫異動通知、事件。
 *
 * 移植自舊專案 crm_store.py「流程待辦」一節（FLOW_KINDS、EVENT_*、flow_status、_auto_done_new_case、can_access_flow、
 * list_flows、create_flow、update_flow、flow_case_choices、flows_payload），規則與錯誤訊息不變：
 *  ・新案：收到派案日隔天起 3 個工作日內完成家訪並送出照顧計畫（派案日之後有家訪且送出計畫＝自動完成）。
 *  ・出院準備：實際出院日隔天起 3 個日曆日內完成；期限內有假日要更早預警；每次電話通知都記一筆。
 *  ・派案 B單位／計畫異動通知：照專核定（簽核）日隔天起 5 個工作日內；每項服務各自勾選，全部勾完＝完成。
 *  ・事件：沒有明確時限，處理完勾選完成。 */
import type { Staff } from "../auth.js";
import { canAccess, cut, visibleOwnerIds } from "../routes/cases.js";
import { addDays, addWorkdays, calLevel, daysBetween, daysText, dueLevel, isWorkday, isoDate } from "./days.js";
import { HOME_SQL, local, WorkError, type Db, type Row, type WorkCtx } from "./work.js";

export const FLOW_KINDS: Record<string, string> = {
  new_case: "新案",
  discharge: "出院準備",
  refer_b: "派案 B單位",
  plan_change: "計畫異動通知",
  event: "事件",
};
export const EVENT_TYPES: Record<string, string> = {
  condition: "狀況改變（需通報複評）",
  move_once: "搬遷（一次性）",
  move_rotate: "搬遷（輪住）",
  special: "特殊案況（家暴／高風險家庭／緊急安置）",
};
const EVENT_HINTS: Record<string, string> = {
  condition: "請主動通報照管中心啟動複評。",
  move_once: "原居住地 A單位於搬遷當月執行 AA01；新居住地 A單位得重新執行 AA01；建議照管中心提前複評。",
  move_rotate: "輪住：不能申報 AA01，改申報 AA02（每月）。",
  special: "請立即電話聯繫通報單位，再補正式通報。",
};

const TW = "'Asia/Taipei'";
const ts = (col: string) => `to_char(${col} AT TIME ZONE ${TW}, 'YYYY-MM-DD HH24:MI')`;
const iso = (col: string) => `to_char(${col} AT TIME ZONE ${TW}, 'YYYY-MM-DD"T"HH24:MI:SS')`;
const FLOW_SELECT = `f.id::int AS id, f.kind, f.case_id::int AS case_id, f.person, f.staff_id::int AS staff_id, f.start_on::text AS start_on,
  f.data, f.note, f.done_on::text AS done_on, f.late_reason, f.cancelled::int AS cancelled, f.created_by::int AS created_by,
  ${iso("f.created_at")} AS created_at, ${iso("f.updated_at")} AS updated_at`;
const LOG_SELECT = `l.id::int AS id, l.flow_id::int AS flow_id, l.staff_id::int AS staff_id, ${ts("l.at")} AS at, l.who,
  l.planned_on::text AS planned_on, l.text, ${iso("l.created_at")} AS created_at`;
const strip = (v: unknown) => String(v ?? "").replace(/^\s+|\s+$/gu, "");
const md = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;

/** 一筆流程的期限、剩餘天數、等級與提示文字。autoDone：新案自動完成的送出日（呼叫端先查好）。 */
export function flowStatus(ctx: WorkCtx, f: Row, autoDone: string | null): Row {
  const { today, hs, p } = ctx;
  const data: Row = f.data && typeof f.data === "object" ? f.data : {};
  f.data = data;
  f.kind_label = FLOW_KINDS[f.kind] ?? f.kind;
  const st: Row = { deadline: null, left: null, level: null, hint: "", auto_done: null };
  let done: string | null = f.done_on || null;
  if (f.kind === "new_case" && !done && autoDone) done = st.auto_done = autoDone;
  if (f.kind === "new_case" && f.start_on) {
    const dl = addWorkdays(f.start_on, p.new_case_days, hs);
    st.deadline = dl;
    if (!done) {
      [st.left, st.level] = dueLevel(dl, today, hs, p.urgent_left);
      st.hint = `派案日隔天起 ${p.new_case_days} 個工作日內完成家訪並送出照顧計畫（建議提早 1 天完成，保留處理突發狀況的彈性）`;
    }
  } else if (f.kind === "discharge") {
    const actual = (data.actual_on as string | null | undefined) || null;
    const planned = (data.planned_on as string | null | undefined) || null;
    const offsFrom = (d0: string) =>
      Array.from({ length: p.discharge_days }, (_, i) => addDays(d0, i + 1)).filter((d) => !isWorkday(d, hs));
    if (actual) {
      const dl = addDays(actual, p.discharge_days);
      st.deadline = dl;
      if (!done) {
        [st.left, st.level] = calLevel(dl, today, p.urgent_left);
        const offs = offsFrom(actual);
        st.hint = `實際出院日隔天起 ${p.discharge_days} 天內（不分假日）完成訪視、照顧計畫與服務連結`;
        if (offs.length && st.level === "warn") {
          st.level = "urgent";
          st.hint += `；期限內有假日（${daysText(offs)}），請提前安排`;
        }
      }
    } else if (!done) {
      if (planned) {
        const offs = offsFrom(planned);
        if (today > planned) [st.level, st.hint] = ["urgent", `預定 ${md(planned)} 出院已過，請打電話確認是否已出院、實際出院日`];
        else if (daysBetween(today, planned) <= 3) {
          st.level = offs.length ? "urgent" : "warn";
          st.hint =
            `預定 ${md(planned)} 出院，請先準備` +
            (offs.length ? `；出院後 ${p.discharge_days} 天內有假日（${daysText(offs)}），要更提前安排` : "");
        } else [st.level, st.hint] = ["warn", `預定 ${md(planned)} 出院（病情可能變化，日期改了請再記一筆通知）`];
      } else [st.level, st.hint] = ["warn", "還沒有預定出院日，醫院通知後請記錄"];
    }
  } else if (f.kind === "refer_b" || f.kind === "plan_change") {
    const items: Row[] = Array.isArray(data.items) ? data.items : [];
    if (f.start_on) {
      const dl = addWorkdays(f.start_on, p.refer_days, hs);
      st.deadline = dl;
      if (items.length && items.every((i) => i.done_on) && !done)
        done = st.auto_done = items.map((i) => i.done_on as string).reduce((a, b) => (b > a ? b : a));
      if (!done) {
        [st.left, st.level] = dueLevel(dl, today, hs, p.urgent_left);
        const todo = items.filter((i) => !i.done_on).map((i) => i.name);
        st.hint =
          (f.kind === "refer_b" ? "照專核定日" : "照專簽核異動日") +
          `隔天起 ${p.refer_days} 個工作日內` +
          (f.kind === "refer_b" ? "派案給 B單位" : "通知 B單位或個案") +
          (todo.length ? `；還沒完成：${todo.join("、")}` : "");
      }
    }
  } else if (f.kind === "event") {
    const t = data.type as string;
    f.kind_label = EVENT_TYPES[t] ?? "事件";
    if (!done) {
      st.level = t === "special" ? "urgent" : "warn";
      st.hint = EVENT_HINTS[t] ?? "";
    }
  }
  st.done = done;
  f.status = st;
  return f;
}

/** 補上 logs 與狀態（一次查完所有流程的通知紀錄與新案的自動完成）。 */
async function decorate(ctx: WorkCtx, rows: Row[]): Promise<Row[]> {
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.id);
  const logs = await ctx.db.query(`SELECT ${LOG_SELECT} FROM app.flow_logs l WHERE l.flow_id = ANY($1::bigint[]) ORDER BY l.at DESC, l.id DESC`, [ids]);
  const byFlow = new Map<number, Row[]>();
  for (const l of logs.rows) {
    if (!byFlow.has(l.flow_id)) byFlow.set(l.flow_id, []);
    byFlow.get(l.flow_id)!.push(l);
  }
  // 新案：派案日之後同一位個案有家訪（含新案到府、複評）且已送出照顧計畫＝完成
  const nc = rows.filter((r) => r.kind === "new_case" && !r.done_on && r.case_id && r.start_on);
  const sent = new Map<number, { day: string; sent: string }[]>();
  if (nc.length) {
    const q = await ctx.db.query(
      `SELECT a.case_id::int AS case_id, to_char(a.starts_at AT TIME ZONE ${TW}, 'YYYY-MM-DD') AS day, a.plan_sent_on::text AS sent
         FROM app.appointments a WHERE a.case_id = ANY($1::bigint[]) AND ${HOME_SQL} AND a.status = 'done'
          AND a.plan_sent_on IS NOT NULL ORDER BY a.starts_at, a.id`,
      [[...new Set(nc.map((r) => r.case_id))]],
    );
    for (const a of q.rows) {
      if (!sent.has(a.case_id)) sent.set(a.case_id, []);
      sent.get(a.case_id)!.push(a);
    }
  }
  return rows.map((r) => {
    r.logs = byFlow.get(r.id) ?? [];
    const auto =
      r.kind === "new_case" && !r.done_on && r.case_id && r.start_on
        ? ((sent.get(r.case_id) ?? []).find((a) => a.day >= r.start_on)?.sent ?? null)
        : null;
    return flowStatus(ctx, r, auto);
  });
}

export async function getFlow(ctx: WorkCtx, id: number): Promise<Row | null> {
  const r = (await ctx.db.query(`SELECT ${FLOW_SELECT} FROM app.flows f WHERE f.id = $1`, [id])).rows[0];
  return r ? (await decorate(ctx, [r]))[0]! : null;
}

export async function canAccessFlow(db: Db, s: Staff, f: Row): Promise<boolean> {
  if (f.case_id) return canAccess(db, s, f.case_id);
  const ids = await visibleOwnerIds(db, s);
  return ids === null || ids.includes(f.staff_id);
}

/** 看得到的流程：有個案的照個案權限；還沒有個案（新案還沒加 LINE）的照負責人員。 */
export async function listFlows(
  ctx: WorkCtx,
  s: Staff,
  o: { caseId?: number | null; includeDone?: boolean; ownerId?: number | null } = {},
): Promise<Row[]> {
  const ids = await visibleOwnerIds(ctx.db, s);
  const where = ["NOT f.cancelled"];
  const args: unknown[] = [];
  if (o.caseId) {
    args.push(o.caseId);
    where.push(`f.case_id = $${args.length}`);
  }
  if (ids !== null) {
    args.push(ids);
    const n = args.length;
    where.push(`((f.case_id IS NOT NULL AND x.owner_id = ANY($${n}::bigint[])) OR (f.case_id IS NULL AND f.staff_id = ANY($${n}::bigint[])))`);
  }
  if (s.demo === 1) where.push("(f.case_id IS NULL OR x.demo = 1)"); // 展示帳號只看虛擬個案
  if (o.ownerId) {
    args.push(o.ownerId);
    where.push(`COALESCE(x.owner_id, f.staff_id) = $${args.length}`);
  }
  const rows = (
    await ctx.db.query(
      `SELECT ${FLOW_SELECT}, x.display_name AS case_name, x.alias AS case_alias, COALESCE(x.owner_id, f.staff_id)::int AS owner_id,
              st.display_name AS owner_name
         FROM app.flows f LEFT JOIN app.cases x ON x.id = f.case_id LEFT JOIN app.staff st ON st.id = COALESCE(x.owner_id, f.staff_id)
        WHERE ${where.join(" AND ")} ORDER BY f.created_at DESC, f.id DESC LIMIT 500`,
      args,
    )
  ).rows;
  let out = await decorate(ctx, rows);
  if (!o.includeDone) out = out.filter((f) => !f.status.done);
  const rank: Record<string, number> = { overdue: 0, urgent: 1, warn: 2 };
  const key = (f: Row): [number, string, number] => [rank[f.status.level] ?? 3, f.status.deadline || "9999", f.id];
  out.sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    return x[0] - y[0] || (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0) || x[2] - y[2];
  });
  return out;
}

/** 新增流程時可以選的個案（看得到、還是好友的）。 */
export async function flowCaseChoices(db: Db, s: Staff): Promise<Row[]> {
  const ids = await visibleOwnerIds(db, s);
  const r = await db.query(
    `SELECT id::int AS id, display_name, alias, owner_id::int AS owner_id FROM app.cases WHERE (followed OR line_user_id IS NULL) -- 未加 LINE 的個案（照管名冊）也要追蹤
      ${ids === null ? "" : "AND owner_id = ANY($1::bigint[])"} ${s.demo === 1 ? "AND demo = 1" : ""} ORDER BY alias COLLATE "C", display_name COLLATE "C", id`,
    ids === null ? [] : [ids],
  );
  return r.rows;
}

export async function flowsPayload(ctx: WorkCtx, s: Staff, o: { caseId?: number | null; includeDone?: boolean; ownerId?: number | null } = {}) {
  return { flows: await listFlows(ctx, s, o), kinds: FLOW_KINDS, event_types: EVENT_TYPES, cases: await flowCaseChoices(ctx.db, s) };
}

/** _d：空值＝null（必填就丟錯）；格式不對丟錯。 */
function d(x: unknown, label: string, required = false): string | null {
  if (!x) {
    if (required) throw new WorkError(`請填寫${label}`);
    return null;
  }
  const v = isoDate(x);
  if (!v) throw new WorkError(`${label}格式不正確`);
  return v;
}
function toInt(v: unknown, msg: string): number {
  const n = typeof v === "number" ? Math.trunc(v) : /^\s*[+-]?\d+\s*$/.test(String(v)) ? parseInt(String(v), 10) : NaN;
  if (!Number.isFinite(n)) throw new WorkError(msg);
  return n;
}

export async function createFlow(ctx: WorkCtx, s: Staff, b: Row): Promise<Row> {
  const kind = String(b.kind || "");
  if (!(kind in FLOW_KINDS)) throw new WorkError("請選擇流程類型");
  const caseId = b.case_id ? toInt(b.case_id, "個案不正確") : null;
  const person = cut(strip(b.person || ""), 30);
  if (caseId && !(await canAccess(ctx.db, s, caseId))) throw new WorkError("沒有這位個案的權限", 403);
  if (!caseId && !(kind === "new_case" && person))
    throw new WorkError("請選擇個案" + (kind === "new_case" ? "（還沒加 LINE 的新案可以只填姓名）" : ""));
  const data: Row = {};
  let start: string | null = null;
  if (kind === "new_case") start = d(b.start_on, "收到派案日", true);
  else if (kind === "discharge") {
    data.planned_on = d(b.planned_on, "預定出院日");
    data.actual_on = d(b.actual_on, "實際出院日");
    data.hospital = cut(strip(b.hospital || ""), 40);
  } else if (kind === "refer_b" || kind === "plan_change") {
    start = d(b.start_on, kind === "refer_b" ? "照專核定日" : "照專簽核異動日", true);
    const names: string[] = (Array.isArray(b.items) ? b.items : []).map((x: unknown) => cut(strip(x), 30)).filter(Boolean);
    if (!names.length)
      throw new WorkError("請至少填一項要" + (kind === "refer_b" ? "派案的服務" : "通知的內容（例如：居服 B單位、個案家屬）"));
    data.items = names.slice(0, 15).map((n: string) => ({ name: n, done_on: null }));
  } else if (kind === "event") {
    if (!(b.type in EVENT_TYPES)) throw new WorkError("請選擇事件類型");
    data.type = b.type;
    start = d(b.start_on, "發生日期") || ctx.today;
  }
  if (start && start > addDays(ctx.today, 1)) throw new WorkError("日期不能是未來");
  let owner = s.id;
  if (caseId) {
    const r = await ctx.db.query<{ owner_id: number | null }>("SELECT owner_id::int AS owner_id FROM app.cases WHERE id = $1", [caseId]);
    owner = r.rows[0]?.owner_id || s.id;
  }
  const ins = await ctx.db.query<{ id: number }>(
    `INSERT INTO app.flows (kind, case_id, person, staff_id, start_on, data, note, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id::int AS id`,
    [kind, caseId, person, owner, start, JSON.stringify(data), cut(strip(b.note || ""), 500), s.id],
  );
  const fid = ins.rows[0]!.id;
  if (kind === "discharge" && data.planned_on)
    await ctx.db.query(
      `INSERT INTO app.flow_logs (flow_id, staff_id, at, who, planned_on, text) VALUES ($1, $2, ${local("$3")}, $4, $5, $6)`,
      [fid, s.id, ctx.now, data.hospital ?? "", data.planned_on, "建立時記錄的預定出院日"],
    );
  return (await getFlow(ctx, fid))!;
}

const AT = /^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2})$/;
function parseAt(s: string): string | null {
  const m = AT.exec(s);
  if (!m) return null;
  const p2 = (x: string) => x.padStart(2, "0");
  const day = isoDate(`${m[1]}-${p2(m[2]!)}-${p2(m[3]!)}`);
  if (!day || +m[4]! > 23 || +m[5]! > 59) return null;
  return `${day} ${p2(m[4]!)}:${p2(m[5]!)}`;
}

/** 動作：log（電話通知）、actual（實際出院日）、item（勾選一項）、add_item、done、undo、cancel、edit。 */
export async function updateFlow(ctx: WorkCtx, s: Staff, id: number, b: Row): Promise<Row> {
  const act = b.action;
  const r = (await ctx.db.query(`SELECT ${FLOW_SELECT} FROM app.flows f WHERE f.id = $1`, [id])).rows[0];
  if (!r) throw new WorkError("找不到這筆流程", 404);
  const data: Row = r.data && typeof r.data === "object" ? r.data : {};
  const sets: Row = {};
  if (act === "log") {
    const at = parseAt(cut(String(b.at || ctx.now).replace(/T/g, " "), 16));
    if (!at) throw new WorkError("通知時間格式不正確");
    const planned = d(b.planned_on, "預定出院日");
    const text = cut(strip(b.text || ""), 300);
    if (!planned && !text) throw new WorkError("請填預定出院日或通知內容");
    await ctx.db.query(
      `INSERT INTO app.flow_logs (flow_id, staff_id, at, who, planned_on, text) VALUES ($1, $2, ${local("$3")}, $4, $5, $6)`,
      [id, s.id, at, cut(strip(b.who || ""), 40), planned, text],
    );
    if (planned) data.planned_on = planned;
  } else if (act === "actual") {
    data.actual_on = d(b.actual_on, "實際出院日");
    if (data.actual_on && data.actual_on > ctx.today) throw new WorkError("實際出院日不能是未來（還沒出院請記在「預定出院日」）");
  } else if (act === "item") {
    const i = b.index === undefined ? -1 : toInt(b.index, "找不到這一項");
    const items: Row[] = Array.isArray(data.items) ? data.items : [];
    if (!(i >= 0 && i < items.length)) throw new WorkError("找不到這一項");
    items[i]!.done_on = d(b.done_on, "日期");
  } else if (act === "add_item") {
    const n = cut(strip(b.name || ""), 30);
    if (!n) throw new WorkError("請填項目名稱");
    if (!Array.isArray(data.items)) data.items = [];
    data.items.push({ name: n, done_on: null });
  } else if (act === "done") {
    const d0 = d(b.done_on, "完成日期") || ctx.today;
    if (d0 > ctx.today) throw new WorkError("完成日期不能是未來");
    sets.done_on = d0;
    sets.late_reason = cut(strip(b.late_reason || ""), 500) || null;
    if (b.note) sets.note = (r.note ? r.note + "\n" : "") + cut(strip(b.note), 500);
  } else if (act === "undo") {
    sets.done_on = null;
    sets.late_reason = null;
  } else if (act === "cancel") {
    sets.cancelled = true;
  } else if (act === "edit") {
    if ("start_on" in b) sets.start_on = d(b.start_on, "日期", ["new_case", "refer_b", "plan_change"].includes(r.kind));
    if ("note" in b) sets.note = cut(strip(b.note || ""), 500);
    if ("case_id" in b && b.case_id) {
      const cid = toInt(b.case_id, "個案不正確");
      if (!(await canAccess(ctx.db, s, cid))) throw new WorkError("沒有這位個案的權限", 403);
      sets.case_id = cid;
    }
  } else throw new WorkError("不認得的動作");
  sets.data = JSON.stringify(data);
  const keys = Object.keys(sets);
  await ctx.db.query(
    `UPDATE app.flows SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")}, updated_at = now() WHERE id = $${keys.length + 1}`,
    [...keys.map((k) => sets[k]), id],
  );
  return (await getFlow(ctx, id))!;
}
