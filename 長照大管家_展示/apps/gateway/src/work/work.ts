/** 工作管理：每月電訪、半年家訪（含複評）、家訪後送出照顧計畫、AA02 登打照管系統。
 *
 * 移植自舊專案 crm_store.py「工作管理」一節（case_work、review_status、work_overview、add_call、delete_call、
 * set_call_keyin、set_plan_base、set_plan_sent），規則、常數、錯誤訊息不變。
 * 規則（2026-11 與使用者確認，見舊專案討論紀錄第 16 節）：
 *  ・統計對象：有指派負責人員的個案；沒指派的另外列（管理員）。
 *  ・電訪每月一次，當月有一筆「完成」才算；家訪當月免電訪；本月已約家訪先不催。
 *  ・家訪：上次照顧計畫生效日 → 上次家訪日 → 手動填的「上次計畫生效日」起算 6 個月；複評期間改顯示「等待照專通知」。
 *  ・家訪後 N 個工作日內送出照顧計畫；AA02 電訪「完成」隔天起 N 個工作日內登打；逾期都要填說明。
 *  ・剩 2 個工作日（含今天）起紅色預警；逾期只是紀錄；每月 20 日起還沒電訪／沒約家訪＝紅色。 */
import { AppError } from "../errors.js";
import type pg from "pg";
import type { Staff } from "../auth.js";
import type { CoreClient } from "../core.js";
import { APPT_SELECT, apptRow, nowLocal, type Appt } from "../appts.js";
import { cut, visibleOwnerIds } from "../routes/cases.js";
import {
  addDays,
  addMonths,
  addWorkdays,
  dueLevel,
  hsOf,
  isoDate,
  monthRange,
  params,
  workSettings,
  type Hs,
  type Level,
  type Params,
  type WorkSettings,
} from "./days.js";
import { listFlows } from "./flows.js";

export type Db = pg.Pool | pg.PoolClient;
export type Row = Record<string, any>;  

export const CALL_RESULTS: Record<string, string> = {
  done: "完成",
  no_answer: "未接",
  busy: "忙碌，改時間再打",
  wrong: "電話錯誤／空號",
  other: "其他",
};
export const HOME_LABEL: Record<string, string> = {
  done: "本月已家訪",
  booked: "已約訪",
  due: "本月應家訪・待安排",
  overdue: "家訪逾期・待安排",
  later: "還沒到家訪月份",
  nodata: "無前期資料",
  review_wait: "複評期間・等待照專通知",
};
export const HOME_SQL = "(a.kind IN ('home','review') OR (a.kind='new' AND a.place='到府訪視'))";
const PLAN_REMIND_DAYS = 30;
const KEYIN_REMIND_DAYS = 30;
const PREVIEW_DAYS = 7; // 月底前幾天開始預告下個月
const HOME_EVERY_MONTHS = 6;
const REVIEW_EVERY_MONTHS = 12; // 上次計畫生效日滿一年複評（照專約時間後通知，個管師被動）
const REVIEW_EARLY_MONTHS = 1; // 提前一個月開始列「即將複評」
const REVIEW_LONG_MONTHS = 1; // 超過一個月還沒通知＝「等待較久」

/** 工作管理的錯誤（後台 400／403／404；手機一律 400，同舊系統）。 */
export class WorkError extends AppError {
  constructor(msg: string, status: 400 | 403 | 404 = 400) {
    super(msg, status);
  }
}

/** 一次請求用的「今天」、國定假日與參數（同一個請求裡都用同一份）。 */
export interface WorkCtx {
  db: Db;
  today: string;
  now: string; // 台灣時間「YYYY-MM-DD HH:MM」
  hs: Hs;
  p: Params;
  settings: WorkSettings;
}
export async function workCtx(db: Db, core: CoreClient): Promise<WorkCtx> {
  const settings = await workSettings(core);
  const now = nowLocal();
  return { db, today: now.slice(0, 10), now, hs: hsOf(settings), p: params(settings), settings };
}

