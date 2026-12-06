/** /api/cases 等後台個案 API：權限（管理員／個管師＋代理／展示帳號）、列表篩選、對話、已讀、回覆、個案資料、
 * 記事、標籤、檔案、人員。規則同舊系統 crm_server.py／crm_store.py。需要 TEST_DATABASE_URL（本機 Postgres）。 */
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Identity } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { CoreClient } from "../src/core.js";
import { cut, DEMO_DENY, pyDumps } from "../src/routes/cases.js";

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

interface Seen {
  path: string;
  body: unknown;
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

describe("工具函式", () => {
  it("pyDumps 與 Python json.dumps(ensure_ascii=False) 同格式", () => {
    expect(pyDumps({ status: "done", alias: "王○○（父）", owner_id: null, tag_ids: [1, "2"] })).toBe(
      '{"status": "done", "alias": "王○○（父）", "owner_id": null, "tag_ids": [1, "2"]}',
    );
    expect(pyDumps({ a: true, b: 'x"y\n' })).toBe('{"a": true, "b": "x\\"y\\n"}');
  });
  it("cut 依 Unicode 字元截斷", () => {
    expect(cut("😀😀😀", 2)).toBe("😀😀");
    expect(cut("abc", 5)).toBe("abc");
  });
});

describe.skipIf(!url)("/api/cases", () => {
  let pool: pg.Pool;
  let seen: Seen[];
  let coreReply: (path: string, body: unknown) => Response;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    seen = [];
    coreReply = (path) => (path.endsWith("/mark_read") ? json({ ids: [], read_at: "" }) : json({ detail: "nope" }, 404));
    await pool.query(
      `TRUNCATE app.staff, app.cases, app.messages, app.notes, app.tags, app.case_tags, app.delegations, app.audit
       RESTART IDENTITY CASCADE`,
    );
    await pool.query("INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true') ON CONFLICT (key) DO UPDATE SET value = 'true'");
    await pool.query(`INSERT INTO app.staff (id, username, display_name, role, email, firebase_uid, demo, active) VALUES
      (1, 'admin', '管理員', 'admin', 'admin@example.org', NULL, 0, true),
      (2, 'm1', '甲', 'manager', 'm1@example.org', NULL, 0, true),
      (3, 'm2', '乙', 'manager', 'm2@example.org', NULL, 0, true),
      (4, 'demo-account', '展示', 'manager', NULL, 'u-demo', 1, true),
      (5, 'v1', '虛擬個管師', 'manager', NULL, NULL, 2, true),
      (6, 'gone', '離職', 'manager', 'gone@example.org', NULL, 0, false)`);
    await pool.query(`INSERT INTO app.cases (id, line_user_id, display_name, alias, owner_id, status, last_at, created_at, unread) VALUES
      (1, 'U1', '王小明', '', 2, 'open', '2026-11-20 10:00+08', '2026-11-01+08', 2),
      (2, 'U2', 'Amy Chen', '陳○○（女）', 3, 'done', '2026-11-21 09:00+08', '2026-11-01+08', 0),
      (3, 'U3', '林大華', '', NULL, 'open', NULL, '2026-11-22+08', 0),
      (4, 'U4', '示範個案', '', 5, 'open', '2026-11-19 08:00+08', '2026-11-01+08', 1)`);
    await pool.query("UPDATE app.cases SET demo = 1 WHERE id = 4"); // 虛擬個案
    await pool.query(`INSERT INTO app.tags (id, name, color) VALUES (1, '重要', '#FF0000'), (2, 'A組', '#00FF00')`);
    await pool.query(`INSERT INTO app.case_tags VALUES (1, 1), (1, 2), (2, 1)`);
    await pool.query(`INSERT INTO app.messages (case_id, direction, kind, text, created_at) VALUES
      (1, 'in', 'text', '想問居家喘息', '2026-11-20 10:00+08'),
      (2, 'in', 'text', 'hello WORLD', '2026-11-21 09:00+08')`);
    await pool.query(`INSERT INTO app.notes (case_id, staff_id, body) VALUES (3, 1, '家屬希望週三來電')`);
    for (const t of ["staff", "cases", "tags"])
      await pool.query(`SELECT setval(pg_get_serial_sequence('app.${t}', 'id'), (SELECT max(id) FROM app.${t}))`);
  });

