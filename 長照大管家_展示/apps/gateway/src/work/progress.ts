/** 個案流程進度圖（docs/18，2026-12-02）：把一位個案進行中的流程依順序排成步驟，給個案頁、流程頁畫進度圖。
 *
 * 只讀現有資料、重用既有的期限計算（caseWork 的家訪與複評、flowStatus 的流程期限），不另訂規則：
 *  ・新案：收到派案 → 約家訪 → 家訪 → 撰寫計畫 → 送出計畫 → 核准 → 派案 B單位（每項服務一個分支）
 *  ・半年家訪：家訪月份到了 → 約家訪 → 家訪 → 撰寫計畫 → 送出計畫 → 核准（有計畫異動通知時接一格）
 *  ・複評：即將複評 → 等待照專約時間 → 複評家訪 → 撰寫計畫 → 送出計畫 → 核准（有派案時接派案 B單位）
 *  ・出院準備：預定出院 → 電話聯繫 → 實際出院 → 訪視與計畫 → 派案 B單位
 *  ・單獨的派案 B單位／計畫異動通知（前面沒有上面幾種流程）：照專核定 → 派案（2026-12-02 補）
 * 每一格標日期：完成日、約定日、期限（剩幾天）、已等天數。核准＝計畫生效日，沒填就空著；下一步已開始時標 nodate（畫面用顏色提醒）。
 * 流程被打勾完成、但某一步沒有自己的紀錄時，用打勾日當那一步的完成日。
 * 日期可以手動改（edit）：有原始欄位的改原欄位（走既有 API，期限與預警跟著一致）；沒有的存 app.progress_dates（manual）。 */
import { HOME_SQL, caseWork, WorkError, type Row, type WorkCtx } from "./work.js";
import { canAccess } from "../routes/cases.js";
import { APPT_SELECT, apptRow, type Appt } from "../appts.js";
import { listFlows } from "./flows.js";
import type { Staff } from "../auth.js";
import { addDays, addMonths, addWorkdays, daysBetween, dueLevel, isoDate, type Level } from "./days.js";

export type StepState = "done" | "current" | "booked" | "wait" | "nodate" | "todo";
/** 這一格的日期怎麼改：flow＝POST /api/flows/:id；plan＝POST /api/appointments/:id/plan；manual＝POST /api/cases/:id/progress */
export type StepEdit =
  | { via: "flow"; flow_id: number; action: "edit" | "item" | "actual" | "done" | "log"; field: string; index?: number }
  | { via: "plan"; appt_id: number; field: "plan_sent_on" | "plan_effective"; sent_on: string | null; effective: string | null; late_reason: string | null }
  | { via: "manual"; track: string; step: string };
export interface Step {
  key: string;
  label: string;
  state: StepState;
  /** 完成日、約定日（YYYY-MM-DD） */
  date: string | null;
  /** 日期是手動填的 */
  manual?: boolean;
  /** 簡短補充（約定時間、已等天數、次數）；不需要時空白 */
  sub: string;
  deadline: string | null;
  left: number | null;
  level: Level | null;
  /** 點了要去哪裡：schedule＝該個案的行事曆、plans＝個案計畫、flows＝流程頁 */
  link: "schedule" | "plans" | "flows" | null;
  edit: StepEdit | null;
  /** 家訪那一格對應的行程（可以直接標記完成） */
  appt_id?: number;
  children?: Step[];
}
export interface Track {
  /** 手動日期用的流程識別 */
  key: string;
  kind: "new_case" | "home" | "review" | "discharge" | "refer_b" | "plan_change";
  label: string;
  flow_id: number | null;
  done: boolean;
  steps: Step[];
}

/** 可以手動填日期的步驟（沒有原始欄位的） */
export const MANUAL_STEPS = ["book", "write", "wait", "call"];
const KEEP_DAYS = 30; // 完成的流程保留幾天
const RECENT_VISIT_DAYS = 45; // 家訪／複評做完後，進度圖還追蹤幾天（等送出計畫、核准）
const DROP_DAYS = 60; // 流程打勾完成超過幾天就不再畫（沒建派案流程時，新案會一直停在派案那一格）
const TW = "'Asia/Taipei'";