const TW = "'Asia/Taipei'";
const ts = (col: string) => `to_char(${col} AT TIME ZONE ${TW}, 'YYYY-MM-DD HH24:MI')`;
const iso = (col: string) => `to_char(${col} AT TIME ZONE ${TW}, 'YYYY-MM-DD"T"HH24:MI:SS')`;

/** 還沒指派負責人員的個案（今日待辦的提醒、管理員的每日推播共用）：還是好友（或沒有 LINE）、沒結案；
 * 個管師自己綁定的 LINE 不算（2026-11-30 起排除）。新加入的排前面。 */
export async function unassignedCases(db: Db, opts: { includeDemo?: boolean } = {}): Promise<Row[]> {
  return (
    await db.query(
      `SELECT x.id::int AS id, x.display_name, x.alias, ${iso("x.created_at")} AS created_at, COALESCE(x.unread, 0)::int AS unread
         FROM app.cases x
        WHERE x.owner_id IS NULL AND (x.followed OR x.line_user_id IS NULL) AND x.closed_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM app.staff t WHERE t.line_case_id = x.id)
          ${opts.includeDemo === false ? "AND COALESCE(x.demo, 0) = 0" : ""}
        ORDER BY x.created_at DESC, x.id DESC`,
    )
  ).rows;
}
export const local = (p: string) => `(${p}::timestamp AT TIME ZONE ${TW})`;
/** app.calls 的欄位，格式同舊系統（called_at 是台灣時間「YYYY-MM-DD HH:MM」）。 */
export const CALL_SELECT = `c.id::int AS id, c.case_id::int AS case_id, c.staff_id::int AS staff_id, ${ts("c.called_at")} AS called_at,
  c.result, c.note, ${iso("c.created_at")} AS created_at, c.keyed_on::text AS keyed_on, c.keyin_late_reason`;

function group<T extends Row>(rows: T[], key: string): Map<number, T[]> {
  const m = new Map<number, T[]>();
  for (const r of rows) {
    const k = r[key] as number;
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(r);
  }
  return m;
}

/** 複評：上次計畫生效日滿一年。起算：最近一次複評或新案到府的計畫生效日（沒填用訪視日）；都沒有用家訪的起算日。 */
export function reviewStatus(visitsDone: Appt[], basis: string | null, planBase: string | null, booked: Appt[], today: string): Row | null {
  const rv = visitsDone.filter((v) => v.kind === "review" || v.kind === "new");
  let rb: string | null;
  if (rv.length) {
    const v = rv[rv.length - 1]!;
    rb = v.plan_effective || v.starts_at.slice(0, 10);
  } else rb = planBase || basis;
  if (!rb) return null;
  const due = addMonths(rb, REVIEW_EVERY_MONTHS);
  const start = addMonths(`${due.slice(0, 7)}-01`, -REVIEW_EARLY_MONTHS);
  if (today < start) return { status: "later", due: due.slice(0, 7), basis: rb };
  const bk = booked.filter((a) => a.kind === "review");
  if (bk.length) return { status: "booked", due: due.slice(0, 7), basis: rb, booked: bk[0] };
  const long = today > addMonths(due, REVIEW_LONG_MONTHS); // 超過滿 13 個月還沒通知
  return { status: long ? "long" : "waiting", due: due.slice(0, 7), basis: rb };
}

