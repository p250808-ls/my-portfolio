/** 虛擬資料「每天的模擬」（2026-11-29 使用者要求）：讓展示資料每天都有人在做事，而不是停在按「產生」的那一天。
 *
 * cron「reminders」每 5 分鐘呼叫 /internal/demo-daily/run；每天 10:00 以後第一次呼叫時跑一次（job_state「demo_daily」記今天跑過）。
 * 只動虛擬資料（cases.demo＝1、staff.demo＝2），沒有虛擬資料就不做事。
 *  1. 時間已過的行程（家訪、複評、內部會議）標成完成。
 *  2. 工作日：用和「產生」同一套規則完成今天的工作，比例調低（電訪、家訪、送計畫、登打分散在整個月），少數留著讓今日待辦有東西；
 *     每月最後一個工作日全部做完（月底沒打的電訪隔月會變成逾期）。
 *  3. 新個案：工作日 0～2 位（總數少於 95 位多一點、多於 105 位少一點），指派給負責個案最少的個管師，
 *     開一筆「新案」流程（派案日＝今天），並約好 1～2 個工作日內的家訪。
 *  4. 結案：工作日約 0～1 位（總數多就多結一點），原因死亡、住院、遷出、其他。
 *  5. 出院準備：工作日約一半的日子新增一筆（預定 2～6 天後出院）；預定日到了記實際出院、出院後去訪視並完成。
 *  6. 每週第一個工作日：替還沒約的本月家訪約一部分在接下來兩週，每人一場內部會議。
 *  最後確認沒有逾期（有的話強制完成一次）。結果記在 job_state，管理頁「展示帳號與測試資料」看得到。 */
import type { Staff } from "../auth.js";
import { closeCase, sysMsg } from "../routes/caseClosure.js";
import { alertItems } from "./alerts.js";
import { addDays, addWorkdays, isWorkday, monthEnd } from "./days.js";
import { simTools, type Rates, type SimStats } from "./demo_sim.js";
import { createFlow, updateFlow } from "./flows.js";
import { local, workOverview, type Db, type Row, type WorkCtx } from "./work.js";

export const DAILY_KEY = "demo_daily";
/** 每天的比例：一個月約 20 個工作日，電訪每天 12%，月底前約九成完成；其他一兩天內處理 */
export const DAILY_RATES: Rates = { phone: 0.12, home: 0.1, homeBook: 0.5, plan: 0.5, keyin: 0.5 };
/** 虛擬個案大約維持的總數（同「產生」的 100 位） */
export const TARGET = 100;
/** 每天幾點以後跑（10:00 前「今天」的時間大多還沒到，不能記成已完成） */
export const RUN_AFTER = "10:00";

// 姓名、暱稱（同 core/demo_data.py）
const SURNAMES = [..."陳林黃張李王吳劉蔡楊許鄭謝郭洪曾邱廖賴徐周葉蘇莊呂江何蕭羅高潘簡朱鍾彭游詹胡施沈余盧梁趙顏柯翁魏孫戴"];
const GIVEN_OLD = ["阿嬌", "金枝", "秀英", "玉蘭", "春美", "美雲", "麗華", "淑貞", "月娥", "碧霞", "素珍", "寶珠", "阿土", "火旺",
  "金水", "清山", "文雄", "國良", "正雄", "添福", "榮輝", "志明", "建國", "萬益", "明德", "天賜", "坤成", "進財"];
const NICK = ["小芳", "阿傑", "Amy", "Kevin", "雅婷", "怡君", "家豪", "宗翰", "佩珊", "Jenny", "志偉", "淑芬", "Ted", "小雯",
  "美玲", "冠宇", "欣怡", "Leo", "思妤", "建宏", "Vicky", "柏翰", "郁婷", "阿明", "Annie", "俊傑"];
const REL = ["女兒", "兒子", "媳婦", "孫女", "孫子", "女婿", "配偶"];
const HOSPITALS = ["桃園醫院出院準備", "聖保祿醫院出院準備", "長庚醫院出院準備", "天晟醫院出院準備", "敏盛醫院出院準備"];
const DISCHARGE_NOTES = ["跌倒骨折住院，出院後需要輔具與居服", "肺炎住院，出院後體力較差", "中風住院，出院後需要復能服務"];
const CLOSE: [string, string][] = [
  ["death", "家屬來電告知個案過世"],
  ["hospital", "長期住院，暫停服務"],
  ["moved", "搬到外縣市與子女同住"],
  ["other", "家屬決定入住機構"],
  ["death", ""],
  ["moved", "遷居臺北市，已轉介當地照管中心"],
];
const CLOSE_LABEL: Record<string, string> = { death: "死亡", hospital: "住院", moved: "遷出", other: "其他" };
const MEETINGS = ["個案研討會", "B單位聯繫會議", "督導會議"];
const ADMIN: Staff = { id: 0, display_name: "模擬", role: "admin", demo: 0 };

