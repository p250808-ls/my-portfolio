/** 個案流程進度圖（docs/18）：/api/cases/:id/progress 的步驟狀態、日期、期限、核准日未填、手動日期、權限。需要 TEST_DATABASE_URL。 */
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { clock } from "../src/appts.js";
import type { Identity } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { CoreClient } from "../src/core.js";
import { clearWorkSettings } from "../src/work/days.js";

const url = process.env.TEST_DATABASE_URL;
const config = loadConfig({ INTERNAL_TOKEN: "t", WEB_ORIGINS: "http://localhost:5173" });
const ids: Record<string, Identity> = {
  m1: { uid: "u-m1", email: "m1@example.org", emailVerified: true },
  m2: { uid: "u-m2", email: "m2@example.org", emailVerified: true },
  demo: { uid: "u-demo", emailVerified: false },
};
const verify = async (t: string) => {
  const id = ids[t];
  if (!id) throw new Error("bad token");
  return id;
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const at = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +s.slice(11, 13), +s.slice(14, 16)) - 8 * 3600_000;
const SET = { holidays: ["2026-11-25"], makeup_days: [], work_params: {}, push_enabled: true, push_time: "08:30" };
const realNow = clock.now;
afterEach(() => {
  clock.now = realNow;
});

type Step = { key: string; label: string; state: string; date: string | null; sub: string; deadline: string | null; level: string | null; manual?: boolean; edit: any; children?: Step[] };  
type Track = { key: string; kind: string; done: boolean; steps: Step[] };