/** 每位個案這個月的電訪、家訪、照顧計畫、AA02 登打狀態。 */
export async function caseWork(ctx: WorkCtx, caseIds: number[], month = ""): Promise<Record<number, Row>> {
  const { db, today, hs, p } = ctx;
  const [m0, m1] = monthRange(month, today);
  const out: Record<number, Row> = {};
  if (!caseIds.length) return out;
  const since = addDays(today, -KEYIN_REMIND_DAYS);
  const [baseQ, callQ, visitQ, keyQ] = await Promise.all([
    db.query(
      `SELECT id::int AS id, plan_base::text AS plan_base, ${ts("reopened_at")} AS reopened_at FROM app.cases WHERE id = ANY($1::bigint[])`,
      [caseIds],
    ),
    db.query(
      `SELECT ${CALL_SELECT} FROM app.calls c WHERE c.case_id = ANY($1::bigint[])
          AND c.called_at >= ${local("$2::date")} AND c.called_at < ${local("$3::date")} ORDER BY c.called_at, c.id`,
      [caseIds, m0, m1],
    ),
    db.query(
      `SELECT ${APPT_SELECT} FROM app.appointments a WHERE a.case_id = ANY($1::bigint[]) AND ${HOME_SQL}
          AND a.status IN ('confirmed','done') ORDER BY a.starts_at, a.id`,
      [caseIds],
    ),
    // AA02 待登打：近 30 天內「完成」的電訪還沒登打（不分月份）
    db.query(
      `SELECT ${CALL_SELECT} FROM app.calls c WHERE c.case_id = ANY($1::bigint[]) AND c.result = 'done' AND c.keyed_on IS NULL
          AND c.called_at >= ${local("$2::date")} ORDER BY c.called_at, c.id`,
      [caseIds, since],
    ),
  ]);
  const base = new Map<number, string | null>(baseQ.rows.map((r) => [r.id, r.plan_base]));
  // 重新開案（新系統新增，2026-11-28）：看重開那個月以後時，只拿重開之後的電訪、家訪、登打算期限（之前的紀錄照樣保留可看）
  const since0 = new Map<number, string>();
  for (const r of baseQ.rows) if (r.reopened_at && r.reopened_at.slice(0, 7) <= m0.slice(0, 7)) since0.set(r.id, r.reopened_at);
  const after = (cid: number, t: string) => !since0.has(cid) || t >= since0.get(cid)!;
  const calls = group(callQ.rows.filter((x) => after(x.case_id, x.called_at)), "case_id");
  const visits = group(visitQ.rows.map(apptRow).filter((x) => after(x.case_id, x.starts_at)), "case_id");
  const keyins = new Map<number, Row[]>();
  for (const r of keyQ.rows) {
    if (!after(r.case_id, r.called_at)) continue;
    const dl = addWorkdays(r.called_at.slice(0, 10), p.keyin_days, hs);
    const [left, lv] = dueLevel(dl, today, hs, p.urgent_left);
    if (!keyins.has(r.case_id)) keyins.set(r.case_id, []);
    keyins.get(r.case_id)!.push({ call_id: r.id, called_at: r.called_at, deadline: dl, left, level: lv });
  }
  const isNow = m0 <= today && today < m1; // 看的是本月
  const redDay = isNow && +today.slice(8, 10) >= p.month_red_day;
  for (const cid of caseIds) {
    const cl = calls.get(cid) ?? [];
    const phoneDone = cl.find((x) => x.result === "done") ?? null;
    const vs = visits.get(cid) ?? [];
    const done = vs.filter((v) => v.status === "done");
    const last = done.length ? done[done.length - 1]! : null;
    const pb = base.get(cid) ?? null;
    let basis: string | null, basisSrc: string;
    if (last && last.plan_effective) [basis, basisSrc] = [last.plan_effective, "上次計畫生效日"];
    else if (last) [basis, basisSrc] = [last.starts_at.slice(0, 10), "上次家訪日"];
    else if (pb) [basis, basisSrc] = [pb, "上次計畫生效日（手動填寫）"];
    else [basis, basisSrc] = [null, ""];
    if (basis && pb && pb > basis) [basis, basisSrc] = [pb, "上次計畫生效日（手動填寫）"]; // 手動填的比較新就用手動的
    const due = basis ? addMonths(basis, HOME_EVERY_MONTHS) : null;
    const doneThis = done.filter((v) => m0 <= v.starts_at.slice(0, 10) && v.starts_at.slice(0, 10) < m1);
    const booked = vs.filter((v) => v.status === "confirmed" && v.starts_at.slice(0, 10) >= today);
    const bookedThis = booked.filter((v) => m0 <= v.starts_at.slice(0, 10) && v.starts_at.slice(0, 10) < m1);
    let home: string;
    if (doneThis.length) home = "done";
    else if (!basis) home = "nodata";
    else if (due! < m1) home = booked.length ? "booked" : due! < m0 ? "overdue" : "due"; // 這個月（或之前）就該家訪
    else home = "later";
    // 複評（滿一年）：照專約時間後才通知；複評期間不催個管師排家訪
    const review = reviewStatus(done, basis, pb, booked, today);
    if (review && ["waiting", "long", "booked"].includes(review.status) && ["due", "overdue", "booked"].includes(home)) {
      if (!(home === "booked" && booked.length && booked[0]!.kind !== "review")) home = "review_wait";
    }
    // 家訪預警：當月 20 日還沒約＝紅色；約在月底最後幾天＝注意；約到下個月以後＝紅色（會逾期）
    let homeLevel: Level | null = null;
    let homeNote = "";
    if (home === "due") homeLevel = redDay ? "urgent" : "warn";
    else if (home === "overdue") homeLevel = "overdue";
    else if (home === "booked" && due! < m1) {
      const bd = booked[0]!.starts_at.slice(0, 10);
      if (bd >= m1 && due! >= m0) [homeLevel, homeNote] = ["urgent", "約在下個月，會逾期，請改到本月"];
      else if (bd >= addDays(m1, -p.month_tight_days) && isNow) [homeLevel, homeNote] = ["warn", "約在月底，臨時改期就會逾期"];
    }
    // 電訪：家訪當月免電訪（已家訪＝免；本月已約家訪＝先不催，家訪取消就恢復）
    const phoneStatus = phoneDone ? "done" : doneThis.length ? "exempt" : bookedThis.length ? "visit_booked" : "todo";
    let phoneLevel: Level | null = null;
    if (phoneStatus === "todo") phoneLevel = m1 <= today ? "overdue" : redDay ? "urgent" : isNow ? "warn" : null;
    // 照顧計畫：只提醒最近一次、而且是近 30 天內的家訪（這個功能上線前的舊家訪不追溯）
    let plan: Row | null = null;
    const recent = addDays(today, -PLAN_REMIND_DAYS);
    const lastDone = done[done.length - 1];
    if (lastDone && !lastDone.plan_sent_on && lastDone.starts_at.slice(0, 10) >= recent) {
      const dl = addWorkdays(lastDone.starts_at.slice(0, 10), p.plan_days, hs);
      const [left, lv] = dueLevel(dl, today, hs, p.urgent_left);
      plan = {
        appt_id: lastDone.id,
        visit_on: lastDone.starts_at.slice(0, 10),
        deadline: dl,
        overdue: lv === "overdue",
        left,
        level: lv,
        kind_label: lastDone.kind_label,
      };
    }
    const keyin = keyins.get(cid) ?? [];
    const w: Row = {
      month: m0.slice(0, 7),
      phone: {
        done: phoneStatus === "done" || phoneStatus === "exempt",
        status: phoneStatus,
        level: phoneLevel,
        done_at: phoneDone ? phoneDone.called_at : null,
        attempts: cl.length,
        calls: cl,
      },
      home: {
        status: home,
        due: due ? due.slice(0, 7) : null,
        basis,
        basis_src: basisSrc,
        done: doneThis.length ? doneThis[doneThis.length - 1] : null,
        booked: booked[0] ?? null,
        last,
        level: homeLevel,
        note: homeNote,
      },
      plan,
      plan_base: pb,
      keyin,
      review,
    };
    const lv = [phoneLevel, homeLevel, plan ? plan.level : null, ...keyin.map((k) => k.level)];
    w.alert = lv.includes("overdue") ? "overdue" : lv.includes("urgent") ? "urgent" : null;
    out[cid] = w;
  }
  return out;
}