const step = (key: string, label: string, state: StepState, o: Partial<Step> = {}): Step => ({
  key,
  label,
  state,
  date: null,
  sub: "",
  deadline: null,
  left: null,
  level: null,
  link: null,
  edit: null,
  ...o,
});
const day = (t: string | null | undefined) => (t ? t.slice(0, 10) : null);
const hm = (t: string) => t.slice(11, 16);
const md = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
const manual = (track: string, s: string): StepEdit => ({ via: "manual", track, step: s });

interface Data {
  ctx: WorkCtx;
  appts: Appt[]; // 這位個案的家訪類行程（未取消），依時間排
  planSaved: string | null; // 個案計畫最後存檔日
  flows: Row[];
  /** 已經畫在其他流程裡的派案／異動通知流程 id */
  used: Set<number>;
}

/** 期限＋剩幾天、等級（工作日）。 */
function due(d: Data, deadline: string | null): Partial<Step> {
  if (!deadline) return {};
  const [left, level] = dueLevel(deadline, d.ctx.today, d.ctx.hs, d.ctx.p.urgent_left);
  return { deadline, left, level };
}

/** 約家訪 → 家訪 → 撰寫計畫 → 送出計畫 → 核准。from 之後第一筆符合 kinds 的行程。
 *  sendDl：送出計畫的期限（新案用新案期限；其他用家訪後 plan_days 個工作日）。tick：流程的打勾日（沒有就 null）。 */
function visitChain(
  d: Data,
  o: { track: string; from: string; kinds: string[]; visitLabel: string; sendDl?: string | null; tick?: string | null; approvedNext?: boolean },
): { steps: Step[]; appt: Appt | null } {
  const { today } = d.ctx;
  const a = d.appts.find((x) => o.kinds.includes(x.kind) && day(x.starts_at)! >= o.from) ?? null;
  const visited = a?.status === "done" ? day(a.starts_at) : null;
  const tick = o.tick ?? null;
  const sendDl = o.sendDl ?? (visited ? addWorkdays(visited, d.ctx.p.plan_days, d.ctx.hs) : null);
  const sent = a?.plan_sent_on ?? null;
  const eff = a?.plan_effective ?? null;
  const planEdit = (field: "plan_sent_on" | "plan_effective"): StepEdit | null =>
    a && visited ? { via: "plan", appt_id: a.id, field, sent_on: sent, effective: eff, late_reason: a.plan_late_reason ?? null } : null;
  const s: Step[] = [];

  // 約家訪：行程建立的日期；還沒約＝目前這一步（期限同送出計畫）
  const bookEdit = manual(o.track, "book");
  if (a) s.push(step("book", "約家訪", "done", { date: day(a.created_at), sub: `約 ${md(a.starts_at)} ${hm(a.starts_at)}`, link: "schedule", edit: bookEdit }));
  else if (tick) s.push(step("book", "約家訪", "done", { date: tick, link: "schedule", edit: bookEdit }));
  else s.push(step("book", "約家訪", "current", { link: "schedule", edit: bookEdit, ...due(d, o.sendDl ?? null) }));

  // 家訪：日期就是行程時間，要改請到行事曆
  if (visited) s.push(step("visit", o.visitLabel, "done", { date: visited, link: "schedule", appt_id: a!.id }));
  else if (a) s.push(step("visit", o.visitLabel, "booked", { date: day(a.starts_at), sub: hm(a.starts_at), link: "schedule", appt_id: a.id }));
  else if (tick) s.push(step("visit", o.visitLabel, "done", { date: tick, link: "schedule" }));
  else s.push(step("visit", o.visitLabel, "todo", { link: "schedule" }));
  const afterVisit = !!visited || !!tick;

  // 撰寫計畫：家訪日以後存過個案計畫
  const wrote = d.planSaved && visited && d.planSaved >= visited ? d.planSaved : null;
  const writeEdit = manual(o.track, "write");
  if (wrote) s.push(step("write", "撰寫計畫", "done", { date: wrote, link: "plans", edit: writeEdit }));
  else if (sent) s.push(step("write", "撰寫計畫", "nodate", { sub: "系統裡沒有計畫書", link: "plans", edit: writeEdit }));
  else if (tick) s.push(step("write", "撰寫計畫", "done", { date: tick, link: "plans", edit: writeEdit }));
  else if (afterVisit) s.push(step("write", "撰寫計畫", "current", { link: "plans", edit: writeEdit, ...due(d, sendDl) }));
  else s.push(step("write", "撰寫計畫", "todo", { link: "plans", edit: writeEdit }));

  // 送出計畫
  const sendEdit = planEdit("plan_sent_on");
  if (sent) s.push(step("send", "送出計畫", "done", { date: sent, edit: sendEdit }));
  else if (tick) s.push(step("send", "送出計畫", "done", { date: tick, edit: sendEdit }));
  else if (afterVisit) s.push(step("send", "送出計畫", "current", { edit: sendEdit, ...due(d, sendDl) }));
  else s.push(step("send", "送出計畫", "todo", { deadline: o.sendDl ?? null }));

  // 核准＝計畫生效日；沒填就空著，下一步已開始＝nodate；已送出＝等待照專（標已等天數）
  const effEdit = sent ? planEdit("plan_effective") : null; // 生效日要跟送出日一起存（setPlanSent）
  if (eff) s.push(step("approve", "核准", "done", { date: eff, edit: effEdit }));
  else if (o.approvedNext) s.push(step("approve", "核准", "nodate", { sub: "未填生效日", edit: effEdit }));
  else if (sent || tick) {
    const since = sent ?? tick!;
    s.push(step("approve", "核准", "wait", { sub: `已等 ${Math.max(daysBetween(since, today), 0)} 天`, edit: effEdit }));
  } else s.push(step("approve", "核准", "todo"));
  return { steps: s, appt: a };
}

