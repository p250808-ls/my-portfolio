/** 虛擬資料的模擬工作（2026-11-28）：5 位虛擬個管師、個案平均分配、到期的工作全部完成、真人資料不動（需要 TEST_DATABASE_URL）。 */
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clock } from "../src/appts.js";
import { CoreClient } from "../src/core.js";
import { alertItems } from "../src/work/alerts.js";
import { clearWorkSettings, type WorkSettings } from "../src/work/days.js";
import { DEMO_MANAGERS, prng, simulateDemo } from "../src/work/demo_sim.js";
import { claimDemoDaily, demoDaily, type DailyResult } from "../src/work/demo_daily.js";
import { workCtx } from "../src/work/work.js";

const url = process.env.TEST_DATABASE_URL;
const SET: WorkSettings = { holidays: ["2026-11-25"], makeup_days: [], work_params: {}, push_enabled: true, push_time: "08:30" };
const at = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +s.slice(11, 13), +s.slice(14, 16)) - 8 * 3600_000;
const realNow = clock.now;
const core = new CoreClient("http://core", "t", (async () => new Response(JSON.stringify(SET))) as unknown as typeof fetch);
const ADMIN = { id: 1, display_name: "管理員", role: "admin" as const, demo: 0 };

describe.skipIf(!url)("模擬工作", () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url });
  });
  afterAll(async () => {
    await pool.end();
  });
  afterEach(() => {
    clock.now = realNow;
  });
  beforeEach(async () => {
    clock.now = () => at("2026-11-23 15:00"); // 週一；11/25 國定假日
    clearWorkSettings();
    await pool.query(
      `TRUNCATE app.staff, app.cases, app.messages, app.appointments, app.calls, app.flows, app.flow_logs, app.notes,
                app.settings, app.work_snooze, app.todos RESTART IDENTITY CASCADE`,
    );
    await pool.query(`INSERT INTO app.staff (id, username, display_name, role, demo, active) VALUES
      (1, 'admin', '管理員', 'admin', 0, true), (4, 'demo-account', '展示帳號', 'manager', 1, true),
      (5, 'demo-staff-1', '示範個管師・舊名', 'manager', 2, true)`);
    await pool.query(`SELECT setval(pg_get_serial_sequence('app.staff', 'id'), 5)`);
    await pool.query(`INSERT INTO app.cases (id, line_user_id, display_name, owner_id, plan_base, demo) VALUES
      (1, 'demo-1', '本月該家訪', 5, '2026-05-10', 1), (2, 'demo-2', '家訪逾期', 4, '2026-04-01', 1),
      (3, 'demo-3', '計畫逾期', 5, NULL, 1), (4, 'demo-4', '登打逾期', 5, '2026-08-01', 1),
      (5, 'demo-5', '下個月家訪', 5, '2026-06-15', 1), (6, 'demo-6', '沒指派', NULL, NULL, 1),
      (7, 'U7', '真人個案', 1, '2026-04-01', 0)`);
    await pool.query(`SELECT setval(pg_get_serial_sequence('app.cases', 'id'), 7)`);
    await pool.query(`INSERT INTO app.appointments (case_id, kind, starts_at, duration, status, created_by, staff_id) VALUES
      (3, 'home', '2026-11-10 10:00+08', 60, 'done', 'staff', 5)`);
    await pool.query(`INSERT INTO app.calls (case_id, staff_id, called_at, result) VALUES (4, 5, '2026-11-03 10:00+08', 'done')`);
  });

  it("5 位個管師、平均分配、到期的全部完成、沒有逾期、真人個案不動", async () => {
    const ctx = await workCtx(pool, core);
    const before = (await alertItems(ctx, ADMIN, { levels: ["overdue"] })).filter((x) => x.case_id === 7);
    expect(before.length).toBeGreaterThan(0);
    const r = await simulateDemo(ctx, prng(1));
    expect(r.managers).toBe(5);
    expect(r.remaining.overdue).toBe(0);
    const staff = (await pool.query("SELECT id::int AS id, display_name FROM app.staff WHERE demo = 2 ORDER BY id")).rows;
    expect(staff.map((s) => s.display_name)).toEqual(DEMO_MANAGERS);
    const ids = staff.map((s) => s.id);
    const owners = (await pool.query("SELECT id::int AS id, owner_id::int AS o FROM app.cases ORDER BY id")).rows;
    expect(owners.slice(0, 5).map((x) => x.o)).toEqual(ids); // 依序分給 5 位
    expect([owners[5]!.o, owners[6]!.o]).toEqual([null, 1]); // 沒指派的照舊、真人個案不動
    // 工作紀錄的負責人跟著換
    expect((await pool.query("SELECT staff_id::int AS s FROM app.calls WHERE case_id = 4 ORDER BY id LIMIT 1")).rows[0]!.s).toBe(ids[3]);
    // 逾期的計畫在期限內送出、逾期的登打補上
    const p = (await pool.query("SELECT plan_sent_on::text AS s FROM app.appointments WHERE case_id = 3 AND starts_at < '2026-11-11'")).rows[0]!;
    expect(p.s! <= "2026-11-13").toBe(true);
    expect((await pool.query("SELECT keyed_on::text AS k FROM app.calls WHERE case_id = 4 AND called_at < '2026-11-04'")).rows[0]!.k).not.toBeNull();
    // 家訪逾期的個案：本月補了一次家訪
    expect((await pool.query("SELECT count(*)::int AS n FROM app.appointments WHERE case_id = 2 AND status = 'done'")).rows[0]!.n).toBe(1);
    // 沒有任何未來時間的「完成」紀錄
    expect((await pool.query("SELECT count(*)::int AS n FROM app.calls WHERE called_at > '2026-11-23 15:00+08'")).rows[0]!.n).toBe(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.appointments WHERE status = 'done' AND starts_at > '2026-11-23 15:00+08'")).rows[0]!.n).toBe(0);
    // 每人兩場會議
    expect(r.meetings).toBe(10);
    // 真人個案的逾期照舊
    const after = (await alertItems(ctx, ADMIN, { levels: ["overdue"] })).filter((x) => x.case_id === 7);
    expect(after).toEqual(before);
  });
  it("每天的模擬：連跑一週，新個案有指派與新案流程、出院準備會出院並完成、沒有逾期、真人個案不動", async () => {
    await pool.query("DELETE FROM app.job_state WHERE key = 'demo_daily'");
    const ctx0 = await workCtx(pool, core);
    const before = (await alertItems(ctx0, ADMIN, { levels: ["overdue"] })).filter((x) => x.case_id === 7);
    await simulateDemo(ctx0, prng(1));
    // 案量大於目標才會結案：讓 1、4 兩位建立在很久以前，可以被結案
    await pool.query("UPDATE app.cases SET created_at = '2025-01-01' WHERE demo = 1");
    const ids = (await pool.query("SELECT id::int AS id FROM app.staff WHERE demo = 2 ORDER BY id")).rows.map((r) => r.id as number);
    const days = ["2026-11-24", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-30", "2026-12-01", "2026-12-02"];
    const results: DailyResult[] = [];
    for (const [i, d] of days.entries()) {
      clock.now = () => at(`${d} 10:30`);
      const ctx = await workCtx(pool, core);
      expect(await claimDemoDaily(pool, d)).toBe(true);
      expect(await claimDemoDaily(pool, d)).toBe(false); // 同一天只跑一次
      const r = (await demoDaily(ctx, prng(10 + i), 3)) as DailyResult;
      results.push(r);
      expect(r.remaining.overdue).toBe(0);
      // 沒有未來時間的「完成」
      expect((await pool.query("SELECT count(*)::int AS n FROM app.calls WHERE called_at > $1::timestamp AT TIME ZONE 'Asia/Taipei'", [`${d} 10:30`])).rows[0]!.n).toBe(0);
      expect((await pool.query("SELECT count(*)::int AS n FROM app.appointments WHERE status = 'done' AND starts_at > $1::timestamp AT TIME ZONE 'Asia/Taipei'", [`${d} 10:30`])).rows[0]!.n).toBe(0);
    }
    const sum = (k: keyof DailyResult) => results.reduce((a, r) => a + (r[k] as number), 0);
    // 週六（11/28）不是工作日：沒有新個案、結案、新的出院準備
    expect([results[3]!.new_cases, results[3]!.closed, results[3]!.discharge_new]).toEqual([0, 0, 0]);
    expect(sum("new_cases")).toBeGreaterThan(0);
    expect(sum("closed")).toBeGreaterThan(0);
    // 11/30 是 11 月最後一個工作日：本月電訪全部完成，12/1 起不會有 11 月的逾期
    expect(results[4]!.remaining.overdue).toBe(0);
    const nov = (await alertItems(await workCtx(pool, core), ADMIN, { levels: ["overdue"] })).filter((x) => x.case_id !== 7);
    expect(nov).toEqual([]);
    // 新個案：虛擬、指派給虛擬個管師、有新案流程
    const fresh = (await pool.query("SELECT id::int AS id, owner_id::int AS o FROM app.cases WHERE line_user_id LIKE 'demo-n%'")).rows;
    expect(fresh.length).toBe(sum("new_cases"));
    for (const c of fresh) {
      expect(ids).toContain(c.o);
      expect((await pool.query("SELECT count(*)::int AS n FROM app.flows WHERE case_id = $1 AND kind = 'new_case'", [c.id])).rows[0]!.n).toBe(1);
    }
    // 結案：有結案時間、原因、系統訊息，沒有還沒到的行程
    const closed = (await pool.query("SELECT id::int AS id, close_reason FROM app.cases WHERE closed_at IS NOT NULL")).rows;
    expect(closed.length).toBe(sum("closed"));
    for (const c of closed) {
      expect(c.close_reason).toMatch(/^(death|hospital|moved|other)$/);
      expect((await pool.query("SELECT count(*)::int AS n FROM app.messages WHERE case_id = $1 AND direction = 'system' AND text LIKE '結案：%'", [c.id])).rows[0]!.n).toBe(1);
      expect((await pool.query("SELECT count(*)::int AS n FROM app.appointments WHERE case_id = $1 AND status = 'confirmed'", [c.id])).rows[0]!.n).toBe(0);
    }
    // 出院準備：有新增的話，預定日到了會記實際出院
    if (sum("discharge_new")) {
      const fl = (await pool.query("SELECT data, done_on::text AS done FROM app.flows WHERE kind = 'discharge'")).rows;
      expect(fl.length).toBe(sum("discharge_new"));
      for (const f of fl) if (f.data.planned_on <= "2026-12-02") expect(f.data.actual_on).toBe(f.data.planned_on);
    }
    // 真人個案完全不動
    const after = (await alertItems(await workCtx(pool, core), ADMIN, { levels: ["overdue"] })).filter((x) => x.case_id === 7);
    expect(after.map((x) => x.kind)).toEqual(before.map((x) => x.kind));
    expect((await pool.query("SELECT closed_at, owner_id::int AS o FROM app.cases WHERE id = 7")).rows[0]).toEqual({ closed_at: null, o: 1 });
  });

  it("每天的模擬：沒有虛擬資料就不做事", async () => {
    await pool.query("DELETE FROM app.appointments WHERE case_id IN (SELECT id FROM app.cases WHERE demo = 1)");
    await pool.query("DELETE FROM app.calls WHERE case_id IN (SELECT id FROM app.cases WHERE demo = 1)");
    await pool.query("DELETE FROM app.cases WHERE demo = 1");
    expect(await demoDaily(await workCtx(pool, core), prng(1))).toEqual({ skipped: "沒有虛擬資料" });
  });
});