/** 工作管理統計：個管師看自己（含代理）的個案；管理員可以看全部或指定人員；展示帳號看全部虛擬個案。 */
export async function workOverview(ctx: WorkCtx, s: Staff, month = "", ownerId: number | null = null): Promise<Row> {
  const { db, today } = ctx;
  const ids = await visibleOwnerIds(db, s);
  const where = ["x.owner_id IS NOT NULL", "x.closed_at IS NULL"]; // 結案個案不列入工作（新系統新增，2026-11-28）
  const args: unknown[] = [];
  if (ownerId) {
    args.push(ownerId);
    where.push(`x.owner_id = $${args.length}`);
  } else if (s.role !== "admin" && (s.demo !== 1 || s.viewing)) {
    args.push(s.id);
    where.push(`x.owner_id = $${args.length}`);
  }
  if (ids !== null) {
    args.push(ids);
    where.push(`x.owner_id = ANY($${args.length}::bigint[])`);
  }
  if (s.demo === 1) where.push("x.demo = 1"); // 展示帳號只看虛擬個案
  const rows: Row[] = (
    await db.query(
      `SELECT x.id::int AS id, x.display_name, x.alias, x.owner_id::int AS owner_id, s.display_name AS owner_name
         FROM app.cases x LEFT JOIN app.staff s ON s.id = x.owner_id
        WHERE ${where.join(" AND ")} ORDER BY x.alias COLLATE "C", x.display_name COLLATE "C", x.id`,
      args,
    )
  ).rows;
  const work = await caseWork(ctx, rows.map((r) => r.id), month);
  const unassigned = s.role === "admin" ? await unassignedCases(db) : [];
  const ws = rows.map((r) => work[r.id]!);
  const hs = ws.map((w) => w.home.status as string);
  const count = (f: (w: Row) => boolean) => ws.filter(f).length;
  const cnt = (v: string) => hs.filter((h) => h === v).length;
  const summary: Row = {
    cases: rows.length,
    phone_done: count((w) => w.phone.done),
    phone_exempt: count((w) => w.phone.status === "exempt"),
    phone_urgent: count((w) => ["urgent", "overdue"].includes(w.phone.level)),
    home_urgent: count((w) => w.home.level === "urgent"),
    plan_urgent: count((w) => w.plan && ["urgent", "overdue"].includes(w.plan.level)),
    keyin_pending: ws.reduce((n, w) => n + w.keyin.length, 0),
    keyin_urgent: ws.reduce((n, w) => n + w.keyin.filter((k: Row) => ["urgent", "overdue"].includes(k.level)).length, 0),
    alert_urgent: count((w) => w.alert === "urgent"),
    alert_overdue: count((w) => w.alert === "overdue"),
    home_due: hs.filter((h) => ["due", "overdue", "booked", "done"].includes(h)).length, // 應家訪（含本月已完成）
    home_booked: cnt("booked"),
    home_todo: cnt("due") + cnt("overdue"),
    home_overdue: cnt("overdue"),
    home_done: cnt("done"),
    nodata: cnt("nodata"),
    plan_pending: count((w) => !!w.plan),
  };
  summary.phone_todo = summary.cases - summary.phone_done;
  // 下個月預告：本月最後 7 天開始，先列出下個月要家訪的個案
  const [first, nxt] = monthRange(month, today);
  let preview: Row | null = null;
  if (first <= today && today < nxt && today >= addDays(nxt, -PREVIEW_DAYS)) {
    const nw = await caseWork(ctx, rows.map((r) => r.id), nxt.slice(0, 7));
    const soon = ["due", "overdue", "booked"];
    const dueNext = rows.filter((r) => soon.includes(nw[r.id]!.home.status) && !soon.includes(work[r.id]!.home.status));
    const idsNext = dueNext.map((r) => r.id);
    preview = {
      month: nxt.slice(0, 7),
      home_due: dueNext.length,
      home_booked: dueNext.filter((r) => nw[r.id]!.home.status === "booked").length,
      phone: rows.length,
      ids: idsNext,
    };
    for (const r of rows) r.next_home = idsNext.includes(r.id) ? nw[r.id]!.home.status : null;
  }
  for (const r of rows) r.work = work[r.id];
  // 流程待辦併入個案的預警等級
  const flows = await listFlows(ctx, s, {
    ownerId: ownerId || s.role === "admin" || (s.demo === 1 && !s.viewing) ? ownerId : s.id,
  });
  const byCase = group(flows.filter((f) => f.case_id), "case_id");
  for (const r of rows) {
    const fl = byCase.get(r.id) ?? [];
    const w = r.work;
    w.flows = fl.map((f) => ({ id: f.id, kind_label: f.kind_label, level: f.status.level, deadline: f.status.deadline, left: f.status.left }));
    const lv = fl.map((f) => f.status.level);
    if (lv.includes("overdue")) w.alert = "overdue";
    else if (lv.includes("urgent") && w.alert !== "overdue") w.alert = "urgent";
  }
  summary.alert_urgent = rows.filter((r) => r.work.alert === "urgent").length;
  summary.alert_overdue = rows.filter((r) => r.work.alert === "overdue").length;
  summary.review_wait = rows.filter((r) => ["waiting", "long"].includes(r.work.review?.status)).length;
  summary.review_long = rows.filter((r) => r.work.review?.status === "long").length;
  summary.flows_open = flows.length;
  summary.flows_urgent = flows.filter((f) => ["urgent", "overdue"].includes(f.status.level)).length;
  summary.flows_nocase = flows.filter((f) => !f.case_id).length;
  return {
    month: (month || today).slice(0, 7),
    summary,
    cases: rows,
    preview,
    unassigned,
    call_results: CALL_RESULTS,
    home_labels: HOME_LABEL,
    params: ctx.p,
  };
}

