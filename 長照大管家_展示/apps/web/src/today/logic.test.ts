import { describe, expect, it } from "vitest";
import { whenText } from "./TodayPage";

describe("📋 今日待辦的期限文字", () => {
  it("逾期／剩幾個工作日／期限", () => {
    expect(whenText({ level: "overdue", left: 0, deadline: "2026-11-20" })).toBe("已逾期・期限 11/20");
    expect(whenText({ level: "urgent", left: 2, deadline: "2026-11-30" })).toBe("剩 2 個工作日・期限 11/30");
    expect(whenText({ level: "warn", left: null, deadline: null })).toBe("");
  });
});