/** 派案 B單位（或計畫異動通知）：每項服務一個分支，各自標派案日；整格標最後一項的派案日。 */
function referStep(d: Data, f: Row | null, label = "派案 B單位"): Step {
  if (!f) return step("refer", label, "todo", { link: "flows" });
  d.used.add(f.id);
  const items: Row[] = Array.isArray(f.data?.items) ? f.data.items : [];
  const st = f.status ?? {};
  const children = items.map((i, n) => {
    const edit: StepEdit = { via: "flow", flow_id: f.id, action: "item", field: "done_on", index: n };
    if (i.done_on) return step(`refer-${n}`, String(i.name), "done", { date: i.done_on as string, link: "flows", edit });
    if (f.done_on) return step(`refer-${n}`, String(i.name), "done", { date: f.done_on as string, link: "flows", edit });
    return step(`refer-${n}`, String(i.name), "current", { link: "flows", edit, ...due(d, st.deadline ?? null) });
  });
  const sub = f.start_on ? `核定 ${md(f.start_on)}` : "";
  if (st.done) return step("refer", label, "done", { date: st.done, sub, link: "flows", children });
  return step("refer", label, "current", { sub, link: "flows", children, ...due(d, st.deadline ?? null) });
}

const lastDate = (steps: Step[]): string | null =>
  steps
    .flatMap((s) => [s.date, ...(s.children ?? []).map((c) => c.date)])
    .filter((x): x is string => !!x)
    .reduce<string | null>((a, b) => (!a || b > a ? b : a), null);
const allDone = (steps: Step[]) => steps.every((s) => s.state === "done" || s.state === "nodate");

function newCaseTrack(d: Data, f: Row): Track {
  const from = f.start_on as string;
  const key = `new_case:${f.id}`;
  const refer = d.flows.find((x) => x.kind === "refer_b" && x.start_on && x.start_on >= from) ?? null;
  const tick = (f.done_on as string | null) ?? null; // 手動打勾完成（自動完成的有送出日，不用補）
  const chain = visitChain(d, { track: key, from, kinds: ["new", "home", "review"], visitLabel: "家訪", sendDl: f.status?.deadline ?? null, tick, approvedNext: !!refer });
  const start = step("start", "收到派案", "done", { date: from, link: "flows", edit: { via: "flow", flow_id: f.id, action: "edit", field: "start_on" } });
  const steps = [start, ...chain.steps, referStep(d, refer)];
  return { key, kind: "new_case", label: "新案", flow_id: f.id, done: false, steps };
}

