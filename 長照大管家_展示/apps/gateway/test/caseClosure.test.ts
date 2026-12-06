/** 個案結案、重新開案、長者本人比對、併入舊個案（2026-11-28 使用者要求；新系統新增）。API 部分需要 TEST_DATABASE_URL。 */
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { clock } from "../src/appts.js";
import type { Identity } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { CoreClient } from "../src/core.js";
import { checkElder, openInMonth } from "../src/routes/caseClosure.js";
import { DEMO_DENY } from "../src/routes/cases.js";
import { clearWorkSettings, type WorkSettings } from "../src/work/days.js";

describe("規則", () => {
  it("長者姓名＋出生日期：去空白、生日可空白、格式與範圍", () => {
    expect(checkElder("  王  大明 ", "1940-02-03", "2026-11-23")).toEqual({ elder_name: "王 大明", elder_birth: "1940-02-03" });
    expect(checkElder("王大明", "", "2026-11-23")).toEqual({ elder_name: "王大明", elder_birth: null });
    expect(checkElder("王大明", "1940/02/03", "2026-11-23")).toBe("出生日期格式不正確");
    expect(checkElder("王大明", "1940-02-30", "2026-11-23")).toBe("出生日期格式不正確");
    expect(checkElder("王大明", "2026-11-24", "2026-11-23")).toBe("出生日期不合理");
    expect(checkElder("王大明", "1899-12-31", "2026-11-23")).toBe("出生日期不合理");
  });
  it("開案期間的月份：沒有歷程算開案中；結案後、重開前的月份不算", () => {
    expect(openInMonth([], "2026-01")).toBe(true);
    const eps = [
      { opened_at: "2025-03-01 10:00", closed_at: "2025-09-10 10:00" },
      { opened_at: "2026-02-01 09:00", closed_at: null },
    ];
    expect(["2025-02", "2025-03", "2025-09", "2025-10", "2026-01", "2026-02", "2026-11"].map((m) => openInMonth(eps, m))).toEqual([
      false, true, true, false, false, true, true,
    ]);
  });
});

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
const SET: WorkSettings = { holidays: [], makeup_days: [], work_params: {}, push_enabled: false, push_time: "08:30" };
const at = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +s.slice(11, 13), +s.slice(14, 16)) - 8 * 3600_000;
const realNow = clock.now;
afterEach(() => {
  clock.now = realNow;
});