// ---------------- 寫入：電訪、AA02 登打、上次計畫生效日、照顧計畫送出 ----------------
const lateReason = (x: unknown) => cut(String(x || "").replace(/^\s+|\s+$/gu, ""), 500);
const fmtMD = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
const DT = /^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2})$/;
const pad = (n: number) => String(n).padStart(2, "0");

/** datetime.strptime(s, "%Y-%m-%d %H:%M")：月日時分可不補零；回傳補零後的字串，不對回 null。 */
export function parseDateTime(s: string): string | null {
  const m = DT.exec(s);
  if (!m) return null;
  const d = isoDate(`${m[1]}-${pad(+m[2]!)}-${pad(+m[3]!)}`);
  if (!d || +m[4]! > 23 || +m[5]! > 59) return null;
  return `${d} ${pad(+m[4]!)}:${pad(+m[5]!)}`;
}
const minutes = (t: string) => Date.UTC(+t.slice(0, 4), +t.slice(5, 7) - 1, +t.slice(8, 10), +t.slice(11, 13), +t.slice(14, 16)) / 60_000;

export async function getCall(db: Db, id: number): Promise<Row | null> {
  return (await db.query(`SELECT ${CALL_SELECT} FROM app.calls c WHERE c.id = $1`, [id])).rows[0] ?? null;
}

