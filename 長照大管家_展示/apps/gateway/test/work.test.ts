/** 工作管理（⑤）：工作日與期限、預警等級、流程狀態、推播時間窗（純規則），以及 API 的權限、寫入與推播（需要 TEST_DATABASE_URL）。
 * 新舊逐項比對（固定多個「今天」）在 eval/compare_work.py。 */
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { clock } from "../src/appts.js";
import type { Identity } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { CoreClient } from "../src/core.js";
import { DEMO_DENY } from "../src/routes/cases.js";
import { pushDue, pyRound } from "../src/work/alerts.js";
import {
  addMonths,
  addWorkdays,
  calLevel,
  clearWorkSettings,
  dueLevel,
  isoDate,
  isWorkday,
  monthRange,
  params,
  type Hs,
  type WorkSettings,
} from "../src/work/days.js";
import { flowStatus } from "../src/work/flows.js";
import { reviewStatus, type WorkCtx } from "../src/work/work.js";

const HS: Hs = { holidays: new Set(["2026-12-25", "2027-01-01"]), makeup: new Set(["2026-12-19"]) };
const SET: WorkSettings = { holidays: [...HS.holidays], makeup_days: [...HS.makeup], work_params: {}, push_enabled: true, push_time: "08:30" };
const ctxAt = (now: string, s: WorkSettings = SET): WorkCtx =>
  ({ db: null as never, today: now.slice(0, 10), now, hs: HS, p: params(s), settings: s }) as WorkCtx;

describe("工作日與期限", () => {
  it("工作日：週末、國定假日不算；補班日算", () => {
    expect(isWorkday("2026-12-24", HS)).toBe(true); // 四
    expect(isWorkday("2026-12-25", HS)).toBe(false); // 國定假日
    expect(isWorkday("2026-12-26", HS)).toBe(false); // 六
    expect(isWorkday("2026-12-19", HS)).toBe(true); // 補班（六）
    expect(addWorkdays("2026-12-24", 3, HS)).toBe("2026-12-30"); // 跳過 25 與週末
    expect(addWorkdays("2026-12-17", 3, HS)).toBe("2026-12-21"); // 18、19（補班）、21
  });
  it("預警等級：剩 2 個工作日（含今天）起紅色；過期＝逾期", () => {
    expect(dueLevel("2026-12-30", "2026-12-24", HS, 2)).toEqual([4, "warn"]);
    expect(dueLevel("2026-12-30", "2026-12-29", HS, 2)).toEqual([2, "urgent"]);
    expect(dueLevel("2026-12-30", "2026-12-31", HS, 2)).toEqual([0, "overdue"]);
    expect(calLevel("2026-12-28", "2026-12-26", 2)).toEqual([3, "warn"]);
    expect(calLevel("2026-12-28", "2026-12-27", 2)).toEqual([2, "urgent"]);
  });
  it("月份：加減月份取月底、月份格式不對用本月", () => {
    expect(addMonths("2026-08-31", 6)).toBe("2027-02-28");
    expect(addMonths("2026-01-15", -2)).toBe("2025-11-15");
    expect(monthRange("2026-12", "2026-11-20")).toEqual(["2026-12-01", "2027-01-01"]);
    expect(monthRange("2026-1", "2026-11-20")).toEqual(["2026-01-01", "2026-02-01"]);
    expect(monthRange("abc", "2026-11-20")).toEqual(["2026-11-01", "2026-12-01"]);
    expect(monthRange("", "2026-11-20")).toEqual(["2026-11-01", "2026-12-01"]);
  });
  it("日期格式（同 date.fromisoformat）與參數（沒設用預設）", () => {
    expect(isoDate("2026-11-20T10:00")).toBe("2026-11-20");
    expect(isoDate("20261120")).toBe("2026-11-20");
    expect(isoDate("2026-11-31")).toBeNull();
    expect(isoDate("2026-1-5")).toBeNull();
    expect(params(SET)).toMatchObject({ plan_days: 3, refer_days: 5, urgent_left: 2, month_red_day: 20 });
    expect(params({ ...SET, work_params: { plan_days: "5", urgent_left: 3 } })).toMatchObject({ plan_days: 5, urgent_left: 3 });
    expect([pyRound(2.5), pyRound(3.5), pyRound(66.666), pyRound(0.5)]).toEqual([2, 4, 67, 0]);
  });
});

