/** 個案計畫（⑥）：HTML 清理（純函式）與 /api/plans* 的版本、衝突、權限、稽核（需要 TEST_DATABASE_URL）。
 * 和舊系統逐字比對（含隨機產生的 HTML）在 eval/compare_plans.py。 */
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { clock } from "../src/appts.js";
import type { Identity } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { CoreClient } from "../src/core.js";
import { cleanHtml, unescape } from "../src/plans/clean.js";
import { DEMO_DENY } from "../src/routes/cases.js";
import { pyIntStrict } from "../src/routes/plans.js";

describe("HTML 清理（同舊系統 _Clean）", () => {
  it("只留白名單標籤、不留屬性；span 只留字級", () => {
    expect(cleanHtml('<p onclick="x()">a <b>b</b> <a href="javascript:x">c</a></p>')).toBe("<p>a <b>b</b> c</p>");
    expect(cleanHtml('<span class="fs-l">大</span><span class="red">x</span><span style="color:red">y</span>')).toBe(
      '<span class="fs-l">大</span><span>x</span><span>y</span>',
    );
    expect(cleanHtml('<span class=" fs-xl " class="fs-s">z</span>')).toBe('<span class="fs-s">z</span>');
  });
  it("script／style 整段丟掉；標籤改名；補齊沒關的標籤", () => {
    expect(cleanHtml("<p>a<script>alert('<b>')</script>b<style>p{}</style></p>")).toBe("<p>ab</p>");
    expect(cleanHtml("<h1>t</h1><h5>u</h5><strike>v</strike><del>w</del>")).toBe("<h2>t</h2><h3>u</h3><s>v</s><s>w</s>");
    expect(cleanHtml("<ul><li>a<li>b</ul><p>c<p>d")).toBe("<ul><li>a</li><li>b</li></ul><p>c</p><p>d</p>");
    expect(cleanHtml("<b><i>x</b>y")).toBe("<b><i>x</i></b>y");
    expect(cleanHtml("a<br/>b<hr>c<br>")).toBe("a<br>b<hr>c<br>");
  });
  it("文字跳脫與字元參照", () => {
    expect(cleanHtml("1 < 2 & 3 > 2")).toBe("1 &lt; 2 &amp; 3 &gt; 2");
    expect(cleanHtml("&lt;script&gt; &amp; &#x41; &notit; &#128;")).toBe("&lt;script&gt; &amp; A ¬it; €");
    expect(cleanHtml("<!-- 註解 -->a<!DOCTYPE html><?x?>b")).toBe("ab");
    expect(cleanHtml(null)).toBe("");
    expect(unescape("&#0;&#xD800;&#1;")).toBe("��");
  });
  it("Python int() 的錯誤訊息", () => {
    expect(pyIntStrict(" 3 ")).toBe(3);
    expect(pyIntStrict(2.9)).toBe(2);
    expect(pyIntStrict("x")).toBe("invalid literal for int() with base 10: 'x'");
    expect(pyIntStrict(null)).toBe("int() argument must be a string, a bytes-like object or a real number, not 'NoneType'");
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
const at = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +s.slice(11, 13), +s.slice(14, 16)) - 8 * 3600_000;
const realNow = clock.now;
afterEach(() => {
  clock.now = realNow;
});

describe.skipIf(!url)("/api/plans", () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    clock.now = () => at("2026-11-27 09:00");
    await pool.query(`TRUNCATE app.staff, app.cases, app.plans, app.plan_revisions, app.delegations, app.audit, app.settings RESTART IDENTITY CASCADE`);
    await pool.query(`INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true')`);
    await pool.query(`INSERT INTO app.staff (id, username, display_name, role, email, demo, active) VALUES
      (1, 'admin', '管理員', 'admin', 'admin@example.org', 0, true),
      (2, 'm1', '甲', 'manager', 'm1@example.org', 0, true),
      (3, 'm2', '乙', 'manager', 'm2@example.org', 0, true),
      (4, 'demo-account', '展示', 'manager', NULL, 1, true)`);
    await pool.query("UPDATE app.staff SET firebase_uid = 'u-demo' WHERE id = 4");
    await pool.query(`INSERT INTO app.cases (id, line_user_id, display_name, alias, owner_id, followed) VALUES
      (1, 'U1', '王小明', '', 2, true), (2, 'U2', '陳美麗', '陳○○', 3, true)`);
  });

  const app = () => createApp({ config, pool, verify, core: new CoreClient("http://core", "t", (async () => new Response("{}")) as never) });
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
  const revs = async () => (await pool.query("SELECT plan_id::int, title, body, staff_id::int FROM app.plan_revisions ORDER BY id")).rows;

  it("新增、清單、搜尋、權限", async () => {
    let [st, p] = await post("m1", "/api/plans", { case_id: 1, title: "  " });
    expect(st).toBe(200);
    expect(p).toMatchObject({ id: 1, case_id: 1, title: "個案計畫 2026-11-27", body: "", version: 1, deleted: 0, created_by: 2, updated_by: 2 });
    expect(p).toMatchObject({ created_at: "2026-11-27T09:00:00", case_name: "王小明", updated_by_name: "甲" });
    [st, p] = await post("m2", "/api/plans", { case_id: "2", title: "乙的計畫" });
    expect(p.id).toBe(2);
    expect(await post("m1", "/api/plans", { case_id: 2 })).toEqual([404, { error: "找不到個案或沒有權限" }]);
    expect(await post("m1", "/api/plans", { case_id: "x" })).toEqual([400, { error: "請選擇個案" }]);
    expect(await post("demo", "/api/plans", { case_id: 1 })).toEqual([403, { error: DEMO_DENY }]);

    expect((await get("m1", "/api/plans"))[1].plans.map((x: { id: number }) => x.id)).toEqual([1]);
    expect((await get("admin", "/api/plans"))[1].plans.map((x: { id: number }) => x.id)).toEqual([1, 2]);
    expect((await get("admin", "/api/plans?q=陳○"))[1].plans.map((x: { id: number }) => x.id)).toEqual([2]);
    expect((await get("admin", "/api/plans?case=1"))[1].plans).toMatchObject([{ id: 1, size: 0, case_alias: "" }]);
    expect(await get("m1", "/api/plans?case=2")).toEqual([404, { error: "找不到個案或沒有權限" }]);
    expect(await get("m1", "/api/plans/2")).toEqual([404, { error: "找不到個案或沒有權限" }]);
    expect(await get("m1", "/api/plans/99")).toEqual([404, { error: "找不到這份計畫" }]);

    // 代理：今天由乙代理甲 → 乙看得到甲的個案計畫
    await pool.query(`INSERT INTO app.delegations (from_staff, to_staff, starts_on, ends_on, created_by) VALUES (2, 3, '2026-11-27', '2026-11-27', 1)`);
    expect((await get("m2", "/api/plans"))[1].plans.map((x: { id: number }) => x.id)).toEqual([1, 2]);

    // 查看：30 分鐘內只記一次
    await get("m1", "/api/plans/1");
    await get("m1", "/api/plans/1");
    clock.now = () => at("2026-11-27 09:31");
    await get("m1", "/api/plans/1");
    expect((await audits()).map((a) => [a.staff_id, a.action, a.case_id, a.detail])).toEqual([
      [2, "plan_create", 1, "#1"],
      [3, "plan_create", 2, "#2"],
      [2, "denied", 2, ""],
      [2, "denied", 2, ""],
      [2, "denied", 2, ""],
      [2, "plan_view", 1, "#1"],
      [2, "plan_view", 1, "#1"],
    ]);
  });

  it("存檔：清理、版本每 10 分鐘留一個、衝突、覆蓋、還原、刪除", async () => {
    await post("m1", "/api/plans", { case_id: 1, title: "計畫" });
    // 第一次存：原本空白 → 不留版本
    let [st, r] = await post("m1", "/api/plans/1", { title: "計畫", body: "<p onclick=x>一</p><script>x</script>", version: 1 });
    expect([st, r]).toEqual([200, { version: 2, updated_at: "2026-11-27T09:00:00" }]);
    expect((await get("m1", "/api/plans/1"))[1].body).toBe("<p>一</p>");
    // 內容相同：不加版本
    expect((await post("m1", "/api/plans/1", { title: "計畫", body: "<p>一</p>", version: 2 }))[1].version).toBe(2);
    // 有內容 → 留版本；5 分鐘內再改不留；10 分鐘後再留
    clock.now = () => at("2026-11-27 09:01");
    expect((await post("m1", "/api/plans/1", { title: "計畫", body: "<p>二</p>", version: 2 }))[1].version).toBe(3);
    clock.now = () => at("2026-11-27 09:06");
    expect((await post("m1", "/api/plans/1", { title: "計畫", body: "<p>三</p>", version: 3 }))[1].version).toBe(4);
    clock.now = () => at("2026-11-27 09:12");
    expect((await post("m1", "/api/plans/1", { title: "計畫", body: "<p>四</p>", version: 4 }))[1].version).toBe(5);
    expect((await revs()).map((v) => v.body)).toEqual(["<p>一</p>", "<p>三</p>"]);

    // 衝突：乙（代理）拿舊版本存 → 409；甲同內容補送不算衝突
    await pool.query(`INSERT INTO app.delegations (from_staff, to_staff, starts_on, ends_on, created_by) VALUES (2, 3, '2026-11-27', '2026-11-27', 1)`);
    [st, r] = await post("m2", "/api/plans/1", { title: "計畫", body: "<p>乙</p>", version: 4 });
    expect(st).toBe(409);
    expect(r).toEqual({
      error: "這份計畫已被其他人修改",
      conflict: true,
      current: { version: 5, title: "計畫", body: "<p>四</p>", updated_at: "2026-11-27T09:12:00", updated_by_name: "甲" },
    });
    expect(await post("m1", "/api/plans/1", { title: "計畫", body: "<p>四</p>", version: 3 })).toEqual([200, { version: 5, updated_at: "2026-11-27T09:12:00" }]);
    // 用我的覆蓋：對方內容一定先留成版本
    clock.now = () => at("2026-11-27 09:13");
    expect((await post("m2", "/api/plans/1", { title: "計畫", body: "<p>乙</p>", version: 5, overwrite: true }))[1].version).toBe(6);
    expect((await revs()).at(-1)).toEqual({ plan_id: 1, title: "計畫", body: "<p>四</p>", staff_id: 3 });

    expect(await post("m1", "/api/plans/1", { body: "x".repeat(300_001), version: 6 })).toEqual([400, { error: "內容太長，請拆成兩份計畫" }]);
    expect(await post("m1", "/api/plans/1", { body: "", version: "v" })).toEqual([400, { error: "invalid literal for int() with base 10: 'v'" }]);
    expect(await post("demo", "/api/plans/1", { body: "", version: 6 })).toEqual([403, { error: DEMO_DENY }]);

    // 版本紀錄與還原
    const [, list] = await get("m1", "/api/plans/1/revisions");
    expect(list.revisions.map((v: { id: number; size: number; staff_name: string }) => [v.id, v.size, v.staff_name])).toEqual([
      [3, 8, "乙"],
      [2, 8, "甲"],
      [1, 8, "甲"],
    ]);
    expect((await get("m1", "/api/plans/1/revisions/2"))[1]).toMatchObject({ id: 2, plan_id: 1, body: "<p>三</p>", staff_id: 2 });
    expect(await get("m1", "/api/plans/1/revisions/9")).toEqual([404, { error: "找不到這個版本" }]);
    expect(await post("m1", "/api/plans/1/restore", { rev_id: 9 })).toEqual([404, { error: "找不到這個版本" }]);
    [st, r] = await post("m1", "/api/plans/1/restore", { rev_id: 2 });
    expect([st, r.body, r.version]).toEqual([200, "<p>三</p>", 7]);
    expect((await revs()).at(-1)?.body).toBe("<p>乙</p>"); // 還原前的內容也留版本

    // 刪除＝隱藏，刪除前留版本
    expect(await post("m1", "/api/plans/1/delete", {})).toEqual([200, { ok: true }]);
    expect(await get("m1", "/api/plans/1")).toEqual([404, { error: "找不到這份計畫" }]);
    expect((await pool.query("SELECT deleted, version FROM app.plans WHERE id = 1")).rows[0]).toEqual({ deleted: true, version: 7 });
    expect((await revs()).length).toBe(5);
    expect((await audits()).filter((a) => a.action !== "plan_view").map((a) => [a.staff_id, a.action, a.detail])).toEqual([
      [2, "plan_create", "#1"],
      [2, "plan_edit", "#1"],
      [3, "plan_edit", "#1"],
      [2, "plan_restore", "#1 版本 2"],
      [2, "plan_delete", "#1 計畫"],
    ]);
  });
});