export async function addCall(ctx: WorkCtx, caseId: number, staffId: number, calledAt: unknown, result: string, note: unknown): Promise<Row> {
  const raw = cut(String(calledAt || "").replace(/^\s+|\s+$/gu, "").replace(/T/g, " "), 16);
  const t = parseDateTime(raw);
  if (!t) throw new WorkError("電訪時間格式不正確");
  if (minutes(t) > minutes(ctx.now) + 5) throw new WorkError("電訪時間不能是未來");
  if (!(result in CALL_RESULTS)) throw new WorkError("請選擇電訪結果");
  const n = cut(String(note || "").replace(/^\s+|\s+$/gu, ""), 300);
  const r = await ctx.db.query<{ id: number }>(
    `INSERT INTO app.calls (case_id, staff_id, called_at, result, note) VALUES ($1, $2, ${local("$3")}, $4, $5) RETURNING id::int AS id`,
    [caseId, staffId, t, result, n],
  );
  return (await getCall(ctx.db, r.rows[0]!.id))!;
}

export async function deleteCall(db: Db, id: number, s: Staff): Promise<Row> {
  const r = await getCall(db, id);
  if (!r) throw new WorkError("找不到這筆電訪紀錄", 404);
  if (s.role !== "admin" && r.staff_id !== s.id) throw new WorkError("只能刪除自己記錄的電訪", 403);
  await db.query("DELETE FROM app.calls WHERE id = $1", [id]);
  return r;
}