describe("流程狀態與複評", () => {
  const f = (o: Record<string, unknown>) => ({ id: 1, kind: "new_case", case_id: 1, start_on: null, data: {}, done_on: null, ...o });
  it("新案：派案日隔天起 3 個工作日；自動完成", () => {
    const ctx = ctxAt("2026-12-28 09:00");
    const s = flowStatus(ctx, f({ start_on: "2026-12-24" }), null).status;
    expect(s).toMatchObject({ deadline: "2026-12-30", left: 3, level: "warn", done: null });
    expect(flowStatus(ctx, f({ start_on: "2026-12-24" }), "2026-12-29").status).toMatchObject({ level: null, done: "2026-12-29", auto_done: "2026-12-29" });
  });
  it("出院準備：期限內有假日就提早紅色；預定出院日已過要確認", () => {
    const ctx = ctxAt("2026-12-23 09:00");
    const s = flowStatus(ctx, f({ kind: "discharge", data: { actual_on: "2026-12-23" } }), null).status;
    expect(s.deadline).toBe("2026-12-26");
    expect(s.level).toBe("urgent");
    expect(s.hint).toContain("期限內有假日（12/25（五）、12/26（六））");
    const p = flowStatus(ctxAt("2026-12-24 09:00"), f({ kind: "discharge", data: { planned_on: "2026-12-22" } }), null).status;
    expect(p).toMatchObject({ level: "urgent", deadline: null });
    expect(p.hint).toBe("預定 12/22 出院已過，請打電話確認是否已出院、實際出院日");
    expect(flowStatus(ctx, f({ kind: "discharge", data: {} }), null).status.hint).toBe("還沒有預定出院日，醫院通知後請記錄");
  });
  it("派案 B單位：全部勾完＝完成；事件依類型", () => {
    const ctx = ctxAt("2026-12-28 09:00");
    const items = [{ name: "居服", done_on: "2026-12-24" }, { name: "交通", done_on: "2026-12-28" }];
    expect(flowStatus(ctx, f({ kind: "refer_b", start_on: "2026-12-21", data: { items } }), null).status).toMatchObject({ done: "2026-12-28", level: null });
    const half = [{ name: "居服", done_on: "2026-12-24" }, { name: "交通", done_on: null }];
    const s = flowStatus(ctx, f({ kind: "refer_b", start_on: "2026-12-21", data: { items: half } }), null).status;
    expect(s).toMatchObject({ deadline: "2026-12-29", left: 2, level: "urgent" });
    expect(s.hint).toBe("照專核定日隔天起 5 個工作日內派案給 B單位；還沒完成：交通");
    const ev = flowStatus(ctx, f({ kind: "event", data: { type: "special" } }), null);
    expect([ev.kind_label, ev.status.level]).toEqual(["特殊案況（家暴／高風險家庭／緊急安置）", "urgent"]);
  });
  it("複評：滿一年前一個月起等待照專通知；超過一個月＝等待較久", () => {
    const v = [{ kind: "review", starts_at: "2025-12-10 10:00", plan_effective: null }];
    expect(reviewStatus(v, null, null, [], "2026-10-31")).toMatchObject({ status: "later", due: "2026-12" });
    expect(reviewStatus(v, null, null, [], "2026-11-01")).toMatchObject({ status: "waiting" });
    expect(reviewStatus(v, null, null, [], "2027-01-11")).toMatchObject({ status: "long" });
    expect(reviewStatus([], null, null, [], "2026-11-01")).toBeNull();
  });
  it("推播時間窗：工作日 08:30 起 2 小時內", () => {
    expect(pushDue(ctxAt("2026-12-24 08:29"))).toBe(false);
    expect(pushDue(ctxAt("2026-12-24 08:30"))).toBe(true);
    expect(pushDue(ctxAt("2026-12-24 10:29"))).toBe(true);
    expect(pushDue(ctxAt("2026-12-24 10:30"))).toBe(false);
    expect(pushDue(ctxAt("2026-12-25 09:00"))).toBe(false); // 國定假日
    expect(pushDue(ctxAt("2026-12-26 09:00"))).toBe(false); // 週六
    expect(pushDue(ctxAt("2026-12-19 09:00"))).toBe(true); // 補班
    expect(pushDue(ctxAt("2026-12-24 09:00", { ...SET, push_enabled: false }))).toBe(false);
    expect(pushDue(ctxAt("2026-12-24 07:05", { ...SET, push_time: "07:00" }))).toBe(true);
  });
});

