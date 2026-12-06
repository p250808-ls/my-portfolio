/** 虛擬資料的「模擬工作」（2026-11-28 使用者要求）：core 產生虛擬資料後接著跑，讓展示資料像真的有人在做事。
 *
 *  1. 虛擬個管師補到 5 位，全部虛擬個案平均分給這 5 位（少數不指派的照舊）；電訪、行程、記事、流程的負責人跟著換。
 *  2. 用和今日待辦、每日推播**同一套規則**（workOverview、alertItems）把本月到今天為止該做的工作做完：
 *     ・每月電訪：多數補一通「完成」（少數留到月底前，進行中）
 *     ・半年家訪：本月該去、逾期還沒去的補一次已完成的家訪；少數改成已約在月底前
 *     ・家訪後送出照顧計畫、AA02 登打：已過期限的一律在期限內完成；還沒到期限的多數完成、少數進行中
 *     ・流程待辦：已逾期的標成在期限當天完成
 *  3. 排行程：下個月要家訪的約一半先約好（下個月上旬），另外每人排幾場內部會議。
 *  最後確認沒有任何逾期（有的話再強制完成一次）。只動虛擬資料（cases.demo＝1、staff.demo＝2）。 */
import type { Staff } from "../auth.js";
import { addDays, addMonths, addWorkdays, isWorkday, monthEnd, monthFirst } from "./days.js";
import { alertItems } from "./alerts.js";
import { local, workOverview, type Row, type WorkCtx } from "./work.js";

export const DEMO_MANAGERS = ["示範個管師・陳怡安", "示範個管師・林志豪", "示範個管師・王雅婷", "示範個管師・張家豪", "示範個管師・李淑芬"];

/** 可重現的亂數（測試用固定種子）。 */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad = (n: number) => String(n).padStart(2, "0");
const ADMIN: Staff = { id: 0, display_name: "模擬", role: "admin", demo: 0 };

export interface SimStats {
  managers: number;
  calls: number;
  keyins: number;
  visits: number;
  booked: number;
  plans: number;
  flows: number;
  meetings: number;
}
/** 完成工作的機率：phone 每月電訪、home 本月該家訪要處理、homeBook 處理時改成「約在月底前」、plan 送計畫、keyin 登打。
 * 逾期的一律處理（家訪、計畫、登打、流程）。 */
export interface Rates {
  phone: number;
  home: number;
  homeBook: number;
  plan: number;
  keyin: number;
}
/** 「產生」時一次補完本月到今天（原本的比例） */
export const SETUP_RATES: Rates = { phone: 0.9, home: 1, homeBook: 0.15, plan: 0.7, keyin: 0.6 };

