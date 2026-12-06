import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { CoreClient } from "../src/core.js";

const config = loadConfig({ WEB_ORIGINS: "http://localhost:5173", INTERNAL_TOKEN: "t" });
const verify = async () => {
  throw new Error("不應呼叫");
};

describe("/healthz", () => {
  it("相依服務掛掉時仍回 200，並列出狀態", async () => {
    const failing = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const app = createApp({ config, pool: null, verify, core: new CoreClient("http://core", "t", failing) });
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      service: "gateway",
      db: { ok: false, error: "未設定" },
      core: { ok: false, error: "TypeError" },
    });
  });

  it("呼叫 core 時帶內部通行碼", async () => {
    let seen = "";
    const fake = (async (_url: string, init?: RequestInit) => {
      seen = new Headers(init?.headers).get("x-internal-token") ?? "";
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    const app = createApp({ config, pool: null, verify, core: new CoreClient("http://core", "t", fake) });
    const body = (await (await app.request("/healthz")).json()) as { core: { ok: boolean } };
    expect(body.core.ok).toBe(true);
    expect(seen).toBe("t");
  });

  it("未知路徑回 404 JSON", async () => {
    const app = createApp({ config, pool: null, verify, core: new CoreClient("http://core", "t") });
    const res = await app.request("/nope");
    expect(res.status).toBe(404);
  });
});