describe.skipIf(!url)("/api/cases 結案、重新開案、併入", () => {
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
      `TRUNCATE app.staff, app.cases, app.case_episodes, app.messages, app.appointments, app.calls, app.flows, app.case_tags,
                app.delegations, app.audit, app.settings RESTART IDENTITY CASCADE`,
    );
    await pool.query(`INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true')`);
    await pool.query(`INSERT INTO app.staff (id, username, display_name, role, email, firebase_uid, demo, active) VALUES
      (1, 'admin', '管理員', 'admin', 'admin@example.org', NULL, 0, true),
      (2, 'm1', '甲', 'manager', 'm1@example.org', NULL, 0, true),
      (3, 'm2', '乙', 'manager', 'm2@example.org', NULL, 0, true),
      (4, 'demo-account', '展示', 'manager', NULL, 'u-demo', 1, true)`);
    await pool.query(`INSERT INTO app.cases (id, line_user_id, display_name, alias, owner_id, plan_base, unread, created_at) VALUES
      (1, 'U1', '王小明', '王大明（子）', 2, '2026-05-10', 0, '2026-01-05+08'),
      (2, 'U2', '陳美麗', '', 3, NULL, 0, '2026-01-05+08'),
      (3, 'U3', '甲的 LINE', '', NULL, NULL, 0, '2026-01-05+08')`);
    await pool.query("UPDATE app.staff SET line_case_id = 3 WHERE id = 2");
    await pool.query(`INSERT INTO app.messages (case_id, direction, kind, text, created_at) VALUES (1, 'in', 'text', '舊的對話', '2026-02-01 10:00+08')`);
    for (const t of ["staff", "cases"]) await pool.query(`SELECT setval(pg_get_serial_sequence('app.${t}', 'id'), (SELECT max(id) FROM app.${t}))`);
  });

  function app() {
    const fake = (async (input: string) => {
      const path = input.replace("http://core", "");
      if (path === "/internal/settings/work") return json(SET);
      if (path.endsWith("/mark_read")) return json({ ids: [], read_at: "" });
      return json({ detail: "nope" }, 404);
    }) as unknown as typeof fetch;
    return createApp({ config, pool, verify, core: new CoreClient("http://core", "t", fake) });
  }
  const get = async (who: string, path: string): Promise<[number, any]> => {
    const r = await app().request(path, { headers: { authorization: `Bearer ${who}` } });
    return [r.status, await r.json()];
  };
  const post = async (who: string, path: string, body: unknown = {}): Promise<[number, any]> => {
    const r = await app().request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${who}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return [r.status, await r.json()];
  };
  const listIds = async (who: string, qs: string) => ((await get(who, `/api/cases?${qs}`))[1].cases as { id: number }[]).map((c) => c.id);
  const audits = async () => (await pool.query("SELECT staff_id::int, action, case_id::int, detail FROM app.audit WHERE action <> 'view' ORDER BY id")).rows;

  it("結案：不列入工作、列表預設不顯示（有未讀或搜尋才出現）、資料保留、記稽核", async () => {
    expect((await get("m1", "/api/work"))[1].summary.cases).toBe(1);
    expect(await post("m1", "/api/cases/1/close", { reason: "x" })).toEqual([400, { error: "請選擇結案原因" }]);
    expect(await post("m2", "/api/cases/1/close", { reason: "death" })).toEqual([404, { error: "找不到個案或沒有權限" }]);
    expect(await post("demo", "/api/cases/1/close", { reason: "death" })).toEqual([403, { error: DEMO_DENY }]);
    expect(await post("admin", "/api/cases/3/close", { reason: "other" })).toEqual([400, { error: "這是個管師綁定的 LINE 帳號，不能結案" }]);
    expect(await post("m1", "/api/cases/1/close", { reason: "hospital", note: " 住院中 " })).toEqual([200, { ok: true }]);
    expect(await post("m1", "/api/cases/1/close", { reason: "hospital" })).toEqual([400, { error: "這位個案已經結案" }]);

    const [, w] = await get("m1", "/api/work");
    expect(w.summary.cases).toBe(0);
    expect(await listIds("admin", "scope=all")).toEqual([2, 3]); // 時間相同照編號
    expect(await listIds("admin", "scope=all&status=closed")).toEqual([1]);
    expect(await listIds("admin", "scope=all&q=王大明")).toEqual([1]);

    const [, d] = await get("m1", "/api/cases/1");
    expect(d.case).toMatchObject({ close_reason: "hospital", close_note: "住院中", reopened_at: null });
    expect(d.case.closed_at).toBeTruthy();
    expect(d.messages.map((m: { direction: string; text: string }) => [m.direction, m.text])).toEqual([
      ["in", "舊的對話"],
      ["system", "結案：住院（住院中）・甲"],
    ]);
    const [, p] = await get("m1", "/api/cases/1/profile");
    expect(p.episodes).toHaveLength(1);
    expect(p.episodes[0]).toMatchObject({ opened_at: "2026-01-05 00:00", close_reason: "hospital", close_note: "住院中", closed_by: "甲" });

    // 家屬又傳訊息（有未讀）：列表會出現
    await pool.query("UPDATE app.cases SET unread = 1 WHERE id = 1");
    expect(await listIds("admin", "scope=all")).toEqual([1, 2, 3]);
    expect((await audits()).map((a) => [a.action, a.case_id, a.detail])).toEqual([
      ["denied", 1, ""],
      ["close_case", 1, '{"reason": "hospital", "note": "住院中"}'],
    ]);
  });

  it("重新開案：同一筆個案、第 2 次、上次計畫生效日改成重開日；工作只算重開之後的紀錄", async () => {
    await pool.query(`INSERT INTO app.calls (case_id, staff_id, called_at, result) VALUES (1, 2, '2026-11-05 10:00+08', 'done')`);
    expect((await get("m1", "/api/cases/1/work"))[1].work.phone.status).toBe("done");
    expect(await post("m1", "/api/cases/1/reopen")).toEqual([400, { error: "這位個案沒有結案" }]);
    await post("m1", "/api/cases/1/close", { reason: "moved" });
    expect(await post("m1", "/api/cases/1/reopen")).toEqual([200, { ok: true }]);
    // 測試的「今天」是固定的 11/23：重開時間也設在這之前
    await pool.query("UPDATE app.cases SET reopened_at = '2026-11-20 09:00+08' WHERE id = 1");

    const [, d] = await get("m1", "/api/cases/1");
    expect(d.case).toMatchObject({ closed_at: null, close_reason: null, plan_base: "2026-11-23" });
    expect(d.messages.at(-1).text).toBe("重新開案（第 2 次）・甲");
    const [, p] = await get("m1", "/api/cases/1/profile");
    expect(p.episodes.map((e: { closed_at: string | null; opened_by: string | null }) => [!!e.closed_at, e.opened_by])).toEqual([
      [true, null],
      [false, "甲"],
    ]);
    let [, w] = await get("m1", "/api/cases/1/work");
    expect(w.work.phone.status).toBe("todo"); // 11/05 的電訪在重開前，不算
    expect(w.work.home).toMatchObject({ status: "later", basis: "2026-11-23" }); // 從重開日起算 6 個月
    expect((await get("m1", "/api/work"))[1].summary.cases).toBe(1);
    await pool.query(`INSERT INTO app.calls (case_id, staff_id, called_at, result) VALUES (1, 2, '2026-11-21 10:00+08', 'done')`);
    [, w] = await get("m1", "/api/cases/1/work");
    expect(w.work.phone.status).toBe("done");
    // 看重開之前的月份：照舊用全部紀錄
    [, w] = await get("m1", "/api/cases/1/work?month=2026-10");
    expect(w.work.home.basis).toBe("2026-11-23");
    expect((await audits()).map((a) => [a.action, a.detail])).toEqual([
      ["close_case", '{"reason": "moved", "note": ""}'],
      ["reopen_case", '{"n": 2, "old_plan_base": "2026-05-10"}'],
    ]);
  });

  it("長者姓名＋出生日期：存檔（稽核不記生日）、比對同一位、併入舊個案", async () => {
    expect(await post("m1", "/api/cases/1", { elder_name: "王大明", elder_birth: "1940/2/3" })).toEqual([400, { error: "出生日期格式不正確" }]);
    expect(await post("m1", "/api/cases/1", { elder_name: " 王大明 ", elder_birth: "1940-02-03" })).toEqual([200, { ok: true }]);
    expect((await audits()).at(-1)).toMatchObject({ action: "update", detail: '{"elder_name": "王大明", "elder_birth": "（已填）"}' });
    await post("m1", "/api/cases/1/close", { reason: "hospital" });
    // 換了家屬的 LINE 帳號：新的一筆（5）；乙負責的另一筆（2）也同名同生日
    await pool.query(`INSERT INTO app.cases (id, line_user_id, display_name, owner_id, elder_name, elder_birth, unread, last_at, last_preview)
      VALUES (5, 'U5', '王小華', 2, '王大明', '1940-02-03', 1, '2026-11-22 10:00+08', '媽媽又要申請')`);
    await pool.query(`INSERT INTO app.messages (case_id, direction, kind, text, created_at) VALUES (5, 'in', 'text', '媽媽又要申請', '2026-11-22 10:00+08')`);
    await pool.query("UPDATE app.cases SET elder_name = '王大明', elder_birth = '1940-02-03' WHERE id = 2");
    const [, p] = await get("m1", "/api/cases/5/profile");
    expect(p.matches).toEqual([
      { id: 1, alias: "王大明（子）", display_name: "王小明", closed_at: expect.any(String), close_reason: "hospital", owner_name: "甲", access: true },
      { id: 2, closed_at: null, owner_name: "乙", access: false }, // 沒有權限：不給名稱
    ]);
    expect(await post("m1", "/api/cases/5/merge", { target_id: 2 })).toEqual([404, { error: "找不到個案或沒有權限" }]);
    expect(await post("m1", "/api/cases/5/merge", { target_id: 5 })).toEqual([400, { error: "不能併入自己" }]);
    expect(await post("admin", "/api/cases/5/merge", { target_id: 3 })).toEqual([400, { error: "個管師綁定的 LINE 帳號不能合併" }]);

    const [st, r] = await post("m1", "/api/cases/5/merge", { target_id: 1 });
    expect([st, r]).toEqual([200, { ok: true, target_id: 1, moved: { messages: 1 }, reopened: 2 }]);
    const rows = (await pool.query("SELECT id::int, line_user_id, display_name, closed_at IS NOT NULL AS closed, close_reason, unread FROM app.cases WHERE id IN (1, 5) ORDER BY id")).rows;
    expect(rows).toEqual([
      { id: 1, line_user_id: "U5", display_name: "王小華", closed: false, close_reason: null, unread: 1 },
      { id: 5, line_user_id: "U1", display_name: "王小明", closed: true, close_reason: "other", unread: 0 },
    ]);
    const [, d] = await get("m1", "/api/cases/1");
    expect(d.messages.map((m: { text: string }) => m.text)).toEqual([
      "舊的對話",
      "結案：住院・甲",
      "媽媽又要申請",
      "重新開案（第 2 次）・甲",
      "合併：「王小華」的 LINE 帳號與對話併入這位個案，之後用這個 LINE 帳號聯絡・甲",
    ]);
    expect((await get("m1", "/api/cases/5"))[1].messages.map((m: { text: string }) => m.text)).toEqual([
      "已併入個案 #1；這筆留著原本的 LINE 帳號，之後若再傳訊息會出現在這裡・甲",
    ]);
    expect(await post("m1", "/api/cases/5/merge", { target_id: 1 })).toEqual([400, { error: "這位個案已經結案，請從舊個案那邊處理" }]);
  });
});