function dischargeTrack(d: Data, f: Row): Track {
  const key = `discharge:${f.id}`;
  const data: Row = f.data ?? {};
  const planned = (data.planned_on as string | null) || null;
  const actual = (data.actual_on as string | null) || null;
  const logs: Row[] = Array.isArray(f.logs) ? f.logs : [];
  const tick = (f.done_on as string | null) ?? null;
  const st = f.status ?? {};
  const { today } = d.ctx;
  const fe = (action: "log" | "actual" | "done", field: string): StepEdit => ({ via: "flow", flow_id: f.id, action, field });
  const s: Step[] = [];
  if (planned) s.push(step("planned", "預定出院", planned <= today || actual ? "done" : "booked", { date: planned, link: "flows", edit: fe("log", "planned_on") }));
  else s.push(step("planned", "預定出院", tick ? "done" : "current", { date: tick, link: "flows", edit: fe("log", "planned_on") }));
  const callEdit = manual(key, "call");
  if (logs.length) s.push(step("call", "電話聯繫", "done", { date: day(logs[0]!.at), sub: `${logs.length} 次`, link: "flows", edit: callEdit }));
  else s.push(step("call", "電話聯繫", tick ? "done" : "current", { date: tick, link: "flows", edit: callEdit }));
  if (actual) s.push(step("out", "實際出院", "done", { date: actual, link: "flows", edit: fe("actual", "actual_on") }));
  else if (tick) s.push(step("out", "實際出院", "done", { date: tick, link: "flows", edit: fe("actual", "actual_on") }));
  else s.push(step("out", "實際出院", planned && planned < today ? "current" : "todo", { link: "flows", edit: fe("actual", "actual_on") }));
  if (st.done) s.push(step("care", "訪視與計畫", "done", { date: st.done, link: "flows", edit: fe("done", "done_on") }));
  else if (actual)
    s.push(step("care", "訪視與計畫", "current", { link: "flows", edit: fe("done", "done_on"), deadline: st.deadline ?? null, left: st.left ?? null, level: st.level ?? null }));
  else s.push(step("care", "訪視與計畫", "todo", { link: "flows" }));
  const since = actual ?? planned ?? String(f.created_at).slice(0, 10);
  const refer = d.flows.find((x) => x.kind === "refer_b" && x.start_on && x.start_on >= since) ?? null;
  s.push(referStep(d, refer));
  return { key, kind: "discharge", label: "出院準備", flow_id: f.id, done: false, steps: s };
}

function reviewTrack(d: Data, w: Row): Track | null {
  const { today } = d.ctx;
  const rv = w.review as Row | null;
  // 剛做完的複評（還在等送出計畫、核准）：reviewStatus 已經換算到明年，改從那次複評行程畫
  const recent = [...d.appts].reverse().find((a) => a.kind === "review" && a.status === "done" && day(a.starts_at)! >= addDays(today, -RECENT_VISIT_DAYS));
  let start: string;
  let dueMonth: string | null;
  if (rv && ["waiting", "long", "booked"].includes(rv.status)) {
    dueMonth = rv.due as string;
    start = addMonths(`${dueMonth}-01`, -1);
  } else if (recent) {
    dueMonth = null;
    start = addDays(day(recent.starts_at)!, -RECENT_VISIT_DAYS); // 只用來找行程
  } else return null;
  const key = `review:${dueMonth ?? day(recent!.starts_at)}`;
  const s: Step[] = [step("soon", "即將複評", "done", { date: dueMonth ? start : null, sub: dueMonth ? `滿一年 ${dueMonth.replace("-", "/")}` : "" })];
  const appt = d.appts.find((a) => a.kind === "review" && day(a.starts_at)! >= start) ?? null;
  const waitEdit = manual(key, "wait");
  if (appt) s.push(step("wait", "等待照專約時間", "done", { date: day(appt.created_at), link: "schedule", edit: waitEdit }));
  else {
    const waited = Math.max(daysBetween(start, today), 0);
    s.push(step("wait", "等待照專約時間", "wait", { sub: `已等 ${waited} 天`, level: rv?.status === "long" ? "urgent" : null, edit: waitEdit }));
  }
  const refer = appt ? (d.flows.find((x) => x.kind === "refer_b" && x.start_on && x.start_on >= day(appt.starts_at)!) ?? null) : null;
  const chain = visitChain(d, { track: key, from: start, kinds: ["review"], visitLabel: "複評家訪", approvedNext: !!refer });
  const steps = [...s, ...chain.steps.filter((x) => x.key !== "book")]; // 複評是照專約時間，不另列「約家訪」
  if (refer) steps.push(referStep(d, refer));
  return { key, kind: "review", label: "複評", flow_id: null, done: false, steps };
}

