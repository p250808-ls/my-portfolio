/** 📋 今日待辦的時間軸與週行事曆（新功能，docs/14）：時間窗、每週合計、容量、待排入、權限（需要 TEST_DATABASE_URL）。 */
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { clock } from "../src/appts.js";
import type { Identity } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { CoreClient } from "../src/core.js";
import { clearWorkSettings, type WorkSettings } from "../src/work/days.js";
import { capacityOf, mondayOf } from "../src/work/planner.js";

const url = process.env.TEST_DATABASE_URL;
const config = loadConfig({ INTERNAL_TOKEN: "t", WEB_ORIGINS: "http://localhost:5173" });
const ids: Record<string, Identity> = {
  admin: { uid: "u-admin", email: "admin@example.org", emailVerified: true },
  m1: { uid: "u-m1", email: "m1@example.org", emailVerified: true },
  m2: { uid: "u-m2", email: "m2@example.org", emailVerified: true },
  demo: { uid: "u-demo", emailVerified: false },
};
const verify = async (t: string) => {
  const id = ids[t];
  if (!id) throw new Error("bad token");
  return id;
};
const SET: WorkSettings = { holidays: ["2026-11-25"], makeup_days: [], work_params: {}, push_enabled: true, push_time: "08:30" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const at = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +s.slice(11, 13), +s.slice(14, 16)) - 8 * 3600_000;
const realNow = clock.now;
afterEach(() => {
  clock.now = realNow;
});

