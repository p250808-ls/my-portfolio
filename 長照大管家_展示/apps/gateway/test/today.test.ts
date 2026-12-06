/** 📋 今日待辦（新功能，docs/13）：清單、每位個案只留最急的一件、延後處理、推播排除延後中的、權限（需要 TEST_DATABASE_URL）。 */
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { clock } from "../src/appts.js";
import type { Identity } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { CoreClient } from "../src/core.js";
import { DEMO_DENY } from "../src/routes/cases.js";
import { clearWorkSettings, type WorkSettings } from "../src/work/days.js";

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

describe.skipIf(!url)("/api/today", () => {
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
  const pushText = async () => {
    const [, r] = await post("admin", "/api/push/preview", { send: 0 });
    return (r.messages as { staff_id: number; text: string }[]).find((m) => m.staff_id === 2)?.text ?? "";
  };

  it("清單：每位個案只留最急的一件，其他收成 others；件數與推播一致", async () => {
    const [st, t] = await get("m1", "/api/today");
    expect(st).toBe(200);
    expect(t.counts).toEqual({ overdue: 0, urgent: 2, warn: 0, snoozed: 0, ok_cases: 0 });
    expect(t.items).toHaveLength(1);
    expect(t.items[0]).toMatchObject({ case_id: 1, case_name: "王小明", level: "urgent" });
    expect(t.items[0].others).toHaveLength(1);
    const kinds = [t.items[0].kind, t.items[0].others[0].kind].sort();
    expect(kinds).toEqual(["home", "phone"]);
    // 一致性：今日待辦的紅色（逾期＋緊急）＝每日推播的那幾行
    const text = await pushText();
    expect(text.split("\n").filter((l) => l.startsWith("・"))).toHaveLength(t.counts.overdue + t.counts.urgent);
    // 管理員：自己的（沒有負責個案）／全機構
    expect((await get("admin", "/api/today"))[1].items).toEqual([]);
    const all = (await get("admin", "/api/today?scope=all"))[1];
    expect([all.scope, all.items.map((x: { case_id: number }) => x.case_id).sort()]).toEqual(["all", [1, 2]]);
    // 個管師不能看全機構（scope 被忽略）
    expect((await get("m2", "/api/today?scope=all"))[1].items.map((x: { case_id: number }) => x.case_id)).toEqual([2]);
  });

  it("延後：移到延後中、不推播、到期恢復；權限與檢查", async () => {
    const bad = { kind: "phone", case_id: 1, reason: "住院" };
    expect(await post("m1", "/api/today/snooze", { ...bad, until_on: "2026-11-23" })).toEqual([400, { error: "延後日期要在明天到 60 天內" }]);
    expect(await post("m1", "/api/today/snooze", { ...bad, until_on: "2027-01-23" })).toEqual([400, { error: "延後日期要在明天到 60 天內" }]);
    expect(await post("m1", "/api/today/snooze", { ...bad, until_on: "2026-11-30", reason: "  " })).toEqual([400, { error: "請寫延後的原因" }]);
    expect(await post("m1", "/api/today/snooze", { ...bad, kind: "x", until_on: "2026-11-30" })).toEqual([400, { error: "不明的事項" }]);
    expect(await post("m1", "/api/today/snooze", { ...bad, case_id: 2, until_on: "2026-11-30" })).toEqual([404, { error: "找不到這件事或沒有權限" }]);
    expect(await post("demo", "/api/today/snooze", { ...bad, until_on: "2026-11-30" })).toEqual([403, { error: DEMO_DENY }]);

    expect(await post("m1", "/api/today/snooze", { ...bad, until_on: "2026-11-30", reason: " 住院  中 " })).toEqual([200, { id: 1 }]);
    let t = (await get("m1", "/api/today"))[1];
    expect(t.counts).toMatchObject({ urgent: 1, snoozed: 1 });
    expect(t.items.map((x: { kind: string }) => x.kind)).toEqual(["home"]);
    expect(t.snoozed[0]).toMatchObject({ kind: "phone", case_id: 1, snooze: { id: 1, until_on: "2026-11-30", reason: "住院 中", staff_name: "甲" } });
    const text = await pushText();
    expect(text).toContain("王小明｜半年家訪");
    expect(text).not.toContain("王小明｜本月電訪");
    // 儀表板與本月工作的統計照算（期限本身不變）
    expect((await get("m1", "/api/work"))[1].summary.alert_urgent).toBe(1);

    // 再延一次：同一件事只留一筆有效的
    expect(await post("m1", "/api/today/snooze", { ...bad, until_on: "2026-11-27", reason: "改期" })).toEqual([200, { id: 2 }]);
    expect((await pool.query("SELECT id::int, cancelled FROM app.work_snooze ORDER BY id")).rows).toEqual([
      { id: 1, cancelled: true },
      { id: 2, cancelled: false },
    ]);
    // 到了延後的日期 → 自動恢復
    clock.now = () => at("2026-11-27 09:00");
    t = (await get("m1", "/api/today"))[1];
    expect(t.counts).toMatchObject({ snoozed: 0, urgent: 2 });

    // 取消延後：別人不行，本人可以
    clock.now = () => at("2026-11-23 09:00");
    expect(await post("m1", "/api/today/snooze", { ...bad, until_on: "2026-11-30" })).toEqual([200, { id: 3 }]);
    expect(await post("m2", "/api/today/unsnooze", { id: 3 })).toEqual([404, { error: "找不到這筆延後" }]);
    expect(await post("m1", "/api/today/unsnooze", { id: 3 })).toEqual([200, { ok: true }]);
    expect(await post("m1", "/api/today/unsnooze", { id: 3 })).toEqual([404, { error: "找不到這筆延後" }]);
    expect((await get("m1", "/api/today"))[1].counts.snoozed).toBe(0);
    const au = (await pool.query("SELECT action, case_id::int, detail FROM app.audit WHERE action LIKE '%snooze' ORDER BY id")).rows;
    expect(au.map((a) => a.action)).toEqual(["snooze", "snooze", "snooze", "unsnooze"]);
    expect(au[0]).toEqual({ action: "snooze", case_id: 1, detail: "本月電訪 延到 2026-11-30：住院 中" });
  });

  it("自訂待辦：新增、依期限排等級、編輯、完成、刪除；只有本人（或管理員）能改；紅色的會推播", async () => {
    expect(await post("m1", "/api/today/todos", { title: "  ", due_on: "2026-11-24" })).toEqual([400, { error: "請輸入待辦事項" }]);
    expect(await post("m1", "/api/today/todos", { title: "x", due_on: "" })).toEqual([400, { error: "請選擇期限" }]);
    expect(await post("m1", "/api/today/todos", { title: "x", due_on: "2028-01-01" })).toEqual([400, { error: "期限要在前後一年內" }]);
    expect(await post("m1", "/api/today/todos", { title: "x", due_on: "2026-11-24", case_id: 2 })).toEqual([404, { error: "找不到個案或沒有權限" }]);
    expect(await post("demo", "/api/today/todos", { title: "x", due_on: "2026-11-24" })).toEqual([403, { error: DEMO_DENY }]);
    expect(await post("m1", "/api/today/todos", { title: " 回覆 醫院 社工 ", due_on: "2026-11-24", case_id: 1 })).toEqual([200, { id: 1 }]);
    expect(await post("m1", "/api/today/todos", { title: "整理月報", due_on: "2026-12-10" })).toEqual([200, { id: 2 }]);
    expect(await post("m1", "/api/today/todos", { title: "補簽到", due_on: "2026-11-20" })).toEqual([200, { id: 3 }]);
    let t = (await get("m1", "/api/today"))[1];
    const todos = t.items.filter((x: { kind: string }) => x.kind === "todo");
    expect(todos.map((x: { todo_id: number; level: string; label: string; case_name: string }) => [x.todo_id, x.level, x.label, x.case_name])).toEqual([
      [3, "overdue", "補簽到", "（自訂待辦）"],
      [1, "urgent", "回覆 醫院 社工", "王小明"], // 11/24（二）剩 2 個工作日
      [2, "warn", "整理月報", "（自訂待辦）"],
    ]);
    expect(t.counts).toMatchObject({ overdue: 1, urgent: 3, warn: 1 });
    // 個案的系統事項仍收成一件；自訂待辦每筆單獨顯示
    expect(t.items.filter((x: { kind: string; case_id: number }) => x.kind !== "todo" && x.case_id === 1)).toHaveLength(1);
    const text = await pushText();
    expect(text).toContain("（自訂待辦）｜補簽到（已逾期");
    expect(text).toContain("王小明｜回覆 醫院 社工");
    expect(text).not.toContain("整理月報");

    expect(await post("m2", "/api/today/todos/1", { title: "改", due_on: "2026-11-30" })).toEqual([404, { error: "找不到這筆待辦" }]);
    expect(await post("m1", "/api/today/todos/1", { title: "改好了", due_on: "2026-11-30", case_id: null })).toEqual([200, { ok: true }]);
    expect(await post("m1", "/api/today/todos/3/done", { done: true })).toEqual([200, { ok: true }]);
    expect(await post("m1", "/api/today/todos/2/delete", {})).toEqual([200, { ok: true }]);
    expect(await post("m1", "/api/today/todos/2/delete", {})).toEqual([404, { error: "找不到這筆待辦" }]);
    t = (await get("m1", "/api/today"))[1];
    expect(t.items.filter((x: { kind: string }) => x.kind === "todo").map((x: { todo_id: number; label: string; level: string }) => [x.todo_id, x.label, x.level])).toEqual([
      [1, "改好了", "warn"],
    ]);
    // 管理員看全機構時也列出；m2 看不到 m1 的
    expect((await get("admin", "/api/today?scope=all"))[1].items.some((x: { todo_id?: number }) => x.todo_id === 1)).toBe(true);
    expect((await get("m2", "/api/today"))[1].items.some((x: { kind: string }) => x.kind === "todo")).toBe(false);
    const au = (await pool.query("SELECT action FROM app.audit WHERE action LIKE 'todo_%' ORDER BY id")).rows.map((r) => r.action);
    expect(au).toEqual(["todo_create", "todo_create", "todo_create", "todo_update", "todo_done", "todo_delete"]);
  });

  it("電訪、家訪的延後換月就失效", async () => {
    expect((await post("m1", "/api/today/snooze", { kind: "home", case_id: 1, until_on: "2026-12-10", reason: "出國" }))[0]).toBe(200);
    expect((await get("m1", "/api/today"))[1].counts.snoozed).toBe(1);
    clock.now = () => at("2026-12-01 09:00");
    expect((await get("m1", "/api/today"))[1].counts.snoozed).toBe(0);
  });
});
