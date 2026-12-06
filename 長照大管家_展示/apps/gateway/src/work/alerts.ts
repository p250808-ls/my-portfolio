/** 有期限的工作清單（行事曆期限、儀表板、每日推播共用）、逾期紀錄、管理員儀表板、每日 LINE 推播文字。
 *
 * 移植自舊專案 crm_store.py「第三階段」一節（alert_items、deadline_items、overdue_records、OVERDUE_KINDS、dashboard、
 * claim_push、push_due、_push_line、build_push_messages），規則與文字不變。 */
import type { Staff } from "../auth.js";
import { cut, visibleOwnerIds } from "../routes/cases.js";
import { episodesOf, openInMonth } from "../routes/caseClosure.js";
import { addDays, addMonths, addWorkdays, daysBetween, isWorkday, monthEnd, monthFirst, paramsDetail } from "./days.js";
import { listFlows } from "./flows.js";
import { caseWork, HOME_SQL, local, unassignedCases, workOverview, type Row, type WorkCtx } from "./work.js";
import { byUrgency, dropSnoozed, todoItems } from "./today.js";

const TW = "'Asia/Taipei'";
const ts = (col: string) => `to_char(${col} AT TIME ZONE ${TW}, 'YYYY-MM-DD HH24:MI')`;
const RANK: Record<string, number> = { overdue: 0, urgent: 1, warn: 2 };
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const mdSlash = (s: string) => s.replace(/-/g, "/"); // "11-20" → "11/20"

/** 所有「有期限的工作」：電訪、家訪、照顧計畫、AA02 登打、流程待辦。
 * 每筆：owner_id、owner_name、case_id、case_name、kind、label、deadline、left、level、text（流程另有 flow_id）。 */
export async function alertItems(
  ctx: WorkCtx,
  s: Staff,
  o: {
    ownerId?: number | null;
    levels?: string[];
    includeDemo?: boolean;
    /** 今日待辦用：附上動作要用的 id（照顧計畫 appt_id、AA02 call_id）。預設不附，輸出和舊系統逐筆相同 */
    refs?: boolean;
    /** 已經算好的本月工作（同一個 owner）；不給就自己算 */
    ov?: Row;
  } = {},
): Promise<Row[]> {
  const levels = o.levels ?? ["warn", "urgent", "overdue"];
  const includeDemo = o.includeDemo ?? true;
  const ov = o.ov ?? (await workOverview(ctx, s, "", o.ownerId ?? null));
  const me = monthEnd(ctx.today);
  const names = new Map<number, string>(
    (await ctx.db.query("SELECT id::int AS id, display_name FROM app.staff")).rows.map((r) => [r.id, r.display_name]),
  );
  const demoCases = new Set<number>((await ctx.db.query("SELECT id::int AS id FROM app.cases WHERE demo = 1")).rows.map((r) => r.id));
  // 結案個案的流程待辦不列入預警（新系統新增，2026-11-28；電訪、家訪等已在 workOverview 排除）
  const closedCases = new Set<number>(
    (await ctx.db.query("SELECT id::int AS id FROM app.cases WHERE closed_at IS NOT NULL")).rows.map((r) => r.id),
  );
  const out: Row[] = [];
  const add = (row: Row, kind: string, label: string, deadline: string | null, left: number | null, level: string, text = "") => {
    if (!levels.includes(level)) return;
    if (!includeDemo && demoCases.has(row.case_id)) return;
    out.push({ ...row, kind, label, deadline, left, level, text });
  };
  for (const r of ov.cases as Row[]) {
    const w = r.work;
    const base = {
      owner_id: r.owner_id,
      owner_name: r.owner_name || names.get(r.owner_id) || "",
      case_id: r.id,
      case_name: r.alias || r.display_name,
    };
    if (w.phone.level) add(base, "phone", "本月電訪（AA02）未完成", me, null, w.phone.level);
    if (w.home.level) {
      const h = w.home;
      add(
        base,
        "home",
        h.status === "overdue" ? `半年家訪逾期（${+h.due.slice(5, 7)} 月應訪）・還沒約` : "半年家訪" + (h.note ? "・" + h.note : "・本月還沒約"),
        h.status !== "overdue" ? me : null,
        null,
        h.level,
      );
    }
    if (w.plan) {
      const p = w.plan;
      add(o.refs ? { ...base, appt_id: p.appt_id } : base, "plan", `照顧計畫送出（${p.kind_label} ${mdSlash(p.visit_on.slice(5))}）`, p.deadline, p.left, p.level);
    }
    for (const k of w.keyin)
      add(o.refs ? { ...base, call_id: k.call_id } : base, "keyin", `AA02 登打照管系統（${mdSlash(k.called_at.slice(5, 10))} 電訪）`, k.deadline, k.left, k.level);
  }
  for (const f of await listFlows(ctx, s, { ownerId: o.ownerId ?? null })) {
    const st = f.status;
    if (!st.level) continue;
    if (f.case_id && closedCases.has(f.case_id)) continue;
    const dl = st.deadline || (f.kind === "discharge" ? (f.data.planned_on ?? null) : null);
    add(
      {
        owner_id: f.owner_id,
        owner_name: f.owner_name || "",
        case_id: f.case_id,
        case_name: f.case_id ? f.case_alias || f.case_name : `${f.person}（未連結個案）`,
        flow_id: f.id,
      },
      "flow",
      f.kind_label + (dl && !st.deadline ? "（預定出院）" : ""),
      dl,
      st.left,
      st.level,
      st.hint,
    );
  }
  out.sort((a, b) => RANK[a.level]! - RANK[b.level]! || cmp(a.deadline || "0000", b.deadline || "0000") || cmp(a.case_name || "", b.case_name || ""));
  return out;
}

