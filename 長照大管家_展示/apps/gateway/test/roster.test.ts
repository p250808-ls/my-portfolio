/** 照管名冊：比對、匯入、匯出（2026-11-29 使用者要求；新系統新增）。API 部分需要 TEST_DATABASE_URL。
 * core（讀檔、清理、加密、產生 Excel）用假的：回傳固定的清理結果，記下送去產生 Excel 的內容。 */
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { clock } from "../src/appts.js";
import type { Identity } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { CoreClient } from "../src/core.js";
import { compareRoster, planImport, roc, type CaseRow, type CleanRow } from "../src/routes/roster.js";
import { clearWorkSettings, type WorkSettings } from "../src/work/days.js";

const row = (n: number, o: Partial<CleanRow>): CleanRow => ({
  row: n,
  name: "",
  owner_text: "",
  owner_id: null,
  birth: null,
  id_hash: null,
  id_enc: null,
  id_mask: "",
  errors: [],
  warnings: [],
  ...o,
});
const kase = (id: number, o: Partial<CaseRow>): CaseRow => ({
  id,
  display_name: "",
  alias: "",
  elder_name: "",
  elder_birth: null,
  owner_id: null,
  owner_name: null,
  id_hash: null,
  id_mask: "",
  closed: false,
  no_line: false,
  ...o,
});

