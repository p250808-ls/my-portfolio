import { describe, expect, it } from "vitest";
import { devVerifier } from "../src/auth.js";

describe("devVerifier", () => {
  it("在 Railway 或 production 拒絕啟動", () => {
    expect(() => devVerifier({ RAILWAY_ENVIRONMENT: "production" })).toThrow();
    expect(() => devVerifier({ NODE_ENV: "production" })).toThrow();
  });
  it("只接受 dev:<email>", async () => {
    const v = devVerifier({});
    expect(await v("dev:A@example.org")).toEqual({
      uid: "dev-a@example.org",
      email: "A@example.org",
      emailVerified: true,
      dev: true,
      authTime: expect.any(Number), // 本機開發登入：當成 gateway 啟動時登入
    });
    await expect(v("eyJhbGciOi...")).rejects.toThrow();
    await expect(v("dev:not-an-email")).rejects.toThrow();
  });
});
