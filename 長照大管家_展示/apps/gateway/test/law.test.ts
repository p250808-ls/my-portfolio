/** /api/law：身分驗證、email 綁定、展示帳號、轉給 core、錯誤轉送、稽核。需要 TEST_DATABASE_URL（本機 Postgres）。 */
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Identity } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { CoreClient } from "../src/core.js";

const url = process.env.TEST_DATABASE_URL;
const config = loadConfig({ INTERNAL_TOKEN: "t", WEB_ORIGINS: "http://localhost:5173" });

const tokens: Record<string, Identity> = {
  "tok-a": { uid: "uid-a", email: "A@Example.org", emailVerified: true },
  "tok-unverified": { uid: "uid-x", email: "b@example.org", emailVerified: false },
  "tok-demo": { uid: "uid-demo", emailVerified: false },
  "tok-stranger": { uid: "uid-s", email: "who@example.org", emailVerified: true },
};
const verify = async (t: string) => {
  const id = tokens[t];
  if (!id) throw new Error("bad token");
  return id;
};

interface Seen {
  path: string;
  body: unknown;
}

function fakeCore(seen: Seen[], reply: (path: string) => Response) {
  return (async (input: string, init?: RequestInit) => {
    const path = input.replace("http://core", "");
    seen.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return reply(path);
  }) as unknown as typeof fetch;
}

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