describe("比對規則", () => {
  it("民國日期", () => {
    expect(roc("1968-03-11")).toBe("057/03/11");
    expect(roc(null)).toBe("");
  });
  it("身分證優先，其次姓名＋出生日期；有不同逐欄列出；平台有、名冊沒有另外列", () => {
    const cases = [
      kase(1, { elder_name: "王小明", elder_birth: "1968-03-11", owner_id: 2, owner_name: "甲", id_hash: "h1", id_mask: "A1******89" }),
      kase(2, { elder_name: "李 四", elder_birth: "1950-01-01", owner_id: 2, owner_name: "甲" }),
      kase(3, { alias: "張三", display_name: "張家女兒" }), // 沒填長者資料：建議對應
      kase(4, { elder_name: "趙五", elder_birth: "1940-05-05", closed: true }),
      kase(5, { elder_name: "孫七", elder_birth: "1930-01-01", owner_id: 3, owner_name: "乙" }), // 名冊沒有
      kase(6, { elder_name: "周八", elder_birth: "1931-01-01" }),
      kase(7, { elder_name: "周八", elder_birth: "1931-01-01" }),
    ];
    const rows = [
      row(2, { name: "王小明", owner_text: "甲", owner_id: 2, birth: "1968-03-11", id_hash: "h1", id_mask: "A1******89" }),
      row(3, { name: "王大明", owner_text: "乙", owner_id: 3, birth: "1968-03-12", id_hash: "h1", id_mask: "A1******89" }), // 同一個身分證第二次
      row(4, { name: "李四", owner_text: "乙", owner_id: 3, birth: "1950-01-01", id_hash: "h2", id_mask: "B1******11" }),
      row(5, { name: "張三", birth: "1945-02-02" }),
      row(6, { name: "錢六", birth: "1946-02-02" }),
      row(7, { name: "趙五", birth: "1940-05-05" }),
      row(8, { name: "周八", birth: "1931-01-01" }),
      row(9, { name: "壞", errors: ["沒有出生日期"] }),
    ];
    const r = compareRoster(rows, cases);
    const by = Object.fromEntries(r.items.map((x) => [x.row, x]));
    expect(by[2]).toMatchObject({ status: "same", how: "id", case: { id: 1 } });
    expect(by[3]).toMatchObject({ status: "ambiguous", note: "和第 2 列對應到同一位個案（#1）" });
    expect(by[4]!.status).toBe("diff");
    expect(by[4]!.how).toBe("name_birth"); // 姓名空白不影響
    expect(by[4]!.diffs).toEqual([
      { field: "owner", label: "主責個管師", from: "甲", to: "乙" },
      { field: "id", label: "身分證字號", from: "（空白）", to: "B1******11" },
    ]);
    expect(by[5]).toMatchObject({ status: "new", default_action: "link", default_case: 3 });
    expect(by[6]).toMatchObject({ status: "new", default_action: "create", suggestions: [] });
    expect(by[7]).toMatchObject({ status: "same", note: "平台上這位個案已結案" });
    expect(by[8]!.status).toBe("ambiguous");
    expect(by[9]!.status).toBe("problem");
    expect(r.platform_only.map((x) => x.id)).toEqual([5, 6, 7]);
    expect(r.counts).toEqual({ same: 2, diff: 1, new: 2, ambiguous: 2, problem: 1, platform_only: 3 });

    // 套用前的檢查
    expect(planImport(r, rows, cases, [{ row: 2, action: "update" }])).toMatch(/沒有要更新/);
    expect(planImport(r, rows, cases, [{ row: 6, action: "link", case_id: 1 }])).toMatch(/已經對應到名冊的另一列/);
    expect(planImport(r, rows, cases, [{ row: 6, action: "link", case_id: 99 }])).toMatch(/找不到個案 #99/);
    expect(planImport(r, rows, cases, [{ row: 5, action: "link", case_id: 3 }, { row: 6, action: "link", case_id: 3 }])).toMatch(/被兩列對應到/);
    expect(planImport(r, rows, cases, [{ row: 42, action: "create" }])).toMatch(/沒有第 42 列/);
    const ok = planImport(r, rows, cases, [{ row: 4, action: "update" }, { row: 6, action: "create" }]);
    expect(Array.isArray(ok) && ok.map((x) => [x.action, x.caseId])).toEqual([["update", 2], ["create", null]]);
  });
});

const url = process.env.TEST_DATABASE_URL;
const config = loadConfig({ INTERNAL_TOKEN: "t", WEB_ORIGINS: "http://localhost:5173" });
const ids: Record<string, Identity> = {
  admin: { uid: "u-admin", email: "admin@example.org", emailVerified: true },
  m1: { uid: "u-m1", email: "m1@example.org", emailVerified: true },
};
const verify = async (t: string) => {
  const id = ids[t];
  if (!id) throw new Error("bad token");
  return id;
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const SET: WorkSettings = { holidays: [], makeup_days: [], work_params: {}, push_enabled: false, push_time: "08:30" };

describe.skipIf(!url)("/api/roster", () => {
  let pool: pg.Pool;
  let parsedRows: CleanRow[] = [];
  let sent: { path: string; body: any }[] = [];
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    clock.now = () => Date.UTC(2026, 10, 29, 1, 0);
    clearWorkSettings();
    sent = [];
    await pool.query(
      `TRUNCATE app.staff, app.cases, app.case_episodes, app.messages, app.appointments, app.calls, app.flows, app.case_tags,
                app.delegations, app.audit, app.settings RESTART IDENTITY CASCADE`,
    );
    await pool.query(`INSERT INTO app.staff (id, username, display_name, role, email, demo, active) VALUES
      (1, 'admin', '管理員', 'admin', 'admin@example.org', 0, true),
      (2, 'm1', '甲', 'manager', 'm1@example.org', 0, true),
      (3, 'm2', '乙', 'manager', 'm2@example.org', 0, true)`);
    await pool.query(`INSERT INTO app.cases (id, line_user_id, display_name, alias, owner_id, elder_name, elder_birth, id_hash, id_enc, id_mask, created_at, demo) VALUES
      (1, 'U1', '王家', '', 2, '王小明', '1968-03-11', 'h1', 'enc1', 'A1******89', '2026-01-05+08', 0),
      (2, 'U2', '張家女兒', '張三', 2, '', NULL, NULL, NULL, '', '2026-01-05+08', 0),
      (3, 'U3', '虛擬', '錢六', 2, '', NULL, NULL, NULL, '', '2026-01-05+08', 1)`);
    await pool.query("SELECT setval(pg_get_serial_sequence('app.cases', 'id'), 3)");
    parsedRows = [
      row(2, { name: "王小明", owner_text: "乙", owner_id: 3, birth: "1968-03-11", id_hash: "h1", id_enc: "enc1b", id_mask: "A1******89" }),
      row(3, { name: "張三", owner_text: "甲", owner_id: 2, birth: "1945-02-02", id_hash: "h2", id_enc: "enc2", id_mask: "B1******11" }),
      row(4, { name: "錢六", owner_text: "乙", owner_id: 3, birth: "1946-02-02", id_hash: "h3", id_enc: "enc3", id_mask: "C1******22" }),
    ];
  });

  function app() {
    const fake = (async (input: string, init?: RequestInit) => {
      const path = input.replace("http://core", "");
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      sent.push({ path, body });
      if (path === "/internal/settings/work") return json(SET);
      if (path === "/internal/roster/parse")
        return json({ columns: {}, missing: [], rows: parsedRows, summary: { rows: parsedRows.length } });
      if (path === "/internal/roster/xlsx") return new Response(new Uint8Array([80, 75, 3, 4]), { status: 200 });
      return json({ detail: "nope" }, 404);
    }) as unknown as typeof fetch;
    return createApp({ config, pool, verify, core: new CoreClient("http://core", "t", fake) });
  }
  const upload = async (who: string, path: string, extra: Record<string, string> = {}) => {
    const fd = new FormData();
    fd.append("file", new File([new Uint8Array([80, 75])], "名冊.xlsx"));
    for (const [k, v] of Object.entries(extra)) fd.append(k, v);
    return app().request(path, { method: "POST", headers: { authorization: `Bearer ${who}` }, body: fd });
  };

  it("只有管理員；比對不改資料、不送雜湊與密文到網頁", async () => {
    expect((await upload("m1", "/api/roster/compare")).status).toBe(403);
    const r = await upload("admin", "/api/roster/compare");
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).not.toMatch(/enc1b|"h1"|id_hash|id_enc/);
    const b = JSON.parse(text);
    expect(b.counts).toEqual({ same: 0, diff: 1, new: 2, ambiguous: 0, problem: 0, platform_only: 0 });
    expect(b.items[1]).toMatchObject({ default_action: "link", default_case: 2 });
    expect(b.items[2]).toMatchObject({ default_action: "create" }); // 虛擬個案不對應
    expect(sent.find((x) => x.path === "/internal/roster/parse")!.body.staff.map((s: { id: number }) => s.id)).toEqual([1, 2, 3]);
    expect((await pool.query("SELECT owner_id::int AS o FROM app.cases WHERE id = 1")).rows[0].o).toBe(2);
    const x = await upload("admin", "/api/roster/compare.xlsx");
    expect(x.headers.get("content-type")).toMatch(/spreadsheetml/);
    const sheets = sent.find((s) => s.path === "/internal/roster/xlsx")!.body.sheets;
    expect(sheets[0].rows[0].slice(5, 7)).toEqual(["有不同", "主責個管師：甲 → 乙"]);
  });

  it("匯入：更新、對應、建立未加 LINE 的個案；記系統訊息與稽核（不記生日、身分證）", async () => {
    const bad = await upload("admin", "/api/roster/import", { decisions: JSON.stringify([{ row: 2, action: "create" }]) });
    expect(bad.status).toBe(400);
    const r = await upload("admin", "/api/roster/import", {
      decisions: JSON.stringify([
        { row: 2, action: "update" },
        { row: 3, action: "link", case_id: 2 },
        { row: 4, action: "create" },
      ]),
    });
    expect(await r.json()).toEqual({ ok: true, updated: 1, linked: 1, created: 1 });
    const cs = (
      await pool.query(
        `SELECT id::int AS id, line_user_id, display_name, followed, owner_id::int AS owner_id, elder_name, elder_birth::text AS b,
                id_hash, id_enc, id_mask, roster_at IS NOT NULL AS r FROM app.cases ORDER BY id`,
      )
    ).rows;
    expect(cs[0]).toMatchObject({ owner_id: 3, id_enc: "enc1b", r: true });
    expect(cs[1]).toMatchObject({ elder_name: "張三", b: "1945-02-02", id_hash: "h2", line_user_id: "U2" });
    expect(cs[3]).toMatchObject({ id: 4, line_user_id: null, display_name: "錢六", followed: false, owner_id: 3, id_mask: "C1******22" });
    const msgs = (await pool.query("SELECT case_id::int AS c, text FROM app.messages ORDER BY id")).rows;
    expect(msgs.map((m) => m.c)).toEqual([1, 2, 4]);
    expect(msgs[0].text).toBe("依照管名冊更新主責個管師（主責：乙）・管理員");
    const au = (await pool.query("SELECT action, case_id::int AS c, detail FROM app.audit WHERE action LIKE 'roster%' ORDER BY id")).rows;
    expect(au.map((a) => a.action)).toEqual(["roster_update", "roster_link", "roster_create", "roster_import"]);
    expect(au.map((a) => a.detail).join()).not.toMatch(/1945|B1|h2|enc/);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.case_episodes WHERE case_id = 4")).rows[0].n).toBe(1);

    // 未加 LINE：列表標示、追蹤工作照算、不能回覆
    const list = await app().request("/api/cases?scope=all", { headers: { authorization: "Bearer admin" } });
    const c4 = (await list.json()).cases.find((c: { id: number }) => c.id === 4);
    expect(c4).toMatchObject({ no_line: true });
    const w = await app().request("/api/work", { headers: { authorization: "Bearer admin" } });
    expect(w.status).toBe(200);
  });

  it("匯出：開案中的個案、身分證交給 core 解開；記稽核", async () => {
    await pool.query("UPDATE app.cases SET closed_at = now() WHERE id = 2");
    const r = await app().request("/api/roster/export", { headers: { authorization: "Bearer admin" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toMatch(/filename\*=UTF-8''/);
    const sh = sent.find((s) => s.path === "/internal/roster/xlsx")!.body.sheets[0];
    expect(sh.rows).toEqual([["王小明", "甲", "057/03/11", { id_enc: "enc1" }, "#1", "開案中", "已加"]]);
    await app().request("/api/roster/export?scope=all", { headers: { authorization: "Bearer admin" } });
    expect(sent.filter((s) => s.path === "/internal/roster/xlsx").at(-1)!.body.sheets[0].rows.length).toBe(2);
    expect((await app().request("/api/roster/export", { headers: { authorization: "Bearer m1" } })).status).toBe(403);
    const au = (await pool.query("SELECT detail FROM app.audit WHERE action = 'roster_export' ORDER BY id")).rows;
    expect(au.map((a) => a.detail)).toEqual(['{"n": 1, "scope": "open"}', '{"n": 2, "scope": "all"}']);
  });
});
