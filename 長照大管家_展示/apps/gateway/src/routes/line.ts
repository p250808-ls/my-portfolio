/** LINE webhook：驗 X-Line-Signature（HMAC-SHA256，金鑰＝channel secret）後，經內網轉給 core 處理。
 * 立刻回 200 給 LINE（core 收到就排進背景處理）；簽章不對回 400、不轉送。 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { CoreError, type CoreClient } from "../core.js";

export function verifyLineSignature(secret: string, body: string, signature: string): boolean {
  if (!secret || !signature) return false;
  const expected = createHmac("sha256", secret).update(body, "utf8").digest();
  let given: Buffer;
  try {
    given = Buffer.from(signature, "base64");
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function lineRoutes(core: CoreClient, secret: string): Hono {
  const r = new Hono();
  r.post("/callback", async (c) => {
    const body = await c.req.text();
    if (!verifyLineSignature(secret, body, c.req.header("x-line-signature") ?? "")) {
      return c.json({ error: "invalid signature" }, 400);
    }
    let events: unknown[];
    try {
      const parsed = JSON.parse(body) as { events?: unknown[] };
      events = Array.isArray(parsed.events) ? parsed.events : [];
    } catch {
      return c.json({ error: "invalid body" }, 400);
    }
    if (events.length === 0) return c.json({ ok: true }); // LINE 後台按 Verify 時送的是空事件
    try {
      await core.call("/internal/line/events", { body: { events }, timeoutMs: 8000 });
    } catch (e) {
      // 回 500 讓 LINE 稍後重送（LINE Developers 要開 Webhook redelivery）；core 會用 webhookEventId 去重
      console.error("轉送 LINE 事件失敗", e instanceof CoreError ? e.status : e);
      return c.json({ error: "temporarily unavailable" }, 500);
    }
    return c.json({ ok: true });
  });
  return r;
}