describe.skipIf(!url)("/api/law", () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE app.staff, app.law_queries, app.audit RESTART IDENTITY CASCADE");
    await pool.query("INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true') ON CONFLICT (key) DO UPDATE SET value = 'true'");
    await pool.query(`INSERT INTO app.staff (id, username, display_name, role, email, firebase_uid, demo, active) VALUES
      (1, 'a', '甲', 'manager', 'a@example.org', NULL, 0, true),
      (2, 'b', '乙', 'manager', 'b@example.org', NULL, 0, true),
      (3, 'demo-account', '展示', 'manager', NULL, 'uid-demo', 1, true)`);
  });

  function app(seen: Seen[], reply: (p: string) => Response) {
    return createApp({ config, pool, verify, core: new CoreClient("http://core", "t", fakeCore(seen, reply)) });
  }

  const post = (token: string, body: unknown) => ({
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  it("沒有 token、token 無效、不在人員名單 → 401/403", async () => {
    const a = app([], () => json({}));
    expect((await a.request("/api/law")).status).toBe(401);
    expect((await a.request("/api/law", { headers: { authorization: "Bearer nope" } })).status).toBe(401);
    expect((await a.request("/api/law", { headers: { authorization: "Bearer tok-stranger" } })).status).toBe(403);
    // email 未驗證不能綁定
    expect((await a.request("/api/law", { headers: { authorization: "Bearer tok-unverified" } })).status).toBe(403);
  });

  it("第一次登入用已驗證 email（不分大小寫）綁定 uid，staff_id 由伺服器帶入", async () => {
    const seen: Seen[] = [];
    const a = app(seen, () => json({ queries: [], left: 100 }));
    const res = await a.request("/api/law", { headers: { authorization: "Bearer tok-a" } });
    expect(res.status).toBe(200);
    expect(seen[0]?.path).toBe("/internal/law/list?staff_id=1");
    const r = await pool.query("SELECT firebase_uid FROM app.staff WHERE id = 1");
    expect(r.rows[0].firebase_uid).toBe("uid-a");
  });

  it("送出查詢：網頁帶的 staff_id 會被忽略；寫稽核只記字數", async () => {
    const seen: Seen[] = [];
    const a = app(seen, () =>
      json({ query: { id: 7, question: "居家喘息一年幾天？", reused_from: null }, left: 99 }),
    );
    const res = await a.request("/api/law", post("tok-a", { question: "居家喘息一年幾天？", staff_id: 2, mode: "ask" }));
    expect(res.status).toBe(200);
    expect(seen[0]?.body).toEqual({ staff_id: 1, via: "crm", question: "居家喘息一年幾天？", mode: "ask" });
    const audit = await pool.query("SELECT staff_id, action, detail FROM app.audit");
    expect(audit.rows).toEqual([{ staff_id: "1", action: "law_query", detail: "#7（9 字）" }]);
  });

  it("展示帳號不能送出", async () => {
    const seen: Seen[] = [];
    const res = await app(seen, () => json({})).request("/api/law", post("tok-demo", { question: "x" }));
    expect(res.status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it("core 的 400／404／429 原樣轉回訊息；其他錯誤回 502", async () => {
    const a429 = app([], () => json({ detail: "今天已查詢 100 次，請明天再試" }, 429));
    const r1 = await a429.request("/api/law", post("tok-a", { question: "x" }));
    expect(r1.status).toBe(429);
    expect(await r1.json()).toEqual({ error: "今天已查詢 100 次，請明天再試" });
    const a500 = app([], () => json({ detail: "內部錯誤細節" }, 500));
    const r2 = await a500.request("/api/law", post("tok-a", { question: "x" }));
    expect(r2.status).toBe(502);
    expect(JSON.stringify(await r2.json())).not.toContain("內部錯誤細節");
  });

  it("刪除整串", async () => {
    const seen: Seen[] = [];
    const a = app(seen, () => json({ ok: true, deleted: 2 }));
    const res = await a.request("/api/law/5/delete", { method: "POST", headers: { authorization: "Bearer tok-a" } });
    expect(res.status).toBe(200);
    expect(seen[0]).toEqual({ path: "/internal/law/delete", body: { staff_id: 1, id: 5 } });
    expect((await a.request("/api/law/abc/delete", { method: "POST", headers: { authorization: "Bearer tok-a" } })).status).toBe(400);
  });
});

describe.skipIf(!url)("/api/me", () => {
  it("回傳登入人員；展示帳號標記 demo", async () => {
    const pool = new pg.Pool({ connectionString: url });
    try {
      await pool.query("TRUNCATE app.staff, app.law_queries, app.audit RESTART IDENTITY CASCADE");
      await pool.query("INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true') ON CONFLICT (key) DO UPDATE SET value = 'true'");
      await pool.query(`INSERT INTO app.staff (id, username, display_name, role, email, firebase_uid, demo) VALUES
        (1, 'a', '甲', 'admin', 'a@example.org', NULL, 0), (3, 'demo-account', '展示', 'manager', NULL, 'uid-demo', 1)`);
      const a = createApp({ config, pool, verify, core: new CoreClient("http://core", "t") });
      const me = await a.request("/api/me", { headers: { authorization: "Bearer tok-a" } });
      expect(await me.json()).toEqual({ id: 1, display_name: "甲", role: "admin", demo: false, delegators: [], viewing: false, demo_staff: [] });
      const demo = await a.request("/api/me", { headers: { authorization: "Bearer tok-demo" } });
      expect(((await demo.json()) as { demo: boolean }).demo).toBe(true);
    } finally {
      await pool.end();
    }
  });
});

describe.skipIf(!url)("findStaff 綁定規則", () => {
  it("開發登入不寫入 firebase_uid；已綁定的人員不會被同 email 的新身分改綁", async () => {
    const { findStaff } = await import("../src/auth.js");
    const pool = new pg.Pool({ connectionString: url });
    try {
      await pool.query("TRUNCATE app.staff, app.law_queries, app.audit RESTART IDENTITY CASCADE");
      await pool.query("INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true') ON CONFLICT (key) DO UPDATE SET value = 'true'");
      await pool.query(`INSERT INTO app.staff (id, username, display_name, role, email) VALUES (1, 'a', '甲', 'admin', 'a@example.org')`);
      expect(await findStaff(pool, { uid: "dev-a@example.org", email: "a@example.org", emailVerified: true, dev: true })).toMatchObject({ id: 1 });
      expect((await pool.query("SELECT firebase_uid FROM app.staff WHERE id = 1")).rows[0].firebase_uid).toBeNull();
      expect(await findStaff(pool, { uid: "real-uid", email: "A@example.org", emailVerified: true })).toMatchObject({ id: 1 });
      expect(await findStaff(pool, { uid: "other-uid", email: "a@example.org", emailVerified: true })).toBeNull();
      expect(await findStaff(pool, { uid: "real-uid", emailVerified: false })).toMatchObject({ id: 1 });
    } finally {
      await pool.end();
    }
  });
});