/** AA02 已登打照管系統。keyedOn 空白＝取消。超過期限要填逾期說明。 */
export async function setCallKeyin(ctx: WorkCtx, id: number, keyedOn: unknown, late: unknown): Promise<Row> {
  const r = await getCall(ctx.db, id);
  if (!r) throw new WorkError("找不到這筆電訪紀錄", 404);
  if (r.result !== "done") throw new WorkError("只有「完成」的電訪要登打照管系統");
  let k: string | null = null;
  let reason = "";
  if (keyedOn) {
    k = isoDate(keyedOn);
    if (!k) throw new WorkError("登打日期格式不正確");
    const called = r.called_at.slice(0, 10);
    if (k < called) throw new WorkError("登打日期不能早於電訪日期");
    if (k > ctx.today) throw new WorkError("登打日期不能是未來");
    const dl = addWorkdays(called, ctx.p.keyin_days, ctx.hs);
    reason = lateReason(late);
    if (k > dl && !reason) throw new WorkError(`已超過登打期限（${fmtMD(dl)}），請填寫逾期說明（評鑑會看）`);
    if (k <= dl) reason = "";
  }
  await ctx.db.query("UPDATE app.calls SET keyed_on = $1, keyin_late_reason = $2 WHERE id = $3", [k, reason || null, id]);
  return (await getCall(ctx.db, id))!;
}

export async function setPlanBase(ctx: WorkCtx, caseId: number, d: unknown): Promise<void> {
  let v: string | null = null;
  if (d) {
    v = isoDate(d);
    if (!v) throw new WorkError("日期格式不正確");
    if (v > ctx.today) throw new WorkError("上次計畫生效日不能是未來");
  }
  await ctx.db.query("UPDATE app.cases SET plan_base = $1 WHERE id = $2", [v, caseId]);
}

/** 家訪後送出照顧計畫：送出日期必填，計畫生效日選填；sentOn 空白＝取消。逾期送出一定要填說明。 */
export async function setPlanSent(ctx: WorkCtx, apptId: number, sentOn: unknown, effective: unknown, late: unknown): Promise<Appt> {
  const dOrNone = (x: unknown, label: string) => {
    if (!x) return null;
    const v = isoDate(x);
    if (!v) throw new WorkError(`${label}格式不正確`);
    return v;
  };
  const s0 = dOrNone(sentOn, "送出日期");
  const e0 = dOrNone(effective, "計畫生效日");
  const r = (await ctx.db.query(`SELECT ${APPT_SELECT} FROM app.appointments a WHERE a.id = $1 AND ${HOME_SQL}`, [apptId])).rows[0];
  if (!r) throw new WorkError("找不到這次家訪", 404);
  const visit = r.starts_at.slice(0, 10);
  if (s0 && s0 < visit) throw new WorkError("送出日期不能早於家訪日期");
  let reason = "";
  if (s0) {
    const dl = addWorkdays(visit, ctx.p.plan_days, ctx.hs);
    reason = lateReason(late);
    if (s0 > dl && !reason) throw new WorkError(`已超過送出期限（${fmtMD(dl)}），請填寫逾期說明`);
    if (s0 <= dl) reason = "";
  }
  await ctx.db.query(
    "UPDATE app.appointments SET plan_sent_on = $1, plan_effective = $2, plan_late_reason = $3, updated_at = now() WHERE id = $4",
    [s0, s0 ? e0 : null, reason || null, apptId],
  );
  const a = (await ctx.db.query(`SELECT ${APPT_SELECT} FROM app.appointments a WHERE a.id = $1`, [apptId])).rows[0];
  return apptRow(a);
}