describe.skipIf(!url)("/api/today/timeline、/api/today/week", () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    clock.now = () => at("2026-11-23 09:00"); // 週一；每月 20 號起電訪、家訪是紅色
    clearWorkSettings();
    await pool.query(
      `TRUNCATE app.staff, app.cases, app.messages, app.appointments, app.calls, app.flows, app.flow_logs, app.push_log,
                app.delegations, app.audit, app.settings, app.work_snooze, app.todos RESTART IDENTITY CASCADE`,
    );
    await pool.query(`INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true')`);
    await pool.query(`INSERT INTO app.staff (id, username, display_name, role, email, demo, active) VALUES
      (1, 'admin', '管理員', 'admin', 'admin@example.org', 0, true),
      (2, 'm1', '甲', 'manager', 'm1@example.org', 0, true),
      (3, 'm2', '乙', 'manager', 'm2@example.org', 0, true),
      (4, 'demo-account', '展示', 'manager', NULL, 1, true)`);
    await pool.query("UPDATE app.staff SET firebase_uid = 'u-demo' WHERE id = 4");
    await pool.query(`INSERT INTO app.cases (id, line_user_id, display_name, alias, owner_id, followed, plan_base) VALUES
      (1, 'U1', '王小明', '', 2, true, '2026-05-10'), (2, 'U2', '陳美麗', '陳○○', 3, true, NULL),
      (3, 'U3', '甲的 LINE', '', NULL, true, NULL)`);
    await pool.query("UPDATE app.staff SET line_case_id = 3 WHERE id = 2");
    await pool.query(`SELECT setval(pg_get_serial_sequence('app.cases', 'id'), 3)`);
  });

  const pushes: unknown[] = [];
  function app() {
    const fake = (async (input: string, init?: RequestInit) => {
      const path = input.replace("http://core", "");
      if (path === "/internal/settings/work") return json(SET);
      if (path === "/internal/line/push_texts") {
        pushes.push(JSON.parse(String(init?.body)));
        return json({ sent: 1, failed: [], unbound: [] });
      }
      return json({ detail: "nope" }, 404);
    }) as unknown as typeof fetch;
    return createApp({ config, pool, verify, core: new CoreClient("http://core", "t", fake) });
  }
  const get = async (who: string, path: string) => {
    const r = await app().request(path, { headers: { authorization: `Bearer ${who}` } });
    return [r.status, await r.json()] as [number, any];  
  };
  const post = async (who: string, path: string, body: unknown) => {
    const r = await app().request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${who}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return [r.status, await r.json()] as [number, any];  
  };

  type Bar = { kind: string; start: string; end: string; level: string | null; item?: unknown; snooze?: unknown; booked_on?: string | null };
  const bars = (t: { rows: { case_id: number; bars: Bar[] }[] }, id: number) =>
    t.rows.find((r) => r.case_id === id)?.bars.map((b) => [b.kind, b.start, b.end, b.level]);

  it("時間軸：家訪、電訪、計畫送出的時間窗與等級；每週合計；延後；權限", async () => {
    const [st, t] = await get("m1", "/api/today/timeline");
    expect(st).toBe(200);
    expect([t.start, t.end, t.weeks]).toEqual(["2026-11-23", "2027-01-17", 8]);
    // 王小明：11 月應家訪（紅）、本月電訪（紅）；家訪那個月以後每月電訪是未來的時間窗（null）
    expect(bars(t, 1)).toEqual([
      ["home", "2026-11-23", "2026-11-30", "urgent"],
      ["phone", "2026-11-23", "2026-11-30", "urgent"],
      ["phone", "2026-12-01", "2026-12-31", null],
      ["phone", "2027-01-01", "2027-01-17", null],
    ]);
    expect(t.rows.map((r: { case_id: number }) => r.case_id)).toEqual([1]);
    expect(t.week_totals.slice(0, 3)).toEqual([2, 3, 1]);
    // 有對應的今日待辦可以直接處理
    expect(t.rows[0].bars[0].item).toMatchObject({ kind: "home", case_id: 1, level: "urgent" });
    // 家訪做完、送出照顧計畫期限 3 個工作日（11/25 國定假日）＝11/26，今天起還有 3 個工作日（注意）
    await pool.query(`INSERT INTO app.appointments (case_id, kind, starts_at, duration, status, created_by, staff_id)
      VALUES (1, 'home', '2026-11-20 10:00+08', 60, 'done', 'staff', 2)`);
    const t2 = (await get("m1", "/api/today/timeline"))[1];
    expect(bars(t2, 1)).toContainEqual(["plan", "2026-11-23", "2026-11-26", "warn"]);
    expect(bars(t2, 1)!.filter((b) => b[0] === "home")).toEqual([]); // 本月已家訪；下次是 5 月，超出 8 週
    // 延後：那一段標成延後中，每週合計不算
    expect((await post("m1", "/api/today/snooze", { kind: "plan", ref_id: 1, until_on: "2026-11-30", reason: "等醫師意見" }))[0]).toBe(200);
    const t3 = (await get("m1", "/api/today/timeline"))[1];
    expect(t3.rows[0].bars.find((b: Bar) => b.kind === "plan")?.snooze).toMatchObject({ reason: "等醫師意見" });
    expect(t3.week_totals[0]).toBe(t2.week_totals[0] - 1);
    // 管理員：自己（沒有個案）、全機構、指定人員；個管師的 owner 被忽略；往後翻
    expect((await get("admin", "/api/today/timeline"))[1].rows).toEqual([]);
    const all = (await get("admin", "/api/today/timeline?owner=all"))[1];
    expect([all.scope, all.rows.map((r: { case_id: number }) => r.case_id).sort()]).toEqual(["all", [1, 2]]);
    expect((await get("admin", "/api/today/timeline?owner=3"))[1].rows.map((r: { case_id: number }) => r.case_id)).toEqual([2]);
    expect((await get("admin", "/api/today/timeline?owner=x"))[1].rows).toEqual([]);
    expect((await get("m2", "/api/today/timeline?owner=all"))[1].rows.map((r: { case_id: number }) => r.case_id)).toEqual([2]);
    expect((await get("m1", "/api/today/timeline?from=2027-01-20"))[1].start).toBe("2027-01-18");
    expect((await get("demo", "/api/today/timeline"))[0]).toBe(200);
  });

  it("時間軸：複評等待照專通知、等太久是紅色", async () => {
    // 上次計畫生效日 2025-11-10 → 滿一年複評 2026-11；時間窗 10/1～11/30
    await pool.query("UPDATE app.cases SET plan_base = '2025-11-10' WHERE id = 1");
    const t = (await get("m1", "/api/today/timeline"))[1];
    expect(bars(t, 1)).toContainEqual(["review", "2026-11-23", "2026-11-30", null]);
    expect(bars(t, 1)!.filter((b) => b[0] === "home")).toEqual([]); // 複評期間不催家訪
    await pool.query("UPDATE app.cases SET plan_base = '2025-09-10' WHERE id = 1");
    expect(bars((await get("m1", "/api/today/timeline"))[1], 1)).toContainEqual(["review", "2026-11-23", "2026-11-23", "overdue"]);
  });

  it("週行事曆：每天的行程、電訪、容量；假日；待排入；權限", async () => {
    await pool.query(`INSERT INTO app.appointments (case_id, kind, starts_at, duration, status, created_by, staff_id) VALUES
      (1, 'other', '2026-11-24 10:00+08', 90, 'confirmed', 'staff', 2),
      (1, 'other', '2026-11-24 14:00+08', 60, 'cancelled', 'staff', 2),
      (2, 'other', '2026-11-24 10:00+08', 60, 'confirmed', 'staff', 3),
      (NULL, 'other', '2026-11-26 09:00+08', 30, 'confirmed', 'staff', 2)`);
    await pool.query(`INSERT INTO app.calls (case_id, staff_id, called_at, result) VALUES
      (1, 2, '2026-11-23 08:30+08', 'no_answer'), (1, 2, '2026-11-23 08:40+08', 'busy')`);
    const [st, w] = await get("m1", "/api/today/week?start=2026-11-25");
    expect(st).toBe(200);
    expect([w.start, w.end, w.capacity]).toEqual(["2026-11-23", "2026-11-29", { day_minutes: 480, call_minutes: 10 }]);
    const d = (i: number) => w.days[i];
    expect([d(0).calls, d(0).minutes, d(0).pct]).toEqual([2, 20, 4]);
    expect([d(1).appointments.length, d(1).minutes, d(1).pct]).toEqual([1, 90, 19]); // 已取消、別人的不算
    expect([d(2).holiday, d(2).workday, d(2).pct]).toEqual([true, false, null]);
    expect([d(3).appointments.length, d(3).minutes]).toEqual([1, 30]); // 沒連結個案、自己建立的
    expect([d(5).workday, d(5).pct]).toEqual([false, null]);
    expect(w.pending).toMatchObject([{ case_id: 1, kind: "home", level: "urgent" }]);
    // 延後的家訪不放進待排入
    await post("m1", "/api/today/snooze", { kind: "home", case_id: 1, until_on: "2026-11-30", reason: "住院" });
    expect((await get("m1", "/api/today/week"))[1].pending).toEqual([]);
    // 管理員：預設自己、指定人員；週行事曆沒有「全機構」
    expect((await get("admin", "/api/today/week"))[1].days[1].appointments).toEqual([]);
    expect((await get("admin", "/api/today/week?owner=3"))[1].days[1].minutes).toBe(60);
    expect((await get("admin", "/api/today/week?owner=all"))[1].days).toEqual([]);
    expect((await get("m2", "/api/today/week?owner=2"))[1].days[1].minutes).toBe(60); // 個管師只看自己
  });

  it("容量設定的預設與範圍、週一", () => {
    expect(capacityOf(undefined)).toEqual({ day_minutes: 480, call_minutes: 10 });
    expect(capacityOf({ day_minutes: 420, call_minutes: 0 })).toEqual({ day_minutes: 420, call_minutes: 10 });
    expect([mondayOf("2026-11-29"), mondayOf("2026-11-23"), mondayOf("2026-12-01")]).toEqual(["2026-11-23", "2026-11-23", "2026-11-30"]);
  });
});