/** 模擬用的工具：日期、時間、家訪、照顧計畫、完成工作（產生時與每天的模擬共用，規則同今日待辦）。 */
export function simTools(ctx: WorkCtx, ids: number[], rand: () => number, stats: SimStats) {
  const { db, today, hs } = ctx;
  const nowHm = ctx.now.slice(11, 16);
  const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;
  // ---- 日期、時間 ----
  const workdays = (a: string, b: string) => {
    const out: string[] = [];
    for (let d = a; d <= b; d = addDays(d, 1)) if (isWorkday(d, hs)) out.push(d);
    return out;
  };
  const at = (d: string, h0 = 9, h1 = 16) => {
    let hm = `${pad(h0 + Math.floor(rand() * (h1 - h0 + 1)))}:${pick(["00", "30"])}`;
    if (d === today && hm > nowHm) hm = "09:00";
    return `${d} ${hm}`;
  };
  const between = (a: string, b: string) => {
    const ds = workdays(a, b);
    return ds.length ? pick(ds) : a;
  };
  const visit = async (caseId: number, owner: number, kind: string, startsAt: string, status: string, note: string, sent: string | null, eff: string | null) => {
    await db.query(
      `INSERT INTO app.appointments (case_id, kind, person, starts_at, duration, place, note, staff_note, status, created_by, staff_id,
                                     plan_sent_on, plan_effective)
       VALUES ($1, $2, $3, ${local("$4")}, $5, '到府訪視', $6, '', $7, 'staff', $8, $9, $10)`,
      [caseId, kind, kind === "review" ? "長照管理中心照專" : "", startsAt, kind === "review" ? 90 : 60, note, status, owner, sent, eff],
    );
  };
  /** 家訪後的照顧計畫：期限已過→期限內送出；還沒到期限→七成先送。 */
  const planFor = (d: string): [string | null, string | null] => {
    const dl = addWorkdays(d, ctx.p.plan_days, hs);
    if (dl >= today && rand() < 0.3) return [null, null];
    const sent = between(addDays(d, 1), dl < today ? dl : today);
    return [sent <= today ? sent : today, rand() < 0.7 ? addDays(sent, 5) : null];
  };

  // ---- 完成該做的工作（每位個管師）：days＝這次可以用來記「完成」的日子 ----
  const complete = async (o: Rates & { days: string[]; force: boolean }) => {
    const { days: pastDays, force } = o;
    for (const owner of ids) {
      const ov = await workOverview(ctx, ADMIN, "", owner);
      for (const r of ov.cases as Row[]) {
        const w = r.work;
        // 每月電訪
        if (w.phone.status === "todo" && pastDays.length && (force || rand() < o.phone)) {
          const d = pick(pastDays);
          const dl = addWorkdays(d, ctx.p.keyin_days, hs);
          const keyed = dl < today || rand() < 0.5 ? between(d, dl < today ? dl : today) : null;
          await db.query(
            `INSERT INTO app.calls (case_id, staff_id, called_at, result, note, keyed_on) VALUES ($1, $2, ${local("$3")}, 'done', $4, $5)`,
            [r.id, owner, at(d), pick(["服務使用正常，家屬無其他需求", "居服員服務穩定，個案狀況良好", "家屬詢問喘息服務，已說明申請方式"]), keyed],
          );
          stats.calls += 1;
        }
        // 半年家訪：本月該去或逾期還沒去
        // （o.home < 1 才多抽一次亂數：「產生」時的抽取順序和以前一樣）
        if ((w.home.status === "due" || w.home.status === "overdue") && pastDays.length && (force || w.home.status === "overdue" || o.home >= 1 || rand() < o.home)) {
          const later = workdays(addDays(today, 1), monthEnd(today));
          if (!force && w.home.status === "due" && later.length && rand() < o.homeBook) {
            await visit(r.id, owner, "home", at(pick(later)), "confirmed", "半年家訪", null, null);
            stats.booked += 1;
          } else {
            const d = pick(pastDays);
            const [sent, eff] = planFor(d);
            await visit(r.id, owner, "home", at(d), "done", "半年家訪", sent, eff);
            stats.visits += 1;
            if (sent) stats.plans += 1;
          }
        }
        // 家訪後送出照顧計畫
        if (w.plan && (force || w.plan.level === "overdue" || rand() < o.plan)) {
          const sent = w.plan.level === "overdue" ? w.plan.deadline : between(w.plan.visit_on, today);
          await db.query("UPDATE app.appointments SET plan_sent_on = $1, plan_effective = $2 WHERE id = $3", [
            sent > today ? today : sent,
            rand() < 0.7 ? addDays(sent, 5) : null,
            w.plan.appt_id,
          ]);
          stats.plans += 1;
        }
        // AA02 登打
        for (const k of w.keyin as Row[]) {
          if (!force && k.level !== "overdue" && rand() >= o.keyin) continue;
          const day = k.level === "overdue" ? k.deadline : between(String(k.called_at).slice(0, 10), today);
          await db.query("UPDATE app.calls SET keyed_on = $1, keyin_late_reason = NULL WHERE id = $2", [day > today ? today : day, k.call_id]);
          stats.keyins += 1;
        }
      }
      // 流程待辦：逾期的標成在期限當天完成
      for (const x of await alertItems(ctx, ADMIN, { ownerId: owner, refs: true, levels: ["overdue"] })) {
        if (x.kind !== "flow") continue;
        await db.query("UPDATE app.flows SET done_on = $1 WHERE id = $2", [x.deadline && x.deadline < today ? x.deadline : today, x.flow_id]);
        stats.flows += 1;
      }
    }
  };
  return { workdays, at, between, visit, planFor, complete, pick };
}