export interface DailyResult extends SimStats {
  day: string;
  done_appts: number;
  new_cases: number;
  closed: number;
  discharge_new: number;
  discharge_out: number;
  discharge_done: number;
  open_cases: number;
  remaining: { overdue: number; urgent: number; warn: number };
}

/** 今天還沒跑過才回 true（同時記下「今天跑過」，多個 gateway 同時呼叫也只有一個會跑）。 */
export async function claimDemoDaily(db: Db, today: string): Promise<boolean> {
  const r = await db.query(
    `INSERT INTO app.job_state (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
       WHERE app.job_state.value->>'day' IS DISTINCT FROM $3
     RETURNING key`,
    [DAILY_KEY, JSON.stringify({ day: today, running: true }), today],
  );
  return !!r.rowCount;
}

/** 週一開始的週數（同一週的兩天會一樣）。 */
const weekNo = (d: string) => Math.floor((Date.parse(`${d}T00:00:00Z`) / 86_400_000 + 3) / 7);

/** target：大約維持的虛擬個案數（測試用小一點才會結案）。 */
export async function demoDaily(ctx: WorkCtx, rand: () => number = Math.random, target = TARGET): Promise<DailyResult | { skipped: string }> {
  const { db, today, hs } = ctx;
  const managers = (
    await db.query<Staff>(
      "SELECT id::int AS id, display_name, role, demo FROM app.staff WHERE demo = 2 AND active AND deleted_at IS NULL ORDER BY id",
    )
  ).rows;
  const openCount = async () =>
    (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM app.cases WHERE demo = 1 AND closed_at IS NULL")).rows[0]!.n;
  if (!managers.length || !(await openCount())) return { skipped: "沒有虛擬資料" };
  const ids = managers.map((m) => m.id);
  const byId = new Map(managers.map((m) => [m.id, m]));
  const stats: DailyResult = {
    day: today,
    managers: ids.length,
    calls: 0,
    keyins: 0,
    visits: 0,
    booked: 0,
    plans: 0,
    flows: 0,
    meetings: 0,
    done_appts: 0,
    new_cases: 0,
    closed: 0,
    discharge_new: 0,
    discharge_out: 0,
    discharge_done: 0,
    open_cases: 0,
    remaining: { overdue: 0, urgent: 0, warn: 0 },
  };
  const T = simTools(ctx, ids, rand, stats);
  const { pick, workdays, at, visit } = T;
  const work = isWorkday(today, hs);
  // 這次可以記「完成」的日子：今天（工作日）或上一個工作日
  let day = today;
  while (!isWorkday(day, hs)) day = addDays(day, -1);

  // ---- 1. 時間已過的行程標成完成 ----
  const done = await db.query(
    `UPDATE app.appointments a SET status = 'done'
      WHERE a.staff_id = ANY($1::bigint[]) AND a.status IN ('confirmed', 'requested')
        AND a.starts_at + make_interval(mins => a.duration) <= ${local("$2")}
        AND (a.case_id IS NULL OR EXISTS (SELECT 1 FROM app.cases x WHERE x.id = a.case_id AND x.demo = 1))`,
    [ids, ctx.now],
  );
  stats.done_appts = done.rowCount ?? 0;

  if (work) {
    // ---- 2. 今天的工作：每月最後一個工作日把本月該做的全部做完（不然隔月會變成上個月的逾期） ----
    let lastWd = monthEnd(today);
    while (!isWorkday(lastWd, hs)) lastWd = addDays(lastWd, -1);
    await T.complete({ days: [today], force: today === lastWd, ...DAILY_RATES });

    // ---- 3. 新個案 ----
    const open = await openCount();
    const nNew = open < target - 5 ? pick([1, 1, 2]) : open > target + 5 ? pick([0, 0, 1]) : pick([0, 1, 1, 2]);
    const used = new Set((await db.query("SELECT alias FROM app.cases WHERE demo = 1")).rows.map((r) => r.alias as string));
    const soon = workdays(addDays(today, 1), addWorkdays(today, 2, hs));
    for (let i = 0; i < nNew; i++) {
      let elder = "";
      for (let k = 0; k < 50 && (!elder || used.has(elder)); k++) elder = pick(SURNAMES) + pick(GIVEN_OLD);
      if (used.has(elder)) break;
      used.add(elder);
      const owner = (
        await db.query<{ id: number }>(
          `SELECT s.id::int AS id FROM app.staff s
             LEFT JOIN app.cases x ON x.owner_id = s.id AND x.demo = 1 AND x.closed_at IS NULL
            WHERE s.id = ANY($1::bigint[]) GROUP BY s.id ORDER BY count(x.id), s.id LIMIT 1`,
          [ids],
        )
      ).rows[0]!.id;
      const rel = pick(REL);
      const hex = Math.floor(rand() * 16 ** 6)
        .toString(16)
        .padStart(6, "0");
      const cid = (
        await db.query<{ id: number }>(
          `INSERT INTO app.cases (line_user_id, display_name, alias, status, owner_id, followed, created_at, demo)
           VALUES ($1, $2, $3, 'open', $4, true, ${local("$5")}, 1) RETURNING id::int AS id`,
          [`demo-n${today.replace(/-/g, "")}-${hex}`, `${pick(NICK)}（${rel}）`, elder, owner, `${today} 09:00`],
        )
      ).rows[0]!.id;
      const q = `您好，我是${elder}的${rel}，照專說會有個管師跟我們聯絡，請問接下來要怎麼做？`;
      await db.query(`INSERT INTO app.messages (case_id, direction, kind, text, created_at) VALUES ($1, 'in', 'text', $2, ${local("$3")})`, [
        cid,
        q,
        `${today} 09:10`,
      ]);
      await db.query(
        `INSERT INTO app.messages (case_id, direction, staff_id, kind, text, created_at) VALUES ($1, 'staff', $2, 'text', $3, ${local("$4")})`,
        [cid, owner, "您好，我是負責的個管師，這兩天會先打電話跟您約家訪時間。", `${today} 09:40`],
      );
      await db.query(`UPDATE app.cases SET last_at = ${local("$2")}, last_preview = $3, unread = 0 WHERE id = $1`, [cid, `${today} 09:40`, q.slice(0, 60)]);
      await createFlow(ctx, byId.get(owner)!, { kind: "new_case", case_id: cid, start_on: today, note: "照管中心派案" });
      if (soon.length) {
        await visit(cid, owner, "home", at(pick(soon)), "confirmed", "新案家訪（初評、擬定照顧計畫）", null, null);
        stats.booked += 1;
      }
      stats.new_cases += 1;
    }

    // ---- 4. 結案 ----
    const open2 = await openCount();
    const nClose = open2 > target + 5 ? pick([1, 2]) : open2 < target - 5 ? 0 : pick([0, 0, 1]);
    const closable = (
      await db.query<{ id: number; owner_id: number }>(
        `SELECT x.id::int AS id, x.owner_id::int AS owner_id FROM app.cases x
          WHERE x.demo = 1 AND x.closed_at IS NULL AND x.owner_id = ANY($1::bigint[]) AND x.created_at < now() - interval '60 days'
            AND NOT EXISTS (SELECT 1 FROM app.flows f WHERE f.case_id = x.id AND f.done_on IS NULL AND NOT f.cancelled)
            AND NOT EXISTS (SELECT 1 FROM app.staff s WHERE s.line_case_id = x.id)
          ORDER BY x.id`,
        [ids],
      )
    ).rows;
    for (let i = 0; i < nClose && closable.length; i++) {
      const c = closable.splice(Math.floor(rand() * closable.length), 1)[0]!;
      const [reason, note] = pick(CLOSE);
      await closeCase(db, c.id, c.owner_id, reason, note);
      // 還沒到的行程取消（結案後不再列入工作）
      await db.query("UPDATE app.appointments SET status = 'cancelled' WHERE case_id = $1 AND status IN ('confirmed', 'requested')", [c.id]);
      await sysMsg(db, c.id, `結案：${CLOSE_LABEL[reason]}${note ? `（${note}）` : ""}・${byId.get(c.owner_id)?.display_name ?? ""}`);
      stats.closed += 1;
    }

    // ---- 5. 出院準備：約一半的工作日新增一筆 ----
    if (rand() < 0.5) {
      const cand = (
        await db.query<{ id: number; owner_id: number }>(
          `SELECT x.id::int AS id, x.owner_id::int AS owner_id FROM app.cases x
            WHERE x.demo = 1 AND x.closed_at IS NULL AND x.owner_id = ANY($1::bigint[]) AND x.created_at < now() - interval '14 days'
              AND NOT EXISTS (SELECT 1 FROM app.flows f WHERE f.case_id = x.id AND f.done_on IS NULL AND NOT f.cancelled)
            ORDER BY x.id`,
          [ids],
        )
      ).rows;
      if (cand.length) {
        const c = pick(cand);
        await createFlow(ctx, byId.get(c.owner_id)!, {
          kind: "discharge",
          case_id: c.id,
          planned_on: addDays(today, 2 + Math.floor(rand() * 5)),
          hospital: pick(HOSPITALS),
          note: pick(DISCHARGE_NOTES),
        });
        stats.discharge_new += 1;
      }
    }
  }

  // 出院準備的進度（日曆日，每天都看）：預定日到了記實際出院；工作日去訪視並完成（期限快到一定做）
  const dis = (
    await db.query<{ id: number; case_id: number; staff_id: number; data: Row }>(
      `SELECT f.id::int AS id, f.case_id::int AS case_id, f.staff_id::int AS staff_id, f.data FROM app.flows f
         JOIN app.cases x ON x.id = f.case_id AND x.demo = 1
        WHERE f.kind = 'discharge' AND f.done_on IS NULL AND NOT f.cancelled AND f.staff_id = ANY($1::bigint[])`,
      [ids],
    )
  ).rows;
  for (const f of dis) {
    const s = byId.get(f.staff_id)!;
    const planned = (f.data?.planned_on as string | undefined) || undefined;
    let actual = (f.data?.actual_on as string | undefined) || undefined;
    if (!actual && planned && planned <= today) {
      await updateFlow(ctx, s, f.id, { action: "actual", actual_on: planned });
      actual = planned;
      stats.discharge_out += 1;
    }
    if (actual && work && actual < today && (rand() < 0.6 || addDays(actual, ctx.p.discharge_days) <= addDays(today, 1))) {
      await visit(f.case_id, f.staff_id, "home", at(day), "done", "出院後訪視", null, null);
      await updateFlow(ctx, s, f.id, { action: "done", done_on: day < actual ? actual : day });
      stats.visits += 1;
      stats.discharge_done += 1;
    }
  }

  // ---- 6. 每週第一個工作日：排接下來兩週的家訪與會議 ----
  if (work) {
    let prev = addDays(today, -1);
    while (!isWorkday(prev, hs)) prev = addDays(prev, -1);
    if (weekNo(prev) !== weekNo(today)) {
      const next2 = workdays(addDays(today, 1), addDays(today, 14));
      for (const owner of ids) {
        const ov = await workOverview(ctx, ADMIN, "", owner);
        for (const r of ov.cases as Row[]) {
          if (r.work.home.status === "due" && next2.length && rand() < 0.4) {
            await visit(r.id, owner, "home", at(pick(next2)), "confirmed", "半年家訪", null, null);
            stats.booked += 1;
          }
        }
        if (next2.length) {
          await db.query(
            `INSERT INTO app.appointments (kind, person, starts_at, duration, place, note, staff_note, status, created_by, staff_id)
             VALUES ('other', $1, ${local("$2")}, 60, '機構／辦公室', '', '', 'confirmed', 'staff', $3)`,
            [pick(MEETINGS), at(pick(next2), 13, 16), owner],
          );
          stats.meetings += 1;
        }
      }
    }
  }

  // ---- 7. 確認沒有逾期（有的話強制完成一次；流程逾期標成期限當天完成） ----
  const overdue = async () => (await alertItems(ctx, ADMIN, { levels: ["overdue"] })).filter((x) => ids.includes(x.owner_id)).length;
  if ((await overdue()) > 0) await T.complete({ days: [day], force: true, ...DAILY_RATES });
  const left = (await alertItems(ctx, ADMIN, {})).filter((x) => ids.includes(x.owner_id));
  stats.remaining = {
    overdue: left.filter((x) => x.level === "overdue").length,
    urgent: left.filter((x) => x.level === "urgent").length,
    warn: left.filter((x) => x.level === "warn").length,
  };
  stats.open_cases = await openCount();
  return stats;
}