/** 行事曆：期限落在 [start, end] 的工作（含倒數中）；每月電訪／家訪的月底期限不放（太多）。 */
export async function deadlineItems(ctx: WorkCtx, s: Staff, start: string, end: string): Promise<Row[]> {
  return (await alertItems(ctx, s)).filter((x) => x.deadline && start <= x.deadline && x.deadline <= end && x.kind !== "phone" && x.kind !== "home");
}

export const OVERDUE_KINDS: Record<string, string> = { plan: "照顧計畫送出", keyin: "AA02 登打", phone: "每月電訪", home: "半年家訪", flow: "流程待辦" };

/** 逾期紀錄（評鑑、主管機關要求說明用）：期限落在 [start, end]、完成日晚於期限（或到今天還沒完成且已過期限）的工作。 */
export async function overdueRecords(ctx: WorkCtx, s: Staff, start: string, end: string, ownerId: number | null = null): Promise<Row[]> {
  const { db, today, hs, p } = ctx;
  const ids = await visibleOwnerIds(db, s);
  const where = ["x.owner_id IS NOT NULL"];
  const args: unknown[] = [];
  if (ids !== null) {
    args.push(ids);
    where.push(`x.owner_id = ANY($${args.length}::bigint[])`);
  }
  if (s.demo === 1) where.push("x.demo = 1"); // 展示帳號只看虛擬個案
  if (ownerId) {
    args.push(ownerId);
    where.push(`x.owner_id = $${args.length}`);
  }
  const cases = new Map<number, Row>(
    (
      await db.query(
        `SELECT x.id::int AS id, x.display_name, x.alias, x.owner_id::int AS owner_id, s.display_name AS owner_name
           FROM app.cases x LEFT JOIN app.staff s ON s.id = x.owner_id WHERE ${where.join(" AND ")} ORDER BY x.id`,
        args,
      )
    ).rows.map((r) => [r.id, r]),
  );
  if (!cases.size) return [];
  const cids = [...cases.keys()];
  const recs: Row[] = [];
  const rec = (cid: number, kind: string, label: string, deadline: string, done: string | null, reason = "") => {
    const cs = cases.get(cid)!;
    recs.push({
      case_id: cid,
      case_name: cs.alias || cs.display_name,
      owner_id: cs.owner_id,
      owner_name: cs.owner_name || "",
      kind,
      label,
      deadline,
      done_on: done,
      late_days: daysBetween(deadline, done || today),
      reason: reason || "",
    });
  };
  const lo = addDays(start, -20);
  // 照顧計畫：家訪／複評後 N 個工作日
  const visits = await db.query(
    `SELECT a.id, a.case_id::int AS case_id, ${ts("a.starts_at")} AS starts_at, a.plan_sent_on::text AS plan_sent_on, a.plan_late_reason
       FROM app.appointments a WHERE a.case_id = ANY($1::bigint[]) AND ${HOME_SQL} AND a.status = 'done'
        AND a.starts_at >= ${local("$2::date")} ORDER BY a.id`,
    [cids, lo],
  );
  for (const r of visits.rows) {
    const dl = addWorkdays(r.starts_at.slice(0, 10), p.plan_days, hs);
    if (!(start <= dl && dl <= end)) continue;
    if ((r.plan_sent_on && r.plan_sent_on > dl) || (!r.plan_sent_on && today > dl))
      rec(r.case_id, "plan", `照顧計畫送出（${mdSlash(r.starts_at.slice(5, 10))} 訪視）`, dl, r.plan_sent_on, r.plan_late_reason || "");
  }
  // AA02 登打
  const calls = await db.query(
    `SELECT c.case_id::int AS case_id, ${ts("c.called_at")} AS called_at, c.keyed_on::text AS keyed_on, c.keyin_late_reason
       FROM app.calls c WHERE c.case_id = ANY($1::bigint[]) AND c.result = 'done' AND c.called_at >= ${local("$2::date")} ORDER BY c.id`,
    [cids, lo],
  );
  for (const r of calls.rows) {
    const dl = addWorkdays(r.called_at.slice(0, 10), p.keyin_days, hs);
    if (!(start <= dl && dl <= end)) continue;
    if ((r.keyed_on && r.keyed_on > dl) || (!r.keyed_on && today > dl))
      rec(r.case_id, "keyin", `AA02 登打（${mdSlash(r.called_at.slice(5, 10))} 電訪）`, dl, r.keyed_on, r.keyin_late_reason || "");
  }
  // 每月電訪、半年家訪：過去的月份；每位個案從「第一筆電訪紀錄」的月份才開始算（系統上線前的月份不算逾期）
  const first = new Map<number, string>(
    (
      await db.query(
        `SELECT case_id::int AS case_id, ${ts("MIN(called_at)")} AS first FROM app.calls WHERE case_id = ANY($1::bigint[]) GROUP BY case_id`,
        [cids],
      )
    ).rows.map((r) => [r.case_id, r.first.slice(0, 7)]),
  );
  const eps = await episodesOf(db, cids); // 結案、重新開案（新系統新增）：只算開案期間的月份
  for (let m = monthFirst(start); m <= end && m < monthFirst(today); m = addMonths(m, 1)) {
    const w = await caseWork(ctx, cids, m.slice(0, 7));
    const mend = monthEnd(m);
    for (const cid of cids) {
      const x = w[cid]!;
      const f0 = first.get(cid);
      if (f0 === undefined || f0 > m.slice(0, 7)) continue;
      if (!openInMonth(eps.get(cid) ?? [], m.slice(0, 7))) continue;
      if (x.phone.status === "todo") rec(cid, "phone", `${+m.slice(5, 7)} 月電訪未完成`, mend, null);
      if ((x.home.status === "due" || x.home.status === "booked") && x.home.due === m.slice(0, 7))
        rec(cid, "home", `${+m.slice(5, 7)} 月應家訪未完成`, mend, null);
    }
  }
  // 流程待辦（有個案、有期限的）
  for (const f of await listFlows(ctx, s, { includeDone: true, ownerId })) {
    const st = f.status;
    if (!st.deadline || !f.case_id || !cases.has(f.case_id)) continue;
    const dl = st.deadline as string;
    if (!(start <= dl && dl <= end)) continue;
    const done = st.done as string | null;
    if ((done && done > dl) || (!done && today > dl)) rec(f.case_id, "flow", f.kind_label, dl, done, f.late_reason || "");
  }
  recs.sort((a, b) => cmp(a.owner_name, b.owner_name) || cmp(a.deadline, b.deadline));
  return recs;
}