function homeTrack(d: Data, w: Row): Track | null {
  const { today } = d.ctx;
  const h = w.home as Row;
  const recent = [...d.appts].reverse().find((a) => a.kind === "home" && a.status === "done" && day(a.starts_at)! >= addDays(today, -RECENT_VISIT_DAYS));
  let from: string;
  let dueMonth: string | null = null;
  if (["due", "overdue", "booked"].includes(h.status) && h.due) {
    dueMonth = h.due as string;
    from = (h.basis as string) || `${dueMonth}-01`;
  } else if (recent) from = day(recent.starts_at)!;
  else return null;
  const key = `home:${dueMonth ?? from}`;
  const first = step("due", "家訪月份到了", "done", { date: dueMonth ? `${dueMonth}-01` : null, sub: dueMonth ? `應家訪 ${dueMonth.replace("-", "/")}` : "" });
  const chain = visitChain(d, { track: key, from, kinds: ["home", "new"], visitLabel: "家訪" });
  const steps = [first, ...chain.steps];
  // 還沒約：約家訪那一格套用工作統計的家訪等級（每月 20 日起紅色、逾期），期限是那個月底
  const book = steps.find((x) => x.key === "book")!;
  if (book.state === "current" && dueMonth) Object.assign(book, { level: h.level ?? null, sub: h.note || "", deadline: addDays(addMonths(`${dueMonth}-01`, 1), -1), left: null });
  // 該次家訪後有計畫異動通知：接一格分支
  const visitDay = chain.appt?.status === "done" ? day(chain.appt.starts_at) : null;
  const change = visitDay ? (d.flows.find((x) => x.kind === "plan_change" && x.start_on && x.start_on >= visitDay) ?? null) : null;
  if (change) steps.push(referStep(d, change, "通知 B單位／個案"));
  return { key, kind: "home", label: "半年家訪", flow_id: null, done: false, steps };
}

/** 單獨的派案 B單位／計畫異動通知：照專核定（核定日）→ 派案（各項服務分岔）。 */
function referTrack(d: Data, f: Row): Track {
  const refer = f.kind === "refer_b";
  const label = refer ? "派案 B單位" : "計畫異動通知";
  const start = step("approve", refer ? "照專核定" : "照專簽核異動", f.start_on ? "done" : "todo", {
    date: (f.start_on as string | null) ?? null,
    link: "flows",
    edit: { via: "flow", flow_id: f.id, action: "edit", field: "start_on" },
  });
  const steps = [start, referStep(d, f, refer ? "派案 B單位" : "通知 B單位／個案")];
  return { key: `${f.kind}:${f.id}`, kind: refer ? "refer_b" : "plan_change", label, flow_id: f.id, done: false, steps };
}

/** 套用手動填的日期：有填就算完成、用手動的日期。 */
function applyManual(t: Track, m: Map<string, string>): void {
  for (const s of t.steps) {
    const v = m.get(`${t.key}|${s.key}`);
    if (!v || !MANUAL_STEPS.includes(s.key)) continue;
    Object.assign(s, { state: "done", date: v, manual: true, deadline: null, left: null, level: null, sub: s.key === "book" ? s.sub : "" });
  }
}

/** 一位個案的進度圖（呼叫端先檢查過權限）。結案的個案回傳空的。 */
export async function caseProgress(ctx: WorkCtx, s: Staff, caseId: number): Promise<{ tracks: Track[]; today: string }> {
  const { db, today } = ctx;
  const c = (await db.query("SELECT closed_at IS NOT NULL AS closed FROM app.cases WHERE id = $1", [caseId])).rows[0];
  if (!c || c.closed) return { tracks: [], today };
  const [apptQ, planQ, manQ, flows, work] = await Promise.all([
    db.query(
      `SELECT ${APPT_SELECT} FROM app.appointments a WHERE a.case_id = $1 AND ${HOME_SQL}
          AND a.status IN ('requested','confirmed','done') ORDER BY a.starts_at, a.id`,
      [caseId],
    ),
    db.query(`SELECT to_char(max(updated_at) AT TIME ZONE ${TW}, 'YYYY-MM-DD') AS d FROM app.plans WHERE case_id = $1 AND NOT deleted`, [caseId]),
    db.query("SELECT track, step, on_date::text AS d FROM app.progress_dates WHERE case_id = $1", [caseId]),
    listFlows(ctx, s, { caseId, includeDone: true }),
    caseWork(ctx, [caseId]),
  ]);
  const d: Data = { ctx, appts: apptQ.rows.map(apptRow), planSaved: planQ.rows[0]?.d ?? null, flows, used: new Set() };
  const man = new Map<string, string>(manQ.rows.map((r) => [`${r.track}|${r.step}`, r.d]));
  const tracks: Track[] = [];
  const oldest = addDays(today, -DROP_DAYS);
  for (const f of flows) {
    if (f.status?.done && f.status.done < oldest) continue;
    if (f.kind === "new_case" && f.start_on) tracks.push(newCaseTrack(d, f));
    if (f.kind === "discharge") tracks.push(dischargeTrack(d, f));
  }
  const w = work[caseId];
  // 新案還沒做完時，那次家訪就是新案的家訪，不另外畫半年家訪／複評
  const newOpen = tracks.some((t) => t.kind === "new_case" && !allDone(t.steps));
  if (w && !newOpen) {
    const t = reviewTrack(d, w) ?? homeTrack(d, w);
    if (t) tracks.push(t);
  }
  // 還沒畫在其他流程裡的派案／異動通知，各自畫一條
  for (const f of flows) {
    if ((f.kind === "refer_b" || f.kind === "plan_change") && !d.used.has(f.id) && !(f.status?.done && f.status.done < oldest)) tracks.push(referTrack(d, f));
  }
  for (const t of tracks) {
    applyManual(t, man);
    t.done = allDone(t.steps);
  }
  // 沒做完的都顯示；做完的保留 KEEP_DAYS 天
  const keep = (t: Track) => !t.done || (lastDate(t.steps) ?? "") >= addDays(today, -KEEP_DAYS);
  return { tracks: tracks.filter(keep), today };
}