  function app() {
    const fake = (async (input: string, init?: RequestInit) => {
      const path = input.replace("http://core", "");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      seen.push({ path, body });
      return coreReply(path, body);
    }) as unknown as typeof fetch;
    return createApp({ config, pool, verify, core: new CoreClient("http://core", "t", fake) });
  }
  const get = (who: string, path: string) => app().request(path, { headers: { authorization: `Bearer ${who}` } });
  const post = (who: string, path: string, body: unknown) =>
    app().request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${who}`, "content-type": "application/json", "x-real-ip": "203.0.113.9" },
      body: JSON.stringify(body),
    });
  const listIds = async (who: string, qs: string) =>
    ((await (await get(who, `/api/cases?${qs}`)).json()) as { cases: { id: number }[] }).cases.map((c) => c.id);
  const auditRows = async () =>
    (await pool.query("SELECT staff_id::int, action, case_id::int, detail, host(ip) AS ip FROM app.audit ORDER BY id")).rows;

  it("沒有登入一律 401", async () => {
    expect((await app().request("/api/cases")).status).toBe(401);
    expect((await app().request("/api/tags")).status).toBe(401);
  });

  it("列表：範圍與可見範圍（管理員全部、個管師自己＋代理、展示帳號只看虛擬人員）", async () => {
    expect(await listIds("admin", "scope=all")).toEqual([3, 2, 1, 4]); // COALESCE(last_at, created_at) 新到舊
    expect(await listIds("admin", "scope=unassigned")).toEqual([3]);
    expect(await listIds("admin", "scope=mine")).toEqual([]);
    expect(await listIds("m1", "scope=all")).toEqual([1]);
    expect(await listIds("m1", "scope=unassigned")).toEqual([]);
    expect(await listIds("m1", "scope=delegated")).toEqual([]);
    expect(await listIds("demo", "scope=all")).toEqual([4]);
    // 乙今天由甲代理；撤銷或過期的不算
    await pool.query(`INSERT INTO app.delegations (from_staff, to_staff, starts_on, ends_on, revoked, created_by) VALUES
      (3, 2, current_date - 1, current_date + 1, false, 1), (5, 2, current_date - 1, current_date + 1, true, 1),
      (1, 2, current_date - 9, current_date - 1, false, 1)`);
    expect(await listIds("m1", "scope=all")).toEqual([2, 1]);
    expect(await listIds("m1", "scope=delegated")).toEqual([2]);
    const me = (await (await get("m1", "/api/me")).json()) as { delegators: number[] };
    expect(me.delegators).toEqual([3]);
  });

  it("列表：狀態、標籤、關鍵字（名稱、備註名稱、訊息、記事；英文不分大小寫）與欄位", async () => {
    expect(await listIds("admin", "scope=all&status=done")).toEqual([2]);
    expect(await listIds("admin", "scope=all&status=open&tag=1")).toEqual([1]);
    expect(await listIds("admin", "scope=all&q=喘息")).toEqual([1]);
    expect(await listIds("admin", "scope=all&q=world")).toEqual([2]);
    expect(await listIds("admin", "scope=all&q=陳○○")).toEqual([2]);
    expect(await listIds("admin", "scope=all&q=%20週三%20")).toEqual([3]);
    const r = (await (await get("admin", "/api/cases?scope=all&q=王")).json()) as { cases: Record<string, unknown>[] };
    expect(r.cases[0]).toMatchObject({ id: 1, display_name: "王小明", owner_name: "甲", unread: 2, followed: true });
    expect(r.cases[0]!.tags).toEqual([
      { id: 2, name: "A組", color: "#00FF00" },
      { id: 1, name: "重要", color: "#FF0000" },
    ]);
    expect(r.cases[0]).not.toHaveProperty("line_user_id");
    expect((await get("admin", "/api/cases?tag=x")).status).toBe(400);
  });

  it("對話：沒有權限回 404 並寫稽核；打開才算看到、自動更新只在 seen=1 才歸零；只有第一次打開寫 view", async () => {
    const denied = await get("m1", "/api/cases/2");
    expect(denied.status).toBe(404);
    expect(await auditRows()).toEqual([{ staff_id: 2, action: "denied", case_id: 2, detail: "", ip: null }]);
    expect((await get("m1", "/api/cases/999")).status).toBe(404);

    const poll = await (await get("m1", "/api/cases/1?poll=1")).json();
    expect(poll.case.unread).toBe(2);
    expect(seen.filter((s) => s.path.endsWith("mark_read"))).toEqual([]);
    expect((await pool.query("SELECT unread FROM app.cases WHERE id=1")).rows[0].unread).toBe(2);

    coreReply = (p) => (p.endsWith("/mark_read") ? json({ ids: [1], read_at: "2026-11-26T12:00:00+08:00" }) : json({}, 404));
    const d = await (await get("m1", "/api/cases/1")).json();
    expect(d.case.unread).toBe(2); // 回傳的是打開前的未讀數（同舊系統）
    expect(d.case).not.toHaveProperty("line_user_id");
    expect(d.messages.map((m: { text: string; read_at: string }) => [m.text, m.read_at])).toEqual([
      ["想問居家喘息", "2026-11-26T12:00:00+08:00"],
    ]);
    expect((await pool.query("SELECT unread FROM app.cases WHERE id=1")).rows[0].unread).toBe(0);
    await get("m1", "/api/cases/1?poll=1&seen=1");
    await get("m1", "/api/cases/1?before=5");
    expect((await auditRows()).map((a) => a.action)).toEqual(["denied", "denied", "view"]);
    expect(seen.filter((s) => s.path === "/internal/cases/1/mark_read")).toHaveLength(3);
  });

  it("對話：翻頁、最多 200 則、免費回覆剩餘秒數", async () => {
    await pool.query(`INSERT INTO app.messages (case_id, direction, kind, text, created_at)
      SELECT 3, 'bot', 'text', 'm' || g, now() - interval '1 hour' FROM generate_series(1, 205) g`);
    const d = await (await get("admin", "/api/cases/3")).json();
    expect(d.messages).toHaveLength(200);
    expect(d.messages[0].text).toBe("m6");
    const older = await (await get("admin", `/api/cases/3?before=${d.messages[0].id}`)).json();
    expect(older.messages.map((m: { text: string }) => m.text)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    expect(d.reply_window).toBe(0);
    await pool.query(
      "INSERT INTO app.messages (case_id, direction, kind, text, reply_token, created_at) VALUES (3, 'in', 'text', 'x', 'rt', now() - interval '20 seconds')",
    );
    const w = (await (await get("admin", "/api/cases/3?poll=1")).json()).reply_window;
    expect(w).toBeGreaterThanOrEqual(29);
    expect(w).toBeLessThanOrEqual(30);
    expect(d.notes).toMatchObject([{ body: "家屬希望週三來電", staff_name: "管理員", staff_id: 1 }]);
  });

  it("個案資料：狀態、備註名稱、指派（限管理員、限啟用人員）、標籤；稽核內容同舊格式", async () => {
    expect((await post("m1", "/api/cases/1", { status: "closed" })).status).toBe(400);
    expect((await post("m1", "/api/cases/1", { owner_id: 3 })).status).toBe(403);
    let r = await post("m1", "/api/cases/1", { status: "done", alias: "  王○○（父）" + "長".repeat(40) });
    expect(r.status).toBe(200);
    const row = (await pool.query("SELECT status, alias FROM app.cases WHERE id=1")).rows[0];
    expect(row.status).toBe("done");
    expect([...row.alias]).toHaveLength(30);
    r = await post("admin", "/api/cases/1", { owner_id: 6 });
    expect(await r.json()).toEqual({ error: "找不到這位負責人員" });
    r = await post("admin", "/api/cases/1", { owner_id: "3", tag_ids: [2, 99, "1"] });
    expect(r.status).toBe(200);
    expect((await pool.query("SELECT owner_id::int FROM app.cases WHERE id=1")).rows[0].owner_id).toBe(3);
    expect((await pool.query("SELECT tag_id::int FROM app.case_tags WHERE case_id=1 ORDER BY 1")).rows).toEqual([
      { tag_id: 1 },
      { tag_id: 2 },
    ]);
    r = await post("admin", "/api/cases/1", { owner_id: null });
    expect((await pool.query("SELECT owner_id FROM app.cases WHERE id=1")).rows[0].owner_id).toBeNull();
    const a = (await auditRows()).filter((x) => x.action === "update");
    expect(a.map((x) => x.detail)).toEqual([
      `{"status": "done", "alias": "  王○○（父）${"長".repeat(40)}"}`,
      '{"owner_id": 3, "tag_ids": [2, 99, "1"]}',
      '{"owner_id": null}',
    ]);
    expect(a[0]!.ip).toBe("203.0.113.9");
    expect((await post("admin", "/api/cases/1", { tag_ids: ["x"] })).status).toBe(400);
  });

  it("記事：新增、只有本人或管理員可改／刪", async () => {
    expect((await post("m1", "/api/cases/1/notes", { body: "   " })).status).toBe(400);
    const { id } = (await (await post("m1", "/api/cases/1/notes", { body: " 已電訪 " })).json()) as { id: number };
    expect((await pool.query("SELECT body FROM app.notes WHERE id=$1", [id])).rows[0].body).toBe("已電訪");
    await pool.query("UPDATE app.cases SET owner_id=2 WHERE id=3");
    // note 1 是管理員在個案 3 寫的：甲看得到個案但不能改別人的記事
    const other = await post("m1", "/api/notes/1", { body: "改" });
    expect(other.status).toBe(403);
    expect(await other.json()).toEqual({ error: "只能修改自己寫的記事" });
    expect((await post("m1", `/api/notes/${id}`, { body: "已電訪，下週再聯絡" })).status).toBe(200);
    expect((await post("admin", `/api/notes/${id}`, { delete: true })).status).toBe(200);
    expect((await post("m1", "/api/notes/999", { body: "x" })).status).toBe(404);
    expect((await post("m2", "/api/notes/1", { body: "x" })).status).toBe(404); // 看不到個案 3
    expect((await auditRows()).map((x) => [x.action, x.detail])).toEqual([
      ["add_note", `#${id}`],
      ["edit_note", `#${id}`],
      ["delete_note", `#${id}`],
      ["denied", ""],
    ]);
  });

  it("回覆：轉給 core、錯誤原樣轉回、成功才寫稽核", async () => {
    coreReply = (p) =>
      p.endsWith("/reply") ? json({ detail: "免費回覆的時間已過，改用推送會計入每月訊息則數" }, 409) : json({}, 404);
    let r = await post("m1", "/api/cases/1/reply", { text: "您好" });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "免費回覆的時間已過，改用推送會計入每月訊息則數" });
    coreReply = (p) => (p.endsWith("/reply") ? json({ ok: true, delivery: "push", message_id: 9 }) : json({}, 404));
    r = await post("m1", "/api/cases/1/reply", { text: " 您好 ", allow_push: true });
    expect(await r.json()).toEqual({ ok: true, delivery: "push" });
    expect(seen.at(-1)).toEqual({
      path: "/internal/cases/1/reply",
      body: { staff_id: 2, text: "您好", allow_push: true },
    });
    expect((await post("m1", "/api/cases/1/reply", { text: "長".repeat(2001) })).status).toBe(400);
    expect((await post("m1", "/api/cases/2/reply", { text: "嗨" })).status).toBe(404);
    expect((await auditRows()).map((x) => [x.action, x.detail])).toEqual([
      ["reply", "push"],
      ["denied", ""],
    ]);
  });

  it("展示帳號：管理員關掉展示功能（demo_enabled）時不能登入", async () => {
    await pool.query("UPDATE app.settings SET value = 'false' WHERE key = 'demo_enabled'");
    const r = await get("demo", "/api/cases?scope=all");
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "展示帳號目前沒有開放" });
    await pool.query("DELETE FROM app.settings WHERE key = 'demo_enabled'");
    expect((await get("demo", "/api/me")).status).toBe(403);
    expect((await get("m1", "/api/me")).status).toBe(200);
  });

  it("展示帳號：真實個案就算被指派給虛擬人員也看不到（2026-12-01）", async () => {
    // 模擬舊資料：真實個案 1 的負責人是虛擬個管師，還貼了標籤「重要」「A組」
    await pool.query("UPDATE app.cases SET owner_id = 5 WHERE id = 1");
    await pool.query("INSERT INTO app.case_tags VALUES (4, 2)");
    expect(await listIds("demo", "scope=all")).toEqual([4]);
    expect((await get("demo", "/api/cases/1")).status).toBe(404); // 看不到的個案一律 404（不透露存在）
    expect((await get("demo", "/api/cases/4")).status).toBe(200);
    // 標籤只列虛擬個案用到的，數量也只算虛擬個案
    const t = (await (await get("demo", "/api/tags")).json()) as { tags: unknown[] };
    expect(t.tags).toEqual([{ id: 2, name: "A組", color: "#00FF00", n: 1 }]);
  });

  it("展示帳號選看虛擬個管師（x-demo-as，2026-12-02）：只看那位的個案，照樣唯讀；其他帳號帶了不理", async () => {
    await pool.query(`INSERT INTO app.cases (id, line_user_id, display_name, alias, owner_id, status, created_at, demo)
      VALUES (5, 'U5', '展示自己的個案', '', 4, 'open', '2026-11-02+08', 1)`);
    const as = (who: string, v: string, path: string, init: RequestInit = {}) =>
      app().request(path, { ...init, headers: { authorization: `Bearer ${who}`, "x-demo-as": v, ...(init.headers ?? {}) } });
    const ids = async (r: Response) => ((await r.json()) as { cases: { id: number }[] }).cases.map((c) => c.id).sort();
    expect((await listIds("demo", "scope=all")).sort()).toEqual([4, 5]); // 沒選：全部虛擬個案
    expect(await ids(await as("demo", "5", "/api/cases?scope=all"))).toEqual([4]); // 選虛擬個管師 5：只看他的
    expect((await as("demo", "5", "/api/cases/5")).status).toBe(404);
    const me = (await (await as("demo", "5", "/api/me")).json()) as Record<string, unknown>;
    expect(me).toMatchObject({ id: 5, display_name: "虛擬個管師", role: "manager", demo: true, viewing: true });
    expect(me.demo_staff).toEqual([{ id: 5, display_name: "虛擬個管師" }]);
    // 選看時照樣不能寫入
    const w = await as("demo", "5", "/api/cases/4", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(w.status).toBe(403);
    // 只能選虛擬個管師：真人（2）、展示帳號以外的值一律不理
    expect((await ids(await as("demo", "2", "/api/cases?scope=all")))).toEqual([4, 5]);
    expect((await ids(await as("demo", "abc", "/api/cases?scope=all")))).toEqual([4, 5]);
    // 不是展示帳號：帶了也不理
    expect(await ids(await as("m1", "5", "/api/cases?scope=all"))).toEqual([1]);
    expect(((await (await as("m1", "5", "/api/me")).json()) as Record<string, unknown>).demo_staff).toEqual([]);
  });

  it("指派：真實個案不能交給虛擬人員、虛擬個案不能交給真實人員（2026-12-01）", async () => {
    let r = await post("admin", "/api/cases/1", { owner_id: 5 });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "真實個案不能指派給虛擬人員" });
    r = await post("admin", "/api/cases/1", { owner_id: 4 }); // 展示帳號本身也算虛擬人員
    expect(await r.json()).toEqual({ error: "真實個案不能指派給虛擬人員" });
    r = await post("admin", "/api/cases/4", { owner_id: 2 });
    expect(await r.json()).toEqual({ error: "虛擬個案只能指派給虛擬人員" });
    expect((await pool.query("SELECT owner_id::int FROM app.cases WHERE id IN (1, 4) ORDER BY id")).rows).toEqual([
      { owner_id: 2 },
      { owner_id: 5 },
    ]);
    expect((await post("admin", "/api/cases/4", { owner_id: 5 })).status).toBe(200);
    expect((await post("admin", "/api/cases/1", { owner_id: 3 })).status).toBe(200);
  });

  it("展示帳號：任何寫入都回 403", async () => {
    for (const [p, b] of [
      ["/api/cases/4", { status: "done" }],
      ["/api/cases/4/notes", { body: "x" }],
      ["/api/cases/4/reply", { text: "x" }],
    ] as const) {
      const r = await post("demo", p, b);
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({ error: DEMO_DENY });
    }
  });

  it("標籤：列表含使用數；只有管理員可新增、刪除；名稱不可重複、顏色要 #RRGGBB", async () => {
    const t = (await (await get("m1", "/api/tags")).json()) as { tags: unknown[] };
    expect(t.tags).toEqual([
      { id: 2, name: "A組", color: "#00FF00", n: 1 },
      { id: 1, name: "重要", color: "#FF0000", n: 2 },
    ]);
    expect((await post("m1", "/api/tags", { name: "x" })).status).toBe(403);
    expect(await (await post("admin", "/api/tags", { name: " 重要 " })).json()).toEqual({ error: "標籤已存在" });
    expect(await (await post("admin", "/api/tags", { name: "x", color: "red" })).json()).toEqual({ error: "顏色格式不正確" });
    expect(await (await post("admin", "/api/tags", { name: "  " })).json()).toEqual({ error: "請輸入標籤名稱" });
    const { id } = (await (await post("admin", "/api/tags", { name: "新標籤" })).json()) as { id: number };
    expect((await pool.query("SELECT color FROM app.tags WHERE id=$1", [id])).rows[0].color).toBe("#0B7A5C");
    expect((await post("admin", "/api/tags", { delete: 1 })).status).toBe(200);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.case_tags WHERE tag_id=1")).rows[0].n).toBe(0);
    expect((await auditRows()).map((x) => [x.action, x.detail])).toEqual([
      ["create_tag", "新標籤"],
      ["delete_tag", "1"],
    ]);
  });

  it("檔案：檢查權限、寫稽核、圖片 inline／其他下載、不快取", async () => {
    await pool.query(`INSERT INTO app.messages (id, case_id, direction, kind, file_object) VALUES
      (50, 1, 'in', 'image', 'cases/1/123.jpg'), (51, 1, 'in', 'file', 'cases/1/456.pdf'), (52, 1, 'in', 'image', NULL)`);
    coreReply = (p) =>
      p.startsWith("/internal/files?name=cases%2F1%2F123.jpg")
        ? new Response(new Uint8Array([255, 216]), { headers: { "content-type": "image/jpeg" } })
        : p.startsWith("/internal/files")
          ? new Response("{}", { status: 404 })
          : json({}, 404);
    let r = await get("m1", "/api/files/50");
    expect(r.status).toBe(200);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(new Uint8Array([255, 216]));
    expect(r.headers.get("content-disposition")).toBe('inline; filename="123.jpg"');
    expect(r.headers.get("cache-control")).toBe("no-store");
    r = await get("m1", "/api/files/51");
    expect(r.status).toBe(404);
    expect((await get("m1", "/api/files/52")).status).toBe(404);
    expect((await get("m2", "/api/files/50")).status).toBe(404);
    expect((await auditRows()).map((x) => [x.staff_id, x.action, x.detail])).toEqual([
      [2, "view_file", "123.jpg"],
      [3, "denied", ""],
    ]);
  });

  it("人員：管理員看全部、個管師只看啟用中的名字、展示帳號只看虛擬人員", async () => {
    const all = (await (await get("admin", "/api/staff")).json()) as { staff: { id: number }[] };
    expect(all.staff.map((s) => s.id)).toEqual([1, 2, 3, 4, 5, 6]);
    const m = (await (await get("m1", "/api/staff")).json()) as { staff: object[] };
    expect(m.staff).toEqual([
      { id: 1, display_name: "管理員", role: "admin" },
      { id: 2, display_name: "甲", role: "manager" },
      { id: 3, display_name: "乙", role: "manager" },
      { id: 4, display_name: "展示", role: "manager" },
      { id: 5, display_name: "虛擬個管師", role: "manager" },
    ]);
    const d = (await (await get("demo", "/api/staff")).json()) as { staff: { id: number }[] };
    expect(d.staff.map((s) => s.id)).toEqual([4, 5]);
  });
});