/** Python round()：四捨六入五成雙。 */
export function pyRound(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (Math.abs(d - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1;
  return Math.round(x);
}

/** 管理員儀表板：每位個管師的工作進度、全機構紅色預警清單、逾期統計（本月／近 3 個月）。 */
export async function dashboard(ctx: WorkCtx, s: Staff, rng: "month" | "3m"): Promise<Row> {
  const { today } = ctx;
  const start = rng === "month" ? monthFirst(today) : addMonths(monthFirst(today), -2);
  const end = rng === "month" ? today : monthEnd(today);
  const people = (
    await ctx.db.query(
      `SELECT s.id::int AS id, s.display_name, s.demo FROM app.staff s
        WHERE s.active AND EXISTS (SELECT 1 FROM app.cases x WHERE x.owner_id = s.id)
        ORDER BY s.demo, s.display_name COLLATE "C", s.id`,
    )
  ).rows;
  const KEYS = ["cases", "alert_urgent", "alert_overdue", "phone_done", "phone_todo", "home_due", "home_done", "home_todo", "plan_pending",
    "keyin_pending", "review_wait", "flows_open", "flows_urgent"];
  const rows: Row[] = [];
  for (const p of people) {
    const sm = (await workOverview(ctx, s, "", p.id)).summary;
    const n = Math.max(sm.cases, 1);
    rows.push({
      id: p.id,
      name: p.display_name,
      demo: p.demo,
      ...Object.fromEntries(KEYS.map((k) => [k, sm[k] ?? 0])),
      phone_rate: pyRound((sm.phone_done * 100) / n),
      home_rate: sm.home_due ? pyRound((sm.home_done * 100) / Math.max(sm.home_due, 1)) : null,
    });
  }
  const alerts = await alertItems(ctx, s, { levels: ["urgent", "overdue"] });
  const recs = await overdueRecords(ctx, s, start, end);
  const zero = () => Object.fromEntries(Object.keys(OVERDUE_KINDS).map((k) => [k, 0])) as Record<string, number>;
  const by = new Map<number, Record<string, number>>();
  for (const r of recs) {
    if (!by.has(r.owner_id)) by.set(r.owner_id, zero());
    const b = by.get(r.owner_id)!;
    b[r.kind] = (b[r.kind] ?? 0) + 1;
  }
  for (const r of rows) {
    r.overdue = by.get(r.id) ?? zero();
    r.overdue_total = Object.values(r.overdue as Record<string, number>).reduce((a, b) => a + b, 0);
    r.overdue_rate = pyRound((r.overdue_total * 100) / Math.max(r.cases, 1));
  }
  return { range: rng, start, end, staff: rows, alerts, overdue: recs, overdue_kinds: OVERDUE_KINDS, params: paramsDetail(ctx.settings) };
}

// ---------------- 每日 LINE 推播：每個工作日早上，把紅色預警傳給負責個管師；管理員收到全機構的 ----------------
export const PUSH_WINDOW_MIN = 120; // 推播時間後 2 小時內才補送（部署或重開機時不會在下午突然送出）

/** 現在（台灣時間「YYYY-MM-DD HH:MM」）是不是該送今天的推播。 */
export function pushDue(ctx: WorkCtx): boolean {
  const { settings, now } = ctx;
  if (!settings.push_enabled || !isWorkday(now.slice(0, 10), ctx.hs)) return false;
  const [hh, mm] = String(settings.push_time || "08:30").split(":").map((x) => parseInt(x, 10));
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return false;
  const start = hh! * 60 + mm!;
  const t = +now.slice(11, 13) * 60 + +now.slice(14, 16);
  return start <= t && t < start + PUSH_WINDOW_MIN;
}

/** 一天只送一次。 */
export async function claimPush(ctx: WorkCtx): Promise<boolean> {
  const r = await ctx.db.query("INSERT INTO app.push_log (day, sent_at) VALUES ($1, now()) ON CONFLICT (day) DO NOTHING", [ctx.today]);
  return r.rowCount === 1;
}

/** 推播內容（2026-11-30 起 core 畫成 LINE 字卡；文字版由同一份資料組出來，給預覽與字卡的替代文字用）。 */
/** info：tail 只是資訊、不是期限（未指派個案的加入日），字卡用灰字。 */
export type PushItem = { name: string; what: string; tail: string; overdue: boolean; info?: boolean };
/** title 空白＝不顯示區塊標題（個管師自己的清單）。 */
export type PushSection = { title: string; note: string; items: PushItem[]; more: string };
export type PushCard = { date: string; lead: string; sections: PushSection[]; foot: string };
export type PushMessage = { staff_id: number; text: string; card: PushCard };

const md = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;

function alertItem(x: Row): PushItem {
  const when = x.level === "overdue" ? "已逾期" : x.left ? `剩 ${x.left} 天` : "";
  const dl = x.deadline ? `期限 ${md(x.deadline)}` : "";
  return { name: x.case_name, what: x.label, tail: [when, dl].filter(Boolean).join("，"), overdue: x.level === "overdue" };
}

function freeItem(x: Row): PushItem {
  const tail = [x.created_at ? `${md(x.created_at)} 加入` : "", x.unread ? `未讀 ${x.unread} 則` : ""].filter(Boolean).join("，");
  return { name: x.alias || x.display_name || `#${x.id}`, what: "", tail, overdue: false, info: true };
}

function section(title: string, note: string, xs: PushItem[], max: number, unit: string): PushSection {
  return { title, note, items: xs.slice(0, max), more: xs.length > max ? `…另 ${xs.length - max} ${unit}` : "" };
}

const itemLine = (i: PushItem) => `・${i.name}` + (i.what ? `｜${i.what}` : "") + (i.tail ? `（${i.tail}）` : "");

/** 文字版（同 2026-11-30 以前的推播文字）。 */
export function cardText(c: PushCard): string {
  const lines = [`⏰ 工作預警（${c.date}）`, ...(c.lead ? [c.lead] : [])];
  for (const s of c.sections) {
    if (s.title) lines.push(`\n【${s.title}】${s.note}`);
    lines.push(...s.items.map(itemLine), ...(s.more ? [s.more] : []));
  }
  lines.push(`\n${c.foot}`);
  return cut(lines.join("\n"), 4900);
}

/** 個管師收自己個案的紅色預警；管理員收全機構（依個管師分組，每人最多 8 件），另附未指派負責人員的個案。不含虛擬個案。 */
export async function buildPushMessages(ctx: WorkCtx): Promise<PushMessage[]> {
  const people = (
    await ctx.db.query(
      `SELECT s.id::int AS id, s.display_name, s.role, s.demo FROM app.staff s JOIN app.cases x ON x.id = s.line_case_id
        WHERE s.active AND COALESCE(s.demo, 0) = 0 ORDER BY s.id`,
    )
  ).rows as Staff[];
  const date = md(ctx.today);
  const foot = "詳細內容請看後台或圖文選單「行事曆 → 本月工作」。";
  const out: PushMessage[] = [];
  const red = ["urgent", "overdue"];
  let free: Row[] | null = null; // 未指派的個案（有管理員才查，查一次）
  for (const p of people) {
    let lead = "";
    const sections: PushSection[] = [];
    if (p.role === "admin") {
      // 延後中的事項不推播（今日待辦的「延後處理」；期限本身與儀表板照算）
      const items = (
        await dropSnoozed(ctx, await alertItems(ctx, p, { levels: red, includeDemo: false, refs: true }))
      ).concat(await todoItems(ctx, null, red)); // 自訂待辦的紅色也推（2026-11-27 使用者決定）
      items.sort(byUrgency);
      free ??= await unassignedCases(ctx.db, { includeDemo: false });
      if (!items.length && !free.length) continue;
      if (items.length) {
        const groups = new Map<string, Row[]>();
        for (const x of items) {
          const k = x.owner_name || "未指派";
          if (!groups.has(k)) groups.set(k, []);
          groups.get(k)!.push(x);
        }
        lead = `全機構紅色預警 ${items.length} 件（逾期 ${items.filter((x) => x.level === "overdue").length} 件）`;
        for (const [name, xs] of groups) sections.push(section(name, `${xs.length} 件`, xs.map(alertItem), 8, "件"));
      }
      // 還沒指派負責人員的個案：只有管理員看得到，留言沒人接（2026-11-30 使用者要求推播）
      if (free.length)
        sections.push(section("未指派負責人員", `${free.length} 位，請到後台「個案 → 未指派」指定個管師`, free.map(freeItem), 8, "位"));
    } else {
      const items = (
        await dropSnoozed(ctx, await alertItems(ctx, p, { ownerId: p.id, levels: red, includeDemo: false, refs: true }))
      ).concat(await todoItems(ctx, p.id, red));
      items.sort(byUrgency);
      if (!items.length) continue;
      lead = `您有 ${items.length} 件紅色預警，請優先處理：`;
      sections.push(section("", "", items.map(alertItem), 20, "件"));
    }
    const card = { date, lead, sections, foot };
    out.push({ staff_id: p.id, text: cardText(card), card });
  }
  return out;
}