export async function simulateDemo(ctx: WorkCtx, rand: () => number = Math.random): Promise<Row> {
  const { db, today } = ctx;
  const nowHm = ctx.now.slice(11, 16);
  const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;
  const stats = { managers: 0, calls: 0, keyins: 0, visits: 0, booked: 0, plans: 0, flows: 0, meetings: 0 };

  // ---- 1. 五位虛擬個管師 ----
  const have = (await db.query("SELECT id::int AS id FROM app.staff WHERE demo = 2 ORDER BY id")).rows.map((r) => r.id as number);
  const ids: number[] = [];
  for (let i = 0; i < DEMO_MANAGERS.length; i++) {
    if (have[i]) {
      await db.query("UPDATE app.staff SET active = true, role = 'manager', display_name = $1 WHERE id = $2", [DEMO_MANAGERS[i], have[i]]);
      ids.push(have[i]!);
    } else {
      const r = await db.query(
        `INSERT INTO app.staff (username, display_name, role, demo, active) VALUES ($1, $2, 'manager', 2, true)
         ON CONFLICT (username) DO UPDATE SET demo = 2, active = true, display_name = EXCLUDED.display_name RETURNING id::int AS id`,
        [`demo-staff-${i + 1}`, DEMO_MANAGERS[i]],
      );
      ids.push(r.rows[0]!.id);
    }
  }
  stats.managers = ids.length;
  // 全部有指派的虛擬個案平均分給 5 位；工作紀錄的負責人跟著換
  const cases = (await db.query("SELECT id::int AS id FROM app.cases WHERE demo = 1 AND owner_id IS NOT NULL ORDER BY id")).rows;
  for (let i = 0; i < cases.length; i++) await db.query("UPDATE app.cases SET owner_id = $1 WHERE id = $2", [ids[i % ids.length], cases[i]!.id]);
  const follow = (t: string, col: string, extra = "") =>
    db.query(`UPDATE app.${t} r SET ${col} = x.owner_id FROM app.cases x WHERE x.id = r.case_id AND x.demo = 1 AND x.owner_id IS NOT NULL ${extra}`);
  await follow("calls", "staff_id");
  await follow("appointments", "staff_id");
  await follow("notes", "staff_id");
  await follow("flows", "staff_id");
  await follow("messages", "staff_id", "AND r.direction = 'staff'");
  const demoIds = (await db.query("SELECT id::int AS id FROM app.staff WHERE demo > 0")).rows.map((r) => r.id as number);
  // 沒連結個案的流程（新案）：原本掛在展示帳號名下的分給前兩位
  const orphan = (await db.query("SELECT id::int AS id FROM app.flows WHERE case_id IS NULL AND staff_id = ANY($1::bigint[]) ORDER BY id", [demoIds])).rows;
  for (let i = 0; i < orphan.length; i++) await db.query("UPDATE app.flows SET staff_id = $1 WHERE id = $2", [ids[i % ids.length], orphan[i]!.id]);

  const m0 = monthFirst(today);
  const T = simTools(ctx, ids, rand, stats);
  const { workdays, at, visit } = T;
  const pastDays = workdays(m0, today).filter((d) => d < today || nowHm >= "10:00");
  const complete = (force: boolean) => T.complete({ days: pastDays, force, ...SETUP_RATES });
  await complete(false);

  // ---- 3. 排行程：下個月要家訪的約一半先約在下個月上旬；每人兩場內部會議 ----
  const next = addMonths(m0, 1);
  const early = workdays(next, addDays(next, 13));
  const soon = workdays(addDays(today, 1), addDays(today, 14));
  for (const owner of ids) {
    const ov = await workOverview(ctx, ADMIN, next.slice(0, 7), owner);
    for (const r of ov.cases as Row[]) {
      if (r.work.home.status === "due" && early.length && rand() < 0.5) {
        await visit(r.id, owner, "home", at(pick(early)), "confirmed", "半年家訪", null, null);
        stats.booked += 1;
      }
    }
    for (const title of ["個案研討會", "B單位聯繫會議"]) {
      if (!soon.length) break;
      await db.query(
        `INSERT INTO app.appointments (kind, person, starts_at, duration, place, note, staff_note, status, created_by, staff_id)
         VALUES ('other', $1, ${local("$2")}, 60, '機構／辦公室', '', '', 'confirmed', 'staff', $3)`,
        [title, at(pick(soon), 13, 16), owner],
      );
      stats.meetings += 1;
    }
  }

  // ---- 4. 確認沒有逾期（有的話強制完成一次） ----
  const overdue = async () => (await alertItems(ctx, ADMIN, { levels: ["overdue"] })).filter((x) => ids.includes(x.owner_id)).length;
  if ((await overdue()) > 0) await complete(true);
  const left = await alertItems(ctx, ADMIN, {});
  const mine = left.filter((x) => ids.includes(x.owner_id));
  return {
    ...stats,
    remaining: {
      overdue: mine.filter((x) => x.level === "overdue").length,
      urgent: mine.filter((x) => x.level === "urgent").length,
      warn: mine.filter((x) => x.level === "warn").length,
    },
  };
}
