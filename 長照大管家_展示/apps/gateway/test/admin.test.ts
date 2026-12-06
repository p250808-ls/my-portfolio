/** ⑦ 後台：備忘錄、請假代理、稽核、系統設定（API 需要 TEST_DATABASE_URL）。
 * 和舊系統逐筆比對在 eval/compare_admin.py。 */
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { clock } from "../src/appts.js";
import type { Identity } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { REPORT_LIMIT, resetLoginSeen, resetReportLimit } from "../src/loginAudit.js";
import { CoreClient } from "../src/core.js";
import { cleanMemo, pyFromIso, pyRepr } from "../src/routes/admin.js";
import { DEMO_DENY } from "../src/routes/cases.js";
import { staffChanges } from "../src/routes/staff.js";

describe("Python 相容（備忘錄、代理的驗證）", () => {
  it("repr、fromisoformat", () => {
    expect(pyRepr({ a: [1, "x'y", null, true] })).toBe(`{'a': [1, "x'y", None, True]}`);
    expect(pyFromIso("2026-11-27")).toEqual({ d: "2026-11-27" });
    expect(pyFromIso("20261127")).toEqual({ d: "2026-11-27" });
    expect(pyFromIso("2026-02-30")).toEqual({ err: "day is out of range for month" });
    expect(pyFromIso("None")).toEqual({ err: "Invalid isoformat string: 'None'" });
  });
  it("備忘錄清理", () => {
    expect(cleanMemo("2026-11-27T10:00", "  標題\t 一 ", [" a ", "", 0, null, 3, " "])).toEqual({
      memo_date: "2026-11-27",
      title: "標題 一",
      items: ["a", "3"],
    });
    expect(() => cleanMemo("", "t", [])).toThrow("請選擇日期");
    expect(() => cleanMemo("2026-11-27", "x".repeat(61), [])).toThrow("標題最多 60 字");
    expect(() => cleanMemo("2026-11-27", "t", "a")).toThrow("項目格式不正確");
    expect(() => cleanMemo("2026-11-27", "", [" "])).toThrow("請輸入標題或至少一個項目");
    expect(() => cleanMemo("2026-11-27", "", Array(101).fill("a"))).toThrow("項目最多 100 項");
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
// 稽核登入用：有 auth_time 的真實 token 樣子（上面的假身分沒有 auth_time，不記登入）
const T0 = Math.floor(Date.now() / 1000) - 100;
Object.assign(ids, {
  "m1-a": { uid: "u-m1", email: "m1@example.org", emailVerified: true, authTime: T0, provider: "password" },
  "m1-b": { uid: "u-m1", email: "m1@example.org", emailVerified: true, authTime: T0 + 3600, provider: "password" },
  "admin-g": { uid: "u-admin", email: "admin@example.org", emailVerified: true, authTime: T0, provider: "google.com" },
  stranger: { uid: "u-x", email: "x@example.org", emailVerified: true, authTime: T0, provider: "google.com" },
  gone: { uid: "u-old", email: "old@example.org", emailVerified: true, authTime: T0, provider: "google.com" },
});
const verify = async (t: string) => {
  const id = ids[t];
  if (!id) throw new Error("bad token");
  return id;
};
const at = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +s.slice(11, 13), +s.slice(14, 16)) - 8 * 3600_000;
const realNow = clock.now;
afterEach(() => {
  clock.now = realNow;
});

describe.skipIf(!url)("/api/memos、/api/delegations、/api/audit、/api/settings", () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    clock.now = () => at("2026-11-27 09:00");
    await pool.query(`TRUNCATE app.staff, app.cases, app.memos, app.delegations, app.audit, app.settings RESTART IDENTITY CASCADE`);
    await pool.query(`INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true')`);
    await pool.query(`INSERT INTO app.staff (id, username, display_name, role, email, demo, active) VALUES
      (1, 'admin', '管理員', 'admin', 'admin@example.org', 0, true),
      (2, 'm1', '甲', 'manager', 'm1@example.org', 0, true),
      (3, 'm2', '乙', 'manager', 'm2@example.org', 0, true),
      (4, 'demo-account', '展示', 'manager', NULL, 1, true),
      (5, 'old', '離職', 'manager', NULL, 0, false)`);
    await pool.query("UPDATE app.staff SET firebase_uid = 'u-demo' WHERE id = 4");
    await pool.query(`INSERT INTO app.cases (id, line_user_id, display_name, alias, owner_id, followed) VALUES
      (1, 'U1', '王小明', '', 2, true), (2, 'U2', '陳美麗', '', 3, true)`);
    await pool.query("SELECT setval(pg_get_serial_sequence('app.staff', 'id'), 5)"); // 同 tools/migrate_sqlite.py
  });

  let coreCalls: { path: string; body: unknown }[] = [];
  const fakeCore = (async (u: string, init?: RequestInit) => {
    const path = new URL(u).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    coreCalls.push({ path, body });
    if (body && (body as { bot_mode?: string }).bot_mode === "x") return new Response(JSON.stringify({ detail: "回覆模式不正確" }), { status: 400 });
    if (path === "/internal/line/push_texts") return new Response(JSON.stringify({ sent: 3, failed: [], unbound: [] }));
    if (path === "/internal/status")
      return new Response(JSON.stringify({ uptime_s: 3700, kb_db: { ok: true, ms: 120 }, line: { ok: false, ms: 300, error: "HTTPError" } }));
    if (path === "/internal/holidays/import")
      return (body as { year: number }).year === 2029
        ? new Response(JSON.stringify({ detail: "臺北市資料開放平臺（政府行政機關辦公日曆表）還沒有 2029 年的辦公日曆" }), { status: 400 })
        : new Response(JSON.stringify({ year: 2028, holidays: 15, makeup_days: 1 }));
    return new Response(JSON.stringify({ bot_mode: "auto", storage: { files: 0, bytes: 0 } }));
  }) as never;
  const app = () => createApp({ config, pool, verify, core: new CoreClient("http://core", "t", fakeCore) });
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
  const audits = async () =>
    (await pool.query("SELECT staff_id::int AS s, action, detail FROM app.audit ORDER BY id")).rows.map((a) => [a.s, a.action, a.detail]);

  it("備忘錄：只看得到自己的、電話通知提示、權限", async () => {
    let [st, b] = await post("m1", "/api/memos", { memo_date: "2026-11-20", title: "照專來電", items: ["回電", " "], case_id: 1, notice: 1 });
    expect(st).toBe(200);
    expect(b.memo).toEqual({
      id: 1, staff_id: 2, memo_date: "2026-11-20", title: "照專來電", items: ["回電"],
      created_at: "2026-11-27T09:00:00", updated_at: "2026-11-27T09:00:00", case_id: 1, notice: 1,
    });
    clock.now = () => at("2026-11-27 09:05");
    [st, b] = await post("m1", "/api/memos", { id: 1, memo_date: "2026-11-21", title: "照專來電", items: [], case_id: 1, notice: true });
    expect(b.memo).toMatchObject({ memo_date: "2026-11-21", items: [], created_at: "2026-11-27T09:00:00", updated_at: "2026-11-27T09:05:00" });
    await post("m1", "/api/memos", { memo_date: "2026-10-01", title: "舊的通知", case_id: 1, notice: 1 });
    await post("m1", "/api/memos", { memo_date: "2026-11-22", title: "沒有個案就不算通知", notice: 1 });
    expect(await post("m1", "/api/memos", { memo_date: "2026-11-22", title: "t", case_id: 2 })).toEqual([400, { error: "沒有這位個案的權限" }]);
    expect(await post("m2", "/api/memos", { id: 1, memo_date: "2026-11-22", title: "t" })).toEqual([404, { error: "找不到這則備忘錄" }]);
    expect(await post("m1", "/api/memos", { delete: "x" })).toEqual([400, { error: "invalid literal for int() with base 10: 'x'" }]);
    expect(await post("demo", "/api/memos", { memo_date: "2026-11-22", title: "t" })).toEqual([403, { error: DEMO_DENY }]);

    const list = (await get("m1", "/api/memos"))[1].memos;
    expect(list.map((m: { id: number; notice: number }) => [m.id, m.notice])).toEqual([[3, 0], [1, 1], [2, 1]]);
    expect((await get("m2", "/api/memos"))[1].memos).toEqual([]);
    const work = (await get("m1", "/api/cases/1/work"))[1];
    expect(work.notices.map((m: { id: number }) => m.id)).toEqual([1]); // 10/1 那則超過 30 天

    expect(await post("m1", "/api/memos", { delete: 3 })).toEqual([200, { ok: true }]);
    expect(await post("m1", "/api/memos", { delete: 3 })).toEqual([404, { error: "找不到這則備忘錄" }]);
    expect(await audits()).toEqual([
      [2, "create_memo", "#1 2026-11-20"],
      [2, "update_memo", "#1 2026-11-21"],
      [2, "create_memo", "#2 2026-10-01"],
      [2, "create_memo", "#3 2026-11-22"],
      [2, "delete_memo", "#3"],
    ]);
  });

  it("代理：個管師只能設定自己的、管理員可替人設定、取消", async () => {
    expect(await post("m1", "/api/delegations", { from_staff: 3, to_staff: 2, starts_on: "2026-11-27", ends_on: "2026-11-28" })).toEqual([
      403,
      { error: "只能設定自己的代理人" },
    ]);
    expect(await post("m1", "/api/delegations", { to_staff: 2, starts_on: "2026-11-27", ends_on: "2026-11-28" })).toEqual([
      400,
      { error: "代理人不能是自己" },
    ]);
    expect(await post("m1", "/api/delegations", { to_staff: 3, starts_on: "2026-11-27", ends_on: "2027-03-01" })).toEqual([
      400,
      { error: "日期不正確（最長 90 天）" },
    ]);
    expect(await post("m1", "/api/delegations", { to_staff: 5, starts_on: "2026-11-27", ends_on: "2026-11-28" })).toEqual([
      400,
      { error: "找不到這位人員" },
    ]);
    expect(await post("m1", "/api/delegations", { to_staff: 3 })).toEqual([400, { error: "Invalid isoformat string: 'None'" }]);
    expect(await post("m1", "/api/delegations", { to_staff: 3, starts_on: "2026-11-27", ends_on: "2026-11-28", reason: " 請假 " })).toEqual([
      200,
      { id: 1 },
    ]);
    expect(await post("admin", "/api/delegations", { from_staff: 3, to_staff: 2, starts_on: "2026-12-01", ends_on: "2026-12-02" })).toEqual([
      200,
      { id: 2 },
    ]);
    // 代理期間：乙看得到甲的個案
    expect((await get("m2", "/api/me"))[1].delegators).toEqual([2]);
    const d = (await get("m2", "/api/delegations"))[1].delegations;
    expect(d.map((x: { id: number; from_name: string; to_name: string; reason: string }) => [x.id, x.from_name, x.to_name, x.reason])).toEqual([
      [1, "甲", "乙", "請假"],
      [2, "乙", "甲", ""],
    ]);
    expect(await post("m1", "/api/delegations", { revoke: 2 })).toEqual([403, { error: "只能取消自己的代理設定" }]);
    expect(await post("m1", "/api/delegations", { revoke: 9 })).toEqual([404, { error: "找不到代理設定" }]);
    expect(await post("m1", "/api/delegations", { revoke: 1 })).toEqual([200, { ok: true }]);
    expect((await get("admin", "/api/delegations"))[1].delegations.map((x: { id: number }) => x.id)).toEqual([2]);
    expect((await audits()).filter((a) => a[1] !== "denied")).toEqual([
      [2, "create_delegation", '{"to_staff": 3, "starts_on": "2026-11-27", "ends_on": "2026-11-28", "reason": " 請假 "}'],
      [1, "create_delegation", '{"from_staff": 3, "to_staff": 2, "starts_on": "2026-12-01", "ends_on": "2026-12-02"}'],
      [2, "revoke_delegation", "1"],
    ]);
  });

  it("人員：Google／Email 密碼新增、改資料、至少一位管理員、LINE 綁定、解除登入綁定", async () => {
    const sent: string[] = [];
    const created: string[] = [];
    const accounts = {
      create: async (e: string) => (created.push(e), e.startsWith("dup") ? null : { uid: `fb-${e}` }),
      sendPasswordReset: async (e: string) => void sent.push(e),
    };
    const app2 = () => createApp({ config, pool, verify, accounts, core: new CoreClient("http://core", "t", fakeCore) });
    const post2 = async (who: string, body: unknown) => {
      const r = await app2().request("/api/staff", {
        method: "POST",
        headers: { authorization: `Bearer ${who}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return [r.status, await r.json()] as [number, any];  
    };
    expect(await post2("m1", { email: "x@example.org" })).toEqual([403, { error: "只有管理員可以使用" }]);
    expect(await post2("admin", { email: "bad" })).toEqual([400, { error: "Email 格式不正確" }]);
    expect(await post2("admin", { role: "boss", email: "a@b.co" })).toEqual([400, { error: "角色只能是 admin 或 manager" }]);
    expect(await post2("admin", {})).toEqual([400, { error: "請填 Google Email" }]);
    expect(await post2("admin", { email: " New@Example.org ", display_name: " 新人 " })).toEqual([200, { id: 6 }]);
    expect(await post2("admin", { email: "new@example.org" })).toEqual([400, { error: "帳號或 Email 已存在" }]);
    expect(await post2("admin", { method: "password", email: "pw@example.org" })).toEqual([200, { id: 8, sent_to: "pw@example.org" }]);
    expect(await post2("admin", { method: "password", email: "dup@example.org" })).toEqual([200, { id: 9, sent_to: "dup@example.org" }]);
    const st = (await pool.query("SELECT id::int, username, display_name, email, firebase_uid FROM app.staff WHERE id >= 6 ORDER BY id")).rows;
    expect(st).toEqual([
      { id: 6, username: "new@example.org", display_name: "新人", email: "new@example.org", firebase_uid: null },
      { id: 8, username: "pw@example.org", display_name: "pw@example.org", email: "pw@example.org", firebase_uid: "fb-pw@example.org" },
      { id: 9, username: "dup@example.org", display_name: "dup@example.org", email: "dup@example.org", firebase_uid: null },
    ]);
    expect(sent).toEqual(["pw@example.org", "dup@example.org"]);

    expect(await post2("admin", { id: 1, role: "manager" })).toEqual([400, { error: "至少要保留一位啟用中的管理員" }]);
    expect(await post2("admin", { id: 2, email: "" })).toEqual([400, { error: "只用 Google 登入的人員一定要有 Email" }]);
    expect(await post2("admin", { id: 2, email: "m2@example.org" })).toEqual([400, { error: "這個 Email 已經被其他人員使用" }]);
    expect(await post2("admin", { id: 4, role: "admin" })).toEqual([400, { error: "展示帳號與虛擬人員不能改角色、Email、密碼或綁定 LINE" }]);
    await pool.query("UPDATE app.staff SET firebase_uid = 'u-m1' WHERE id = 2");
    expect(await post2("admin", { id: 2, email: "m1new@example.org", display_name: "甲甲" })).toEqual([200, { ok: true }]);
    expect((await pool.query("SELECT display_name, email, firebase_uid FROM app.staff WHERE id = 2")).rows[0]).toEqual({
      display_name: "甲甲",
      email: "m1new@example.org",
      firebase_uid: null, // 換 Email 要重新登入綁定
    });
    expect(await post2("admin", { id: 8, reset_password: 1 })).toEqual([200, { ok: true, sent_to: "pw@example.org" }]);
    expect(await post2("admin", { id: 8, unbind_login: 1 })).toEqual([200, { ok: true }]);

    // LINE 綁定：一個 LINE 帳號只能綁一位；綁定時切換圖文選單（core）
    coreCalls = [];
    expect(await post2("admin", { id: 3, line_case_id: 1 })).toEqual([200, { ok: true, menu: "" }]);
    expect(await post2("admin", { id: 6, line_case_id: 1 })).toEqual([400, { error: "這個 LINE 帳號已綁定給「乙」" }]);
    expect(await post2("admin", { id: 3, line_case_id: 99 })).toEqual([404, { error: "找不到這位 LINE 好友" }]);
    expect(await post2("admin", { id: 3, active: false })).toEqual([200, { ok: true, menu: "" }]);
    expect(await post2("admin", { id: 3, line_case_id: null })).toEqual([200, { ok: true, menu: "" }]);
    expect(coreCalls.map((x) => [x.path, x.body])).toEqual([
      ["/internal/line/staff_menu", { line_user_id: "U1", on: true }],
      ["/internal/line/staff_menu", { line_user_id: "U1", on: false }],
      ["/internal/line/staff_menu", { line_user_id: "U1", on: false }],
    ]);
    const list = (await get("admin", "/api/staff"))[1].staff;
    expect(list.find((s: { id: number }) => s.id === 8)).toMatchObject({ email: "pw@example.org", login_bound: false, line_case_id: null });
    expect((await get("m1", "/api/staff"))[0]).toBe(403); // 換了 Email、登入綁定已清除：要用新 Email 重新登入
    expect((await audits()).map((a) => a[1])).toEqual([
      "create_staff", "create_staff", "create_staff", "update_staff", "reset_password", "unbind_login", "bind_line", "update_staff", "unbind_line",
      "login_failed", // 舊 Email 的身分被拒（loginAudit.ts）
    ]);
    // 改名、改 Email、停用：稽核記改前 → 改後，改名後仍查得到原本的名字
    expect((await audits()).filter((a) => a[1] === "update_staff").map((a) => a[2])).toEqual([
      "人員 #2：顯示名稱：甲 → 甲甲；Email：m1@example.org → m1new@example.org",
      "人員 #3：狀態：啟用 → 停用",
    ]);
    // 稽核清單的人員欄以編號對應目前的姓名
    const al = (await get("admin", "/api/audit?staff_id=1"))[1].audit as { staff_id: number; staff_name: string }[];
    expect(al.every((a) => a.staff_id === 1 && a.staff_name === "管理員")).toBe(true);
  });

  it("通訊錄、展示資料：轉給 core、管理員才能改、展示帳號看範例", async () => {
    coreCalls = [];
    await get("m1", "/api/contacts");
    await get("demo", "/api/contacts");
    expect(await post("m1", "/api/contacts", { name: "a" })).toEqual([403, { error: "只有管理員可以使用" }]);
    expect(await post("demo", "/api/contacts", { name: "a" })).toEqual([403, { error: DEMO_DENY }]);
    expect(await post("admin", "/api/demo_data", { action: "x" })).toEqual([400, { error: "不明的動作" }]);
    expect(await post("demo", "/api/demo_data", { action: "create" })).toEqual([403, { error: DEMO_DENY }]);
    expect(coreCalls.map((x) => x.path)).toEqual(["/internal/contacts", "/internal/contacts"]);
  });

  it("手機（LIFF）：備忘錄、通訊錄、連結個案的清單，只給綁定 LINE 的個管師", async () => {
    let bound = true;
    const core = (async (u: string) => {
      const path = new URL(u).pathname;
      if (path === "/internal/liff/whoami")
        return new Response(JSON.stringify({ staff: bound ? { id: 2, display_name: "甲", role: "manager", demo: 0 } : null }));
      return new Response(JSON.stringify({ contacts: [], units: [] }));
    }) as never;
    const verifyLiff = async (t: string) => (t === "tok-line" ? "U" + "a".repeat(32) : Promise.reject(new Error("bad")));
    const app3 = () => createApp({ config, pool, verify, verifyLiff, core: new CoreClient("http://core", "t", core) });
    const h = { authorization: "Bearer tok-line", "content-type": "application/json" };
    const req = async (method: string, path: string, body?: unknown) => {
      const r = await app3().request(`/api/liff/schedule/staff${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
      return [r.status, await r.json()] as [number, any];  
    };
    let [st, b] = await req("POST", "/memos", { memo_date: "2026-11-27", title: "手機記的", items: ["a"], case_id: 1, notice: 1 });
    expect(st).toBe(200);
    expect(b.memo).toMatchObject({ id: 1, staff_id: 2, case_id: 1, notice: 1 });
    expect(await req("POST", "/memos", { memo_date: "2026-11-27", title: "t", case_id: 2 })).toEqual([400, { error: "沒有這位個案的權限" }]);
    expect(await req("POST", "/memos", { delete: 9 })).toEqual([404, { error: "找不到這則備忘錄" }]);
    [st, b] = await req("GET", "/memos");
    expect(b.memos.map((m: { id: number }) => m.id)).toEqual([1]);
    expect((await req("GET", "/case_choices"))[1].cases.map((x: { id: number }) => x.id)).toEqual([1]);
    expect(await req("GET", "/contacts")).toEqual([200, { contacts: [], units: [] }]);
    expect(await req("POST", "/memos", { delete: 1 })).toEqual([200, { ok: true }]);
    expect((await pool.query("SELECT action, detail, ip FROM app.audit ORDER BY id")).rows).toEqual([
      { action: "create_memo", detail: "#1 2026-11-27（手機）", ip: null },
      { action: "delete_memo", detail: "#1（手機）", ip: null },
    ]);
    bound = false;
    expect(await req("GET", "/contacts")).toEqual([403, { error: "這個 LINE 帳號沒有綁定個管師" }]);
  });

  it("展示帳號：Firebase 匿名登入對應到展示帳號；關掉展示功能就不能用；登入頁看得到有沒有開放", async () => {
    ids.anon = { uid: "anon-1", emailVerified: false, anonymous: true };
    try {
      const [st, me] = await get("anon", "/api/me");
      expect(st).toBe(200);
      expect(me).toMatchObject({ id: 4, demo: true });
      expect(await post("anon", "/api/memos", { memo_date: "2026-11-27", title: "x" })).toEqual([403, { error: DEMO_DENY }]);
      expect((await pool.query("SELECT firebase_uid FROM app.staff WHERE id = 4")).rows[0].firebase_uid).toBe("u-demo"); // 匿名身分不綁定
      expect(await (await app().request("/api/login_info")).json()).toEqual({ demo: true });
      await pool.query("UPDATE app.settings SET value = 'false' WHERE key = 'demo_enabled'");
      expect(await get("anon", "/api/me")).toEqual([403, { error: "展示帳號目前沒有開放" }]);
      expect(await (await app().request("/api/login_info")).json()).toEqual({ demo: false });
    } finally {
      delete ids.anon;
    }
  });

  it("稽核只給管理員；設定轉給 core、管理員才能改", async () => {
    await post("m1", "/api/memos", { memo_date: "2026-11-20", title: "a" });
    expect(await get("m1", "/api/audit")).toEqual([403, { error: "只有管理員可以使用" }]);
    expect(await get("demo", "/api/audit")).toEqual([403, { error: "只有管理員可以使用" }]);
    const [st, b] = await get("admin", "/api/audit?staff_id=2");
    expect(st).toBe(200);
    expect(b.audit).toMatchObject([{ id: 1, staff_id: 2, action: "create_memo", staff_name: "甲", ip: "", created_at: "2026-11-27T09:00:00" }]);
    expect((await get("admin", "/api/audit?staff_id=3"))[1].audit).toEqual([]);
    expect((await get("admin", "/api/audit?case_id=x"))[0]).toBe(422);

    coreCalls = [];
    expect((await get("m1", "/api/settings"))[1]).toMatchObject({ bot_mode: "auto" });
    expect(await post("m1", "/api/settings", { bot_mode: "auto" })).toEqual([403, { error: "只有管理員可以使用" }]);
    expect(await post("demo", "/api/settings", { bot_mode: "auto" })).toEqual([403, { error: DEMO_DENY }]);
    expect(await post("admin", "/api/settings", { bot_mode: "x" })).toEqual([400, { error: "回覆模式不正確" }]);
    expect((await post("admin", "/api/settings", { bot_mode: "auto" }))[0]).toBe(200);
    expect(coreCalls.map((x) => x.path)).toEqual(["/internal/admin/settings", "/internal/admin/settings", "/internal/admin/settings"]);
    expect((await audits()).slice(-1)).toEqual([[1, "settings", '{"bot_mode": "auto"}']]);
  });

  it("刪除人員：先停用、不能刪自己／展示帳號／還有負責個案的人；刪除後清單標記、不能再改、Email 可以再用", async () => {
    await pool.query("UPDATE app.staff SET email = 'old@example.org', firebase_uid = 'u-old' WHERE id = 5");
    expect(await post("admin", "/api/staff", { id: 1, delete: true })).toEqual([400, { error: "不能刪除自己" }]);
    expect(await post("admin", "/api/staff", { id: 2, delete: true })).toEqual([400, { error: "請先停用這位人員，再刪除" }]);
    expect(await post("admin", "/api/staff", { id: 4, delete: true })).toEqual([400, { error: "展示帳號與虛擬人員不能刪除" }]);
    expect((await post("admin", "/api/staff", { id: 3, active: 0 }))[0]).toBe(200);
    expect(await post("admin", "/api/staff", { id: 3, delete: true })).toEqual([400, { error: "這位人員還有 1 位負責個案，請先轉給其他個管師再刪除" }]);
    expect((await post("m1", "/api/staff", { id: 5, delete: true }))[0]).toBe(403);
    expect(await post("admin", "/api/staff", { id: 5, delete: true })).toEqual([200, { ok: true }]);
    expect(await post("admin", "/api/staff", { id: 5, delete: true })).toEqual([404, { error: "找不到人員" }]);
    expect(await post("admin", "/api/staff", { id: 5, active: 1 })).toEqual([404, { error: "找不到人員" }]);
    const row = (await pool.query("SELECT email, firebase_uid, username, deleted_at IS NOT NULL AS d FROM app.staff WHERE id = 5")).rows[0];
    expect(row).toEqual({ email: null, firebase_uid: null, username: "deleted-5-old", d: true });
    const list = (await get("admin", "/api/staff"))[1].staff as { id: number; deleted: boolean }[];
    expect(list.find((x) => x.id === 5)?.deleted).toBe(true);
    expect(list.find((x) => x.id === 2)?.deleted).toBe(false);
    // 同一個 Email 可以重新新增
    expect((await post("admin", "/api/staff", { email: "old@example.org", display_name: "回來了" }))[0]).toBe(200);
    expect((await audits()).filter((a) => a[1] === "delete_staff")).toEqual([[1, "delete_staff", "離職（old@example.org）"]]);
  });

  it("登入、登出、登入失敗的稽核：同一次登入只記一筆，網頁回報的失敗標明、限制次數", async () => {
    resetLoginSeen();
    resetReportLimit();
    await pool.query("UPDATE app.staff SET email = 'old@example.org' WHERE id = 5");
    // 同一次登入（auth_time 一樣）打好幾次 API，只記一筆；重新啟動（記憶體清掉）後也不重記
    expect((await get("m1-a", "/api/me"))[0]).toBe(200);
    expect((await get("m1-a", "/api/memos"))[0]).toBe(200);
    resetLoginSeen();
    expect((await get("m1-a", "/api/me"))[0]).toBe(200);
    expect((await get("admin-g", "/api/me"))[0]).toBe(200);
    // 之後又登入一次（新的 auth_time）→ 再記一筆
    expect((await get("m1-b", "/api/me"))[0]).toBe(200);
    // 沒有 auth_time 的身分（測試的假 token）不記
    expect((await get("m1", "/api/me"))[0]).toBe(200);
    // Google 驗證過、但不在名單／已停用 → 登入失敗（同一次只記一筆）
    expect((await get("stranger", "/api/me"))[0]).toBe(403);
    expect((await get("stranger", "/api/me"))[0]).toBe(403);
    expect((await get("gone", "/api/me"))[0]).toBe(403);
    // 登出（閒置）；30 秒內別的分頁再通知一次不重記
    expect(await post("m1-b", "/api/logout", { why: "idle" })).toEqual([200, { ok: true }]);
    expect(await post("m1-b", "/api/logout", {})).toEqual([200, { ok: true }]);
    expect(await post("admin-g", "/api/logout", {})).toEqual([200, { ok: true }]);
    expect((await app().request("/api/logout", { method: "POST" })).status).toBe(401);
    // 網頁回報密碼錯誤：不用登入；格式不對的不記，回應都一樣
    const report = (body: unknown) =>
      app().request("/api/login_failed", { method: "POST", headers: { "content-type": "application/json", "x-real-ip": "203.0.113.9" }, body: JSON.stringify(body) });
    expect(await (await report({ email: "m2@example.org" })).json()).toEqual({ ok: true });
    await report({ email: "nobody@example.org", reason: "locked" });
    expect(await (await report({ email: "不是 email" })).json()).toEqual({ ok: true });
    expect(await audits()).toEqual([
      [2, "login", "密碼"],
      [1, "login", "Google"],
      [2, "login", "密碼"],
      [null, "login_failed", "Google：x@example.org"],
      [5, "login_failed", "Google：old@example.org"],
      [2, "logout", "閒置自動登出"],
      [1, "logout", ""],
      [3, "login_failed", "密碼：m2@example.org（網頁回報）"],
      [null, "login_failed", "密碼：nobody@example.org（嘗試次數太多，網頁回報）"],
    ]);
    const ip = await pool.query("SELECT ip FROM app.audit WHERE detail LIKE '%m2@%'");
    expect(ip.rows[0].ip).toBe("203.0.113.9");
    // 同一個 IP 10 分鐘最多記 REPORT_LIMIT 筆
    for (let i = 0; i < REPORT_LIMIT + 5; i++) await report({ email: "m2@example.org" });
    const n = await pool.query("SELECT count(*)::int AS n FROM app.audit WHERE action = 'login_failed' AND detail LIKE '%網頁回報%'");
    expect(n.rows[0].n).toBe(REPORT_LIMIT);
  });

  it("系統服務狀態：管理員才能看；後台、業務資料庫自己查，知識庫與 LINE 請 core 查；core 沒回應時其他兩項標成無法檢查", async () => {
    expect(await get("m1", "/api/settings/status")).toEqual([403, { error: "只有管理員可以使用" }]);
    expect((await get("demo", "/api/settings/status"))[0]).toBe(403);
    const [st, r] = await get("admin", "/api/settings/status");
    expect(st).toBe(200);
    const items = r.items as { key: string; ok: boolean | null; detail?: string }[];
    expect(items.map((x) => [x.key, x.ok])).toEqual([["gateway", true], ["db", true], ["core", true], ["kb", true], ["line", false]]);
    expect(items[2]!.detail).toBe("已連續運作 1 小時 1 分");
    expect(items[4]!.detail).toBe("連線失敗（HTTPError）");
    const down = createApp({ config, pool, verify, core: new CoreClient("http://core", "t", (async () => { throw new TypeError("fetch failed"); }) as never) });
    const r2 = (await (await down.request("/api/settings/status", { headers: { authorization: "Bearer admin" } })).json()) as typeof r;
    const items2 = r2.items as { key: string; ok: boolean | null; detail?: string }[];
    expect(items2.map((x) => [x.key, x.ok])).toEqual([["gateway", true], ["db", true], ["core", false], ["kb", null], ["line", null]]);
    expect(items2[3]!.detail).toBe("無法檢查（核心服務沒有回應）");
  });

  it("國定假日立即匯入：管理員才能用、錯誤原樣回、寫稽核", async () => {
    expect(await post("m1", "/api/settings/holidays_import", { year: 2028 })).toEqual([403, { error: "只有管理員可以使用" }]);
    expect(await post("demo", "/api/settings/holidays_import", { year: 2028 })).toEqual([403, { error: DEMO_DENY }]);
    expect(await post("admin", "/api/settings/holidays_import", { year: "x" })).toEqual([400, { error: "格式錯誤" }]);
    expect(await post("admin", "/api/settings/holidays_import", { year: 2029 })).toEqual([
      400,
      { error: "臺北市資料開放平臺（政府行政機關辦公日曆表）還沒有 2029 年的辦公日曆" },
    ]);
    expect(await post("admin", "/api/settings/holidays_import", { year: 2028 })).toEqual([200, { year: 2028, holidays: 15, makeup_days: 1 }]);
    expect((await audits()).slice(-1)).toEqual([[1, "holiday_import", "2028 年：國定假日 15 天、補班日 1 天"]]);
  });
});

describe("staffChanges：人員資料改前改後（稽核用）", () => {
  const cur = { display_name: "demo-admin", role: "manager", active: true, email: "a@example.org" };
  it("只列出有變動的欄位", () => {
    expect(staffChanges(cur, { display_name: "王小明" })).toBe("顯示名稱：demo-admin → 王小明");
    expect(staffChanges(cur, { display_name: "demo-admin", role: "admin", active: false })).toBe("角色：個管師 → 管理員；狀態：啟用 → 停用");
    expect(staffChanges({ ...cur, email: null }, { email: "b@example.org" })).toBe("Email：（空白） → b@example.org");
    expect(staffChanges(cur, { display_name: "demo-admin" })).toBe("");
  });
});
