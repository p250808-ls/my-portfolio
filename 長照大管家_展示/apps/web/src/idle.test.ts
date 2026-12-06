import { describe, expect, it } from "vitest";
import { IDLE_LIMIT_MS, isIdle } from "./idle";

describe("閒置 1 小時自動登出（2026-11-28）", () => {
  it("滿 1 小時才算閒置；沒有紀錄不算", () => {
    const t = Date.UTC(2026, 10, 28, 9, 0);
    expect(IDLE_LIMIT_MS).toBe(3_600_000);
    expect(isIdle(t, t + 59 * 60_000)).toBe(false);
    expect(isIdle(t, t + 60 * 60_000)).toBe(true);
    expect(isIdle(null, t)).toBe(false);
  });
});