/** 手動填（或清除）沒有原始欄位的步驟日期。 */
export async function setProgressDate(ctx: WorkCtx, s: Staff, caseId: number, b: Row): Promise<void> {
  const track = String(b.track ?? "");
  const stepKey = String(b.step ?? "");
  if (!/^(new_case|discharge):\d+$|^(home|review):\d{4}-\d{2}(-\d{2})?$/.test(track)) throw new WorkError("流程不正確");
  if (!MANUAL_STEPS.includes(stepKey)) throw new WorkError("這一步的日期請到原本的地方修改");
  if (b.date === null || b.date === "") {
    await ctx.db.query("DELETE FROM app.progress_dates WHERE case_id = $1 AND track = $2 AND step = $3", [caseId, track, stepKey]);
    return;
  }
  const v = isoDate(b.date);
  if (!v) throw new WorkError("日期格式不正確");
  if (v > ctx.today) throw new WorkError("日期不能是未來");
  const m = /^(new_case|discharge):(\d+)$/.exec(track);
  if (m) {
    const ok = await ctx.db.query("SELECT 1 FROM app.flows WHERE id = $1 AND case_id = $2", [Number(m[2]), caseId]);
    if (!ok.rowCount) throw new WorkError("找不到這筆流程", 404);
  }
  await ctx.db.query(
    `INSERT INTO app.progress_dates (case_id, track, step, on_date, staff_id) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (case_id, track, step) DO UPDATE SET on_date = EXCLUDED.on_date, staff_id = EXCLUDED.staff_id, updated_at = now()`,
    [caseId, track, stepKey, v, s.id],
  );
}

/** 今日待辦的進度標示：每位個案還沒做完的流程，做到第幾步、目前這一步（呼叫端給的個案，看不到的略過）。 */
export interface ProgressBrief {
  kind: Track["kind"];
  label: string;
  n: number;
  total: number;
  step: string;
  level: Level | null;
}
export const BRIEF_MAX = 100;
export async function progressBriefs(ctx: WorkCtx, s: Staff, caseIds: number[]): Promise<Record<number, ProgressBrief[]>> {
  const out: Record<number, ProgressBrief[]> = {};
  const ids = [...new Set(caseIds)].slice(0, BRIEF_MAX);
  // 一次 5 位，避免同時佔滿資料庫連線
  for (let i = 0; i < ids.length; i += 5) {
    await Promise.all(
      ids.slice(i, i + 5).map(async (id) => {
        if (!(await canAccess(ctx.db, s, id))) return;
        const { tracks } = await caseProgress(ctx, s, id);
        const open = tracks.filter((t) => !t.done);
        if (!open.length) return;
        out[id] = open.map((t) => {
          const cur = t.steps.find((x) => x.state !== "done" && x.state !== "nodate") ?? null;
          return {
            kind: t.kind,
            label: t.label,
            n: t.steps.filter((x) => x.state === "done" || x.state === "nodate").length,
            total: t.steps.length,
            step: cur?.label ?? "",
            level: cur?.level ?? null,
          };
        });
      }),
    );
  }
  return out;
}
