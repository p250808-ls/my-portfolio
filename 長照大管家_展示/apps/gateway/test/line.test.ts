import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { CoreClient } from "../src/core.js";
import { verifyLineSignature } from "../src/routes/line.js";

const SECRET = "line-test-secret";
const config = loadConfig({ INTERNAL_TOKEN: "t", LINE_CHANNEL_SECRET: SECRET });
const verify = async () => {
  throw new Error("不應呼叫");
};
const sign = (body: string) => createHmac("sha256", SECRET).update(body, "utf8").digest("base64");

function app(reply: () => Response, seen: unknown[] = []) {
  const fake = (async (_u: string, init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body)));
    return reply();
  }) as unknown as typeof fetch;
  return createApp({ config, pool: null, verify, core: new CoreClient("http://core", "t", fake) });
}

const body = JSON.stringify({ destination: "x", events: [{ type: "message", webhookEventId: "e1" }] });

describe("LINE webhook", () => {
  it("簽章驗證：正確才通過、長度不同或亂碼都拒絕", () => {
    expect(verifyLineSignature(SECRET, body, sign(body))).toBe(true);
    expect(verifyLineSignature(SECRET, body + " ", sign(body))).toBe(false);
    expect(verifyLineSignature(SECRET, body, "abc")).toBe(false);
    expect(verifyLineSignature("", body, sign(body))).toBe(false);
  });

  it("簽章正確 → 轉給 core，回 200", async () => {
    const seen: unknown[] = [];
    const res = await app(() => new Response(JSON.stringify({ ok: true, queued: 1 })), seen).request("/line/callback", {
      method: "POST",
      body,
      headers: { "x-line-signature": sign(body), "content-type": "application/json" },
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ events: [{ type: "message", webhookEventId: "e1" }] }]);
  });

  it("簽章錯誤 → 400，不轉送", async () => {
    const seen: unknown[] = [];
    const res = await app(() => new Response("{}"), seen).request("/line/callback", {
      method: "POST",
      body,
      headers: { "x-line-signature": sign("other") },
    });
    expect(res.status).toBe(400);
    expect(seen).toHaveLength(0);
  });

  it("LINE 後台 Verify（空事件）直接回 200；core 掛掉回 500 讓 LINE 重送", async () => {
    const empty = JSON.stringify({ destination: "x", events: [] });
    const seen: unknown[] = [];
    const ok = await app(() => new Response("{}"), seen).request("/line/callback", {
      method: "POST",
      body: empty,
      headers: { "x-line-signature": sign(empty) },
    });
    expect(ok.status).toBe(200);
    expect(seen).toHaveLength(0);
    const down = await app(() => new Response("{}", { status: 503 })).request("/line/callback", {
      method: "POST",
      body,
      headers: { "x-line-signature": sign(body) },
    });
    expect(down.status).toBe(500);
  });
});