describe.skipIf(!url)("/api/cases/:id/progress", () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    clock.now = () => at("2026-11-23 09:00"); // 週一
    clearWorkSettings();
    await pool.query(
      `TRUNCATE app.staff, app.cases, app.appointments, app.calls, app.flows, app.flow_logs, app.plans, app.audit, app.settings
       RESTART IDENTITY CASCADE`,
    );
    await pool.query(`INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true')`);
    await pool.query(`INSERT INTO app.staff (id, username, display_name, role, email, firebase_uid, demo, active) VALUES
      (2, 'm1', '甲', 'manager', 'm1@example.org', NULL, 0, true),
      (3, 'm2', '乙', 'manager', 'm2@example.org', NULL, 0, true),
      (4, 'demo-account', '展示', 'manager', NULL, 'u-demo', 1, true)`);
    await pool.query(`INSERT INTO app.cases (id, line_user_id, display_name, owner_id, plan_base) VALUES
      (1, 'U1', '王小明', 2, '2026-05-10'), (2, 'U2', '陳美麗', 3, NULL)`);
  });

  function app() {
    const fake = (async (input: string) => {
      const path = input.replace("http://core", "");
      if (path === "/internal/settings/work") return json(SET);
      if (path === "/internal/liff/whoami") return json({ staff: { id: 2, display_name: "甲", role: "manager", demo: 0 } });
      return json({ detail: "nope" }, 404);
    }) as unknown as typeof fetch;
    const verifyLiff = async (t: string) => (t === "tok-line" ? "U" + "a".repeat(32) : Promise.reject(new Error("bad")));
    return createApp({ config, pool, verify, verifyLiff, core: new CoreClient("http://core", "t", fake) });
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
  const tracks = async (who: string, id: number) => ((await get(who, `/api/cases/${id}/progress`))[1] as { tracks: Track[] }).tracks;
  const byKey = (t: Track) => Object.fromEntries(t.steps.map((s) => [s.key, s]));

  async function newCase() {
    await pool.query(`INSERT INTO app.flows (id, kind, case_id, staff_id, start_on) VALUES (1, 'new_case', 1, 2, '2026-11-18')`);
    await pool.query(`INSERT INTO app.appointments (id, case_id, kind, starts_at, place, status, created_by, staff_id, created_at)
      VALUES (1, 1, 'new', '2026-11-20 10:00+08', '到府訪視', 'done', 'staff', 2, '2026-11-18 15:00+08')`);
    await pool.query(`INSERT INTO app.plans (case_id, title, updated_at) VALUES (1, '照顧計畫', '2026-11-20 16:00+08')`);
  }

  it("新案：每一步的日期、期限；送出後沒填生效日但已派案＝核准標 nodate；派案各項標派案日", async () => {
    await newCase();
    let [t] = await tracks("m1", 1);
    expect(t!.kind).toBe("new_case");
    let s = byKey(t!);
    expect(s.start).toMatchObject({ state: "done", date: "2026-11-18" });
    expect(s.book).toMatchObject({ state: "done", date: "2026-11-18", sub: "約 11/20 10:00" });
    expect(s.visit).toMatchObject({ state: "done", date: "2026-11-20", appt_id: 1 });
    expect(s.write).toMatchObject({ state: "done", date: "2026-11-20" });
    // 派案日隔天起 3 個工作日（19、20、23）→ 今天到期
    expect(s.send).toMatchObject({ state: "current", deadline: "2026-11-23", level: "urgent" });
    expect(s.send.edit).toMatchObject({ via: "plan", appt_id: 1, field: "plan_sent_on" });
    expect(s.approve!.state).toBe("todo");
    expect(s.refer!.state).toBe("todo");

    // 送出計畫（沒填生效日）→ 核准等待照專
    expect((await post("m1", "/api/appointments/1/plan", { plan_sent_on: "2026-11-21" }))[0]).toBe(200);
    s = byKey((await tracks("m1", 1))[0]!);
    expect(s.send).toMatchObject({ state: "done", date: "2026-11-21" });
    expect(s.approve).toMatchObject({ state: "wait", sub: "已等 2 天" });

    // 已經在派案 B單位 → 核准日沒填，標 nodate；各項服務各自標派案日
    await pool.query(`INSERT INTO app.flows (id, kind, case_id, staff_id, start_on, data) VALUES (2, 'refer_b', 1, 2, '2026-11-22',
      '{"items": [{"name": "居服", "done_on": "2026-11-23"}, {"name": "交通接送", "done_on": null}]}')`);
    [t] = await tracks("m1", 1);
    s = byKey(t!);
    expect(s.approve).toMatchObject({ state: "nodate", date: null, sub: "未填生效日" });
    expect(s.refer).toMatchObject({ state: "current", sub: "核定 11/22" });
    expect(s.refer!.children!.map((c) => [c.label, c.state, c.date])).toEqual([
      ["居服", "done", "2026-11-23"],
      ["交通接送", "current", null],
    ]);
    expect(s.refer!.children![1]!.edit).toMatchObject({ via: "flow", action: "item", index: 1 });
    expect(t!.done).toBe(false);
    // 派案已經畫在新案裡，不另外畫一條
    expect((await tracks("m1", 1)).map((x) => x.kind)).toEqual(["new_case"]);
  });

  it("今日待辦的進度標示：還沒做完的流程、目前這一步；看不到的個案略過；參數不對 400", async () => {
    await newCase();
    const [st, body] = await get("m1", "/api/today/progress?cases=1,2");
    expect(st).toBe(200);
    expect(body.progress).toEqual({ 1: [{ kind: "new_case", label: "新案", n: 4, total: 7, step: "送出計畫", level: "urgent" }] });
    expect((await get("m1", "/api/today/progress?cases=1,abc"))[0]).toBe(400);
    expect((await get("m1", "/api/today/progress?cases="))[1]).toEqual({ progress: {} });
    // 手機版（LINE 綁定的個管師）：同樣的規則
    const r = await app().request("/api/liff/schedule/staff/today/progress?cases=1,2", { headers: { authorization: "Bearer tok-line" } });
    expect(await r.json()).toEqual(body);
  });

  it("手動日期：只有沒有原始欄位的步驟可以填；不能填未來；可以清除；展示帳號不能改；別人的個案 404", async () => {
    await newCase();
    await pool.query("DELETE FROM app.plans");
    let s = byKey((await tracks("m1", 1))[0]!);
    expect(s.write).toMatchObject({ state: "current", edit: { via: "manual", track: "new_case:1", step: "write" } });
    const [st, body] = await post("m1", "/api/cases/1/progress", { track: "new_case:1", step: "write", date: "2026-11-21" });
    expect(st).toBe(200);
    s = byKey((body as { tracks: Track[] }).tracks[0]!);
    expect(s.write).toMatchObject({ state: "done", date: "2026-11-21", manual: true });
    expect(await post("m1", "/api/cases/1/progress", { track: "new_case:1", step: "send", date: "2026-11-21" })).toEqual([
      400, { error: "這一步的日期請到原本的地方修改" },
    ]);
    expect((await post("m1", "/api/cases/1/progress", { track: "new_case:1", step: "write", date: "2026-11-24" }))[0]).toBe(400);
    expect((await post("m1", "/api/cases/1/progress", { track: "new_case:9", step: "write", date: "2026-11-21" }))[0]).toBe(404);
    expect((await post("m1", "/api/cases/1/progress", { track: "new_case:1", step: "write", date: null }))[0]).toBe(200);
    expect(byKey((await tracks("m1", 1))[0]!).write!.state).toBe("current");
    expect((await post("demo", "/api/cases/1/progress", { track: "new_case:1", step: "write", date: "2026-11-21" }))[0]).toBe(403);
    expect((await get("m2", "/api/cases/1/progress"))[0]).toBe(404);
    const a = (await pool.query("SELECT action, detail FROM app.audit WHERE action = 'progress_date' ORDER BY id")).rows;
    expect(a.map((r) => r.detail)).toEqual(["new_case:1 write 2026-11-21", "new_case:1 write （清除）"]);
  });

  it("流程打勾完成但某一步沒有紀錄：用打勾日", async () => {
    await pool.query(`INSERT INTO app.flows (id, kind, case_id, staff_id, start_on, done_on) VALUES (1, 'new_case', 1, 2, '2026-11-18', '2026-11-21')`);
    const s = byKey((await tracks("m1", 1))[0]!);
    expect([s.book!.date, s.visit!.date, s.write!.date, s.send!.date]).toEqual(["2026-11-21", "2026-11-21", "2026-11-21", "2026-11-21"]);
    expect(s.approve).toMatchObject({ state: "wait" });
  });

  it("單獨的派案 B單位、計畫異動通知：照專核定 → 派案（各項分岔、各自標日期）", async () => {
    await pool.query(`INSERT INTO app.flows (id, kind, case_id, staff_id, start_on, data) VALUES
      (1, 'refer_b', 2, 3, '2026-11-20', '{"items": [{"name": "居服", "done_on": "2026-11-21"}, {"name": "日照", "done_on": null}]}'),
      (2, 'plan_change', 2, 3, '2026-11-19', '{"items": [{"name": "通知家屬", "done_on": "2026-11-20"}]}')`);
    const ts = await tracks("m2", 2);
    expect(ts.map((t) => [t.key, t.kind])).toEqual([
      ["refer_b:1", "refer_b"],
      ["plan_change:2", "plan_change"],
    ]);
    const r = byKey(ts[0]!);
    expect(r.approve).toMatchObject({ label: "照專核定", state: "done", date: "2026-11-20", edit: { via: "flow", flow_id: 1, field: "start_on" } });
    // 核定日隔天起 5 個工作日：23、24、26、27、30（11/25 國定假日）
    expect(r.refer).toMatchObject({ state: "current", deadline: "2026-11-30" });
    expect(r.refer!.children!.map((c) => [c.label, c.state, c.date])).toEqual([
      ["居服", "done", "2026-11-21"],
      ["日照", "current", null],
    ]);
    const c = byKey(ts[1]!);
    expect(c.approve).toMatchObject({ label: "照專簽核異動", date: "2026-11-19" });
    expect(c.refer).toMatchObject({ label: "通知 B單位／個案", state: "done", date: "2026-11-20" });
    expect(ts[1]!.done).toBe(true);
  });

  it("出院準備：預定、電話聯繫（次數）、實際出院、訪視與計畫的期限（日曆日）", async () => {
    await pool.query(`INSERT INTO app.flows (id, kind, case_id, staff_id, data) VALUES (1, 'discharge', 2, 3,
      '{"planned_on": "2026-11-20", "actual_on": "2026-11-21", "hospital": "某醫院"}')`);
    await pool.query(`INSERT INTO app.flow_logs (flow_id, staff_id, at, who, text) VALUES (1, 3, '2026-11-19 10:00+08', '社工', '預計週五出院')`);
    const [t] = await tracks("m2", 2);
    const s = byKey(t!);
    expect(t!.kind).toBe("discharge");
    expect(s.planned).toMatchObject({ state: "done", date: "2026-11-20" });
    expect(s.call).toMatchObject({ state: "done", date: "2026-11-19", sub: "1 次" });
    expect(s.out).toMatchObject({ state: "done", date: "2026-11-21", edit: { via: "flow", action: "actual" } });
    expect(s.care).toMatchObject({ state: "current", deadline: "2026-11-24" });
  });

  it("半年家訪：家訪月份到了、還沒約；結案的個案不顯示", async () => {
    const [t] = await tracks("m1", 1);
    const s = byKey(t!);
    expect(t!.kind).toBe("home");
    expect(s.due).toMatchObject({ state: "done", date: "2026-11-01", sub: "應家訪 2026/11" });
    expect(s.book).toMatchObject({ state: "current", deadline: "2026-11-30" });
    expect(s.visit!.state).toBe("todo");
    await pool.query("UPDATE app.cases SET closed_at = now() WHERE id = 1");
    expect(await tracks("m1", 1)).toEqual([]);
  });
});
