/** LIFF：LINE ID token 驗證、試算轉送、問題詢問、手機法規查詢只給綁定的個管師。 */
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { CoreClient } from "../src/core.js";
import { lineLiffVerifier, LiffAuthError } from "../src/liff.js";

const FAMILY = "U" + "a".repeat(32);
const STAFF = "U" + "b".repeat(32);
const config = loadConfig({ INTERNAL_TOKEN: "t", LIFF_ID: "1234567890-abcd" });
const verify = async () => {
  throw new Error("後台登入不應被呼叫");
};
const verifyLiff = async (tok: string) => {
  if (tok === "tok-family") return FAMILY;
  if (tok === "tok-staff") return STAFF;
  throw new LiffAuthError("登入已過期，請從選單重新開啟", 401);
};

interface Seen {
  path: string;
  body: unknown;
}

function fakeCore(seen: Seen[]) {
  return (async (input: string, init?: RequestInit) => {
    const path = input.replace("http://core", "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    seen.push({ path, body });
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (path === "/internal/liff/whoami") {
      const uid = (body as { line_user_id: string }).line_user_id;
      return json({ staff: uid === STAFF ? { id: 7, display_name: "甲", role: "manager", demo: 0 } : null });
    }
    if (path === "/internal/liff/ask") return json({ ok: true, asks: [{ text: "q" }] });
    if (path === "/internal/liff/asks") return json({ asks: [] });
    if (path.startsWith("/internal/law/list")) return json({ queries: [], left: 100 });
    if (path === "/internal/law/query") return json({ query: { id: 1, question: "居家喘息", reused_from: null }, left: 99 });
    if (path === "/internal/calc/options") return json({ services: [] });
    if (path === "/internal/calc/estimate") return json({ care: null });
    return json({ detail: "nope" }, 404);
  }) as unknown as typeof fetch;
}

describe("lineLiffVerifier", () => {
  it("用 LIFF ID 的 channel 驗證、快取結果；過期與別的 channel 都拒絕", async () => {
    let calls = 0;
    const fake = (async (_u: string, init?: RequestInit) => {
      calls++;
      const p = new URLSearchParams(String(init?.body));
      expect(p.get("client_id")).toBe("1234567890");
      if (p.get("id_token") === "expired") return new Response("{}", { status: 400 });
      if (p.get("id_token") === "other") return new Response(JSON.stringify({ sub: FAMILY, aud: "999", exp: 9e9 }));
      return new Response(JSON.stringify({ sub: FAMILY, aud: "1234567890", exp: Date.now() / 1000 + 3600 }));
    }) as unknown as typeof fetch;
    const v = lineLiffVerifier("1234567890-abcd", fake);
    expect(await v("good")).toBe(FAMILY);
    expect(await v("good")).toBe(FAMILY);
    expect(calls).toBe(1);
    await expect(v("expired")).rejects.toMatchObject({ status: 401 });
    await expect(v("other")).rejects.toMatchObject({ status: 401 });
  });
});

describe("LIFF API", () => {
  let pool: pg.Pool;
  const url = process.env.TEST_DATABASE_URL;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url ?? "postgresql://unused" });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    if (url) await pool.query("TRUNCATE app.staff, app.law_queries, app.audit RESTART IDENTITY CASCADE");
  });

  const app = (seen: Seen[]) =>
    createApp({ config, pool, verify, verifyLiff, core: new CoreClient("http://core", "t", fakeCore(seen)) });
  const auth = (t: string) => ({ authorization: `Bearer ${t}` });

  it("試算不用登入，直接轉給 core", async () => {
    const seen: Seen[] = [];
    expect((await app(seen).request("/api/calc/options")).status).toBe(200);
    const r = await app(seen).request("/api/calc/estimate", { method: "POST", body: JSON.stringify({ level: 5 }) });
    expect(r.status).toBe(200);
    expect(seen.map((s) => s.path)).toEqual(["/internal/calc/options", "/internal/calc/estimate"]);
    expect((await app([]).request("/api/calc/estimate", { method: "POST", body: "[]" })).status).toBe(400);
  });

  it("沒有或無效的 LIFF token → 401", async () => {
    expect((await app([]).request("/api/liff/me")).status).toBe(401);
    expect((await app([]).request("/api/liff/me", { headers: auth("bad") })).status).toBe(401);
  });

  it("身分：家屬／個管師；問題詢問帶的是驗證後的 userId", async () => {
    expect(await (await app([]).request("/api/liff/me", { headers: auth("tok-family") })).json()).toEqual({ role: "family" });
    expect(await (await app([]).request("/api/liff/me", { headers: auth("tok-staff") })).json()).toEqual({
      role: "staff",
      display_name: "甲",
    });
    const seen: Seen[] = [];
    const r = await app(seen).request("/api/liff/ask", {
      method: "POST",
      headers: auth("tok-family"),
      body: JSON.stringify({ text: "可以改時間嗎", line_user_id: STAFF }),
    });
    expect(r.status).toBe(200);
    expect(seen.at(-1)).toEqual({ path: "/internal/liff/ask", body: { line_user_id: FAMILY, text: "可以改時間嗎" } });
  });

  it("問題詢問附件（multipart）：轉成 base64 給 core；個數、大小、類型不對直接擋下", async () => {
    const send = (seen: Seen[], files: File[], text = "附上診斷書") => {
      const fd = new FormData();
      fd.set("text", text);
      for (const f of files) fd.append("files", f);
      return app(seen).request("/api/liff/ask", { method: "POST", headers: auth("tok-family"), body: fd });
    };
    const jpg = new File([new Uint8Array([0xff, 0xd8, 0xff, 1])], "a.jpg", { type: "image/jpeg" });
    const pdf = new File(["%PDF-1.7"], "診斷書.pdf", { type: "application/pdf" });
    const heic = new File(["x"], "IMG_1.HEIC", { type: "" }); // 有些手機不給類型，看副檔名
    const seen: Seen[] = [];
    const ok = await send(seen, [jpg, pdf, heic]);
    expect(ok.status).toBe(200);
    expect(seen.at(-1)).toEqual({
      path: "/internal/liff/ask",
      body: {
        line_user_id: FAMILY,
        text: "附上診斷書",
        files: [
          { name: "a.jpg", data: Buffer.from([0xff, 0xd8, 0xff, 1]).toString("base64") },
          { name: "診斷書.pdf", data: Buffer.from("%PDF-1.7").toString("base64") },
          { name: "IMG_1.HEIC", data: Buffer.from("x").toString("base64") },
        ],
      },
    });
    const bad: Seen[] = [];
    const err = async (r: Promise<Response>) => {
      const res = await r;
      return [res.status, ((await res.json()) as { error: string }).error];
    };
    expect(await err(send(bad, [jpg, jpg, jpg, jpg]))).toEqual([400, "一次最多附加 3 個檔案"]);
    expect(await err(send(bad, [new File(["hi"], "a.txt", { type: "text/plain" })]))).toEqual([
      400,
      "只能附加照片（JPG、PNG、HEIC）或 PDF",
    ]);
    expect(await err(send(bad, [new File([], "a.jpg", { type: "image/jpeg" })]))).toEqual([400, "附件是空的"]);
    const big = new File([new Uint8Array(10_000_001)], "big.jpg", { type: "image/jpeg" });
    expect(await err(send(bad, [big]))).toEqual([400, "每個附件最多 10 MB"]);
    expect(bad).toEqual([]); // 擋下的都沒有轉給 core
  });

  it.skipIf(!url)("手機法規查詢：家屬 403；個管師可查，紀錄標 via=line、稽核標「手機」", async () => {
    expect((await app([]).request("/api/liff/law", { headers: auth("tok-family") })).status).toBe(403);
    await pool.query("INSERT INTO app.staff (id, username, display_name, role) VALUES (7, 'cm', '甲', 'manager')");
    const seen: Seen[] = [];
    const list = await app(seen).request("/api/liff/law", { headers: auth("tok-staff") });
    expect(list.status).toBe(200);
    expect(seen.at(-1)?.path).toBe("/internal/law/list?staff_id=7");
    const q = await app(seen).request("/api/liff/law", {
      method: "POST",
      headers: auth("tok-staff"),
      body: JSON.stringify({ question: "居家喘息" }),
    });
    expect(q.status).toBe(200);
    expect(seen.at(-1)).toEqual({ path: "/internal/law/query", body: { staff_id: 7, via: "line", question: "居家喘息" } });
    const audit = await pool.query("SELECT detail, ip FROM app.audit");
    expect(audit.rows).toEqual([{ detail: "#1（手機，4 字）", ip: null }]);
  });
});