// ---------------- API（需要資料庫） ----------------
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
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const at = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +s.slice(11, 13), +s.slice(14, 16)) - 8 * 3600_000;
const realNow = clock.now;
afterEach(() => {
  clock.now = realNow;
});

describe.skipIf(!url)("/api/work、/api/flows、推播", () => {
  let pool: pg.Pool;
  let pushes: unknown[];
  let pushReply: () => Response;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    clock.now = () => at("2026-11-23 09:00"); // 週一
    clearWorkSettings();
    pushes = [];
    pushReply = () => json({ sent: 1, failed: [], unbound: [] });
    await pool.query(
      `TRUNCATE app.staff, app.cases, app.messages, app.appointments, app.calls, app.flows, app.flow_logs, app.push_log,
                app.delegations, app.audit, app.settings RESTART IDENTITY CASCADE`,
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

  function app() {
    const fake = (async (input: string, init?: RequestInit) => {
      const path = input.replace("http://core", "");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (path === "/internal/settings/work") return json({ ...SET, holidays: ["2026-11-25"] });
      if (path === "/internal/line/push_texts") {
        pushes.push(body);
        return pushReply();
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
  const audits = async () => (await pool.query("SELECT staff_id::int, action, case_id::int, detail FROM app.audit ORDER BY id")).rows;

  it("工作統計：手動上次計畫生效日起算 6 個月；電訪完成；權限", async () => {
    let [st, w] = await get("m1", "/api/work");
    expect(st).toBe(200);
    expect(w.summary).toMatchObject({ cases: 1, phone_done: 0, phone_todo: 1, home_due: 1, home_todo: 1, alert_urgent: 1 });
    expect(w.cases[0].work.home).toMatchObject({ status: "due", due: "2026-11", basis: "2026-05-10", level: "urgent" });
    expect(w.cases[0].work.phone).toMatchObject({ status: "todo", level: "urgent" });
    expect(await get("m1", "/api/work?owner=3")).toEqual([403, { error: "只能看自己的統計" }]);
    expect((await get("admin", "/api/work?owner=3"))[1].summary.cases).toBe(1);
    expect((await get("admin", "/api/work"))[1].unassigned).toEqual([]); // 個案 3 是個管師甲綁定的 LINE，不算未指派

    expect(await post("m1", "/api/cases/1/calls", { called_at: "2026-11-23 09:10", result: "done" })).toEqual([400, { error: "電訪時間不能是未來" }]);
    expect(await post("m1", "/api/cases/1/calls", { called_at: "2026-11-23 9:00", result: "x" })).toEqual([400, { error: "請選擇電訪結果" }]);
    [st, w] = await post("m1", "/api/cases/1/calls", { called_at: "2026-11-23T08:30", result: "done", note: " 好 " });
    expect([st, w.call]).toMatchObject([200, { case_id: 1, staff_id: 2, called_at: "2026-11-23 08:30", result: "done", note: "好", keyed_on: null }]);
    expect(await post("m2", "/api/cases/1/calls", { called_at: "2026-11-23 08:30", result: "done" })).toEqual([404, { error: "找不到個案或沒有權限" }]);
    [, w] = await get("m1", "/api/cases/1/work");
    expect(w.work.phone).toMatchObject({ done: true, status: "done", level: null, attempts: 1 });
    // AA02：11/23 電訪 → 隔天起 3 個工作日（11/25 國定假日）＝ 11/27
    expect(w.work.keyin).toEqual([{ call_id: 1, called_at: "2026-11-23 08:30", deadline: "2026-11-27", left: 4, level: "warn" }]);
    expect(await post("demo", "/api/cases/1/calls", { called_at: "2026-11-23 08:30", result: "done" })).toEqual([403, { error: DEMO_DENY }]);
    expect((await audits()).map((a) => [a.action, a.detail])).toEqual([
      ["call_log", "2026-11-23 08:30 完成"],
      ["denied", ""],
    ]);
  });

  it("AA02 登打與照顧計畫送出：逾期要填說明", async () => {
    await pool.query(`INSERT INTO app.calls (case_id, staff_id, called_at, result) VALUES (1, 2, '2026-11-10 10:00+08', 'done')`);
    await pool.query(`INSERT INTO app.appointments (case_id, kind, starts_at, place, status, created_by, staff_id)
      VALUES (1, 'home', '2026-11-16 10:00+08', '到府訪視', 'done', 'staff', 2)`);
    expect(await post("m1", "/api/calls/1/keyin", { keyed_on: "2026-11-20" })).toEqual([
      400, { error: "已超過登打期限（11/13），請填寫逾期說明（評鑑會看）" },
    ]);
    let [st, b] = await post("m1", "/api/calls/1/keyin", { keyed_on: "2026-11-20", late_reason: "系統當機" });
    expect([st, b.call.keyed_on, b.call.keyin_late_reason]).toEqual([200, "2026-11-20", "系統當機"]);
    expect(await post("m1", "/api/calls/1/keyin", { keyed_on: "2026-11-30" })).toEqual([400, { error: "登打日期不能是未來" }]);
    [, b] = await get("m1", "/api/cases/1/work");
    expect(b.work.plan).toMatchObject({ appt_id: 1, visit_on: "2026-11-16", deadline: "2026-11-19", level: "overdue", overdue: true });
    expect(await post("m1", "/api/appointments/1/plan", { plan_sent_on: "2026-11-15" })).toEqual([400, { error: "送出日期不能早於家訪日期" }]);
    [st, b] = await post("m1", "/api/appointments/1/plan", { plan_sent_on: "2026-11-19", plan_effective: "2026-11-20", late_reason: "x" });
    expect([st, b.appointment.plan_sent_on, b.appointment.plan_effective, b.appointment.plan_late_reason]).toEqual([200, "2026-11-19", "2026-11-20", null]);
    [, b] = await get("m1", "/api/cases/1/work");
    expect(b.work.plan).toBeNull();
    expect(b.work.home).toMatchObject({ status: "done", basis: "2026-11-20", basis_src: "上次計畫生效日", due: "2027-05" });
    expect(b.work.phone.status).toBe("done"); // 11/10 已電訪完成（家訪當月本來也免電訪）
    expect(await post("m1", "/api/cases/1/plan_base", { plan_base: "2026-12-01" })).toEqual([400, { error: "上次計畫生效日不能是未來" }]);
    expect((await audits()).map((a) => a.detail)).toEqual([
      "2026-11-10 10:00 電訪 登打 2026-11-20（逾期，已填說明）",
      "#1 送出 2026-11-19 生效 2026-11-20",
    ]);
  });

  it("流程：新增、電話通知、實際出院日、完成、權限；行事曆期限", async () => {
    expect(await post("m1", "/api/flows", { kind: "x" })).toEqual([400, { error: "請選擇流程類型" }]);
    expect(await post("m1", "/api/flows", { kind: "discharge" })).toEqual([400, { error: "請選擇個案" }]);
    expect(await post("m1", "/api/flows", { kind: "discharge", case_id: 2 })).toEqual([403, { error: "沒有這位個案的權限" }]);
    let [st, b] = await post("m1", "/api/flows", { kind: "discharge", case_id: 1, planned_on: "2026-11-24", hospital: "某醫院" });
    expect(st).toBe(200);
    expect(b.flow).toMatchObject({ id: 1, staff_id: 2, cancelled: 0, data: { planned_on: "2026-11-24", actual_on: null, hospital: "某醫院" } });
    expect(b.flow.logs).toMatchObject([{ who: "某醫院", planned_on: "2026-11-24", text: "建立時記錄的預定出院日" }]);
    expect(b.flow.status).toMatchObject({ level: "urgent", hint: "預定 11/24 出院，請先準備；出院後 3 天內有假日（11/25（三）），要更提前安排" });
    [, b] = await post("m1", "/api/flows/1", { action: "log", at: "2026-11-23 08:00", planned_on: "2026-11-26", who: "照專" });
    expect(b.flow.logs.length).toBe(2);
    expect(b.flow.status.hint).toContain("出院後 3 天內有假日（11/28（六）、11/29（日））");
    expect(await post("m1", "/api/flows/1", { action: "actual", actual_on: "2026-11-24" })).toEqual([
      400, { error: "實際出院日不能是未來（還沒出院請記在「預定出院日」）" },
    ]);
    [, b] = await post("m1", "/api/flows/1", { action: "actual", actual_on: "2026-11-22" });
    expect(b.flow.status).toMatchObject({ deadline: "2026-11-25", left: 3, level: "urgent" }); // 期限內 11/25 是假日
    expect(await post("m2", "/api/flows/1", { action: "done" })).toEqual([404, { error: "找不到這筆流程或沒有權限" }]);
    [, b] = await get("m1", "/api/deadlines?start=2026-11-01&end=2026-11-30");
    expect(b.items).toMatchObject([{ kind: "flow", case_id: 1, label: "出院準備", deadline: "2026-11-25", flow_id: 1 }]);
    [, b] = await post("m1", "/api/flows", { kind: "new_case", person: "張先生", start_on: "2026-11-20" });
    expect(b.flow).toMatchObject({ case_id: null, person: "張先生", status: { deadline: "2026-11-26", level: "warn" } });
    [, b] = await get("m1", "/api/flows");
    expect(b.flows.map((f: { id: number }) => f.id)).toEqual([1, 2]);
    expect(b.cases.map((x: { id: number }) => x.id)).toEqual([1]);
    expect((await get("m2", "/api/flows"))[1].flows).toEqual([]);
    [, b] = await post("m1", "/api/flows/1", { action: "done", done_on: "2026-11-23", note: "完成" });
    expect(b.flow.status).toMatchObject({ done: "2026-11-23", level: null });
    expect((await get("m1", "/api/flows"))[1].flows.map((f: { id: number }) => f.id)).toEqual([2]);
    expect((await get("m1", "/api/flows?done=1"))[1].flows.map((f: { id: number }) => f.id)).toEqual([2, 1]);
    expect((await audits()).map((a) => a.detail)).toEqual([
      "#1 出院準備", "#1 出院準備 log", "#1 出院準備 actual", "#2 新案 張先生", "#1 出院準備 done",
    ]);
  });

  it("儀表板只給管理員；推播預覽與每日推播（一天一次、時間窗、token）", async () => {
    expect(await get("m1", "/api/dashboard")).toEqual([403, { error: "只有管理員可以使用" }]);
    let [st, b] = await get("admin", "/api/dashboard");
    expect(st).toBe(200);
    expect(b.staff.map((x: { name: string }) => x.name)).toEqual(["乙", "甲"]); // 同舊系統 SQLite：依字碼排序
    expect(b.staff[1]).toMatchObject({ cases: 1, alert_urgent: 1, phone_rate: 0, home_rate: 0 });
    expect(b.alerts.map((x: { kind: string; case_id: number }) => [x.kind, x.case_id])).toEqual([["phone", 1], ["home", 1], ["phone", 2]]);
    expect(b.params.plan_days).toMatchObject({ value: 3, default: 3 });

    [, b] = await post("admin", "/api/push/preview", {});
    expect(b.messages).toEqual([
      {
        staff_id: 2,
        name: "甲",
        text: "⏰ 工作預警（11/23）\n您有 2 件紅色預警，請優先處理：\n・王小明｜本月電訪（AA02）未完成（期限 11/30）\n・王小明｜半年家訪・本月還沒約（期限 11/30）\n\n詳細內容請看後台或圖文選單「行事曆 → 本月工作」。",
      },
    ]);
    expect(await post("admin", "/api/push/preview", { send: 1 })).toEqual([400, { error: "您還沒綁定 LINE，或今天沒有紅色預警可以傳" }]);

    const run = (token = "t") => app().request("/internal/daily-push/run", { method: "POST", headers: { "x-internal-token": token } });
    expect((await run("bad")).status).toBe(404);
    clock.now = () => at("2026-11-23 08:29");
    expect(await (await run()).json()).toEqual({ due: false, sent: 0 });
    clock.now = () => at("2026-11-23 08:30");
    pushReply = () => json({ detail: "沒有設定 LINE 金鑰" }, 503);
    expect((await run()).status).toBe(502); // 沒送出 → 放掉今天的紀錄，下一輪再試
    expect((await pool.query("SELECT count(*)::int AS n FROM app.push_log")).rows[0].n).toBe(0);
    pushReply = () => json({ sent: 1, failed: [], unbound: [] });
    expect(await (await run()).json()).toEqual({ due: true, sent: 1, failed: [], unbound: [] });
    expect(await (await run()).json()).toEqual({ due: true, already: true, sent: 0 });
    expect(pushes.length).toBe(2);
    // 2026-11-30 起另送字卡內容（core 畫成 LINE 字卡）
    expect(pushes[1].messages[0].card).toEqual({
      date: "11/23",
      lead: "您有 2 件紅色預警，請優先處理：",
      sections: [
        {
          title: "",
          note: "",
          more: "",
          items: [
            { name: "王小明", what: "本月電訪（AA02）未完成", tail: "期限 11/30", overdue: false },
            { name: "王小明", what: "半年家訪・本月還沒約", tail: "期限 11/30", overdue: false },
          ],
        },
      ],
      foot: "詳細內容請看後台或圖文選單「行事曆 → 本月工作」。",
    });
    expect((await pool.query("SELECT day::text, detail FROM app.push_log")).rows).toEqual([
      { day: "2026-11-23", detail: "送出 1、失敗 0、未綁定 0" },
    ]);
    clock.now = () => at("2026-11-25 09:00"); // 國定假日
    expect(await (await run()).json()).toEqual({ due: false, sent: 0 });

    // 虛擬資料每日模擬（2026-11-29）：10:00 前不跑；沒有虛擬資料就記「沒有虛擬資料」；同一天只跑一次；外網 404
    await pool.query("DELETE FROM app.job_state WHERE key = 'demo_daily'");
    const sim = (token = "t") => app().request("/internal/demo-daily/run", { method: "POST", headers: { "x-internal-token": token } });
    expect((await sim("bad")).status).toBe(404);
    clock.now = () => at("2026-11-24 09:59");
    expect(await (await sim()).json()).toEqual({ due: false });
    clock.now = () => at("2026-11-24 10:00");
    expect(await (await sim()).json()).toEqual({ due: true, skipped: "沒有虛擬資料" });
    expect(await (await sim()).json()).toEqual({ due: true, already: true });
    expect((await pool.query("SELECT value FROM app.job_state WHERE key = 'demo_daily'")).rows[0].value).toEqual({
      day: "2026-11-24",
      at: "2026-11-24 10:00",
      skipped: "沒有虛擬資料",
    });

    // 未指派負責人員的個案也推給管理員（2026-11-30）：不含個管師自己綁定的 LINE、虛擬個案、已封鎖的
    clock.now = () => at("2026-11-23 08:30");
    await pool.query(`INSERT INTO app.cases (id, line_user_id, display_name, alias, owner_id, followed, unread, demo, created_at) VALUES
      (5, 'U5', '管理員的 LINE', '', NULL, true, 0, 0, '2026-11-01'),
      (6, 'U6', '林阿姨', '', NULL, true, 2, 0, '2026-11-22 10:00+08'),
      (7, 'U7', '虛擬', '', NULL, true, 0, 1, '2026-11-22'),
      (8, 'U8', '封鎖了', '', NULL, false, 0, 0, '2026-11-22')`);
    await pool.query("UPDATE app.staff SET line_case_id = 5 WHERE id = 1");
    expect((await get("admin", "/api/work"))[1].unassigned.map((x: { id: number }) => x.id)).toEqual([6, 7]); // 今日待辦的提醒照舊含虛擬個案
    [, b] = await post("admin", "/api/push/preview", {});
    expect(b.messages.find((m: { staff_id: number }) => m.staff_id === 1).text).toContain(
      "【未指派負責人員】1 位，請到後台「個案 → 未指派」指定個管師\n・林阿姨（11/22 加入，未讀 2 則）",
    );
  });
});
