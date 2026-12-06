import { describe, expect, it } from "vitest";
import { barPos, capLevel, freeSlot, hours, lanes, quietestDay, shownDays, type WeekDay } from "./planner";
import { dueBadge } from "./TodayPage";

const day = (date: string, o: Partial<WeekDay> = {}): WeekDay => ({ date, workday: true, holiday: false, appointments: [], calls: 0, minutes: 0, pct: 0, ...o });

describe("時間軸與週行事曆的計算（docs/14）", () => {
  it("清單左邊：逾 N 天／今天到期／剩 N 天（日曆天）", () => {
    expect(dueBadge({ level: "overdue", deadline: "2026-11-25" }, "2026-11-27")).toBe("逾 2 天");
    expect(dueBadge({ level: "urgent", deadline: "2026-11-27" }, "2026-11-27")).toBe("今天到期");
    expect(dueBadge({ level: "warn", deadline: "2026-11-30" }, "2026-11-27")).toBe("剩 3 天");
    expect(dueBadge({ level: "overdue", deadline: null }, "2026-11-27")).toBe("已逾期");
  });

  it("色塊位置：兩端都算一整天，超出範圍會被切掉", () => {
    expect(barPos({ start: "2026-11-23", end: "2026-11-29" }, "2026-11-23", 56)).toEqual({ left: 0, width: 12.5 });
    expect(barPos({ start: "2026-11-01", end: "2026-11-23" }, "2026-11-23", 56).left).toBe(0);
  });

  it("重疊的色塊分到不同列", () => {
    const r = lanes([
      { start: "2026-11-23", end: "2026-11-30" },
      { start: "2026-11-25", end: "2026-11-26" },
      { start: "2026-12-01", end: "2026-12-31" },
    ]);
    expect(r).toEqual({ lane: [0, 1, 0], count: 2 });
    expect(lanes([]).count).toBe(1);
  });

  it("容量顏色、小時、第一個空檔、最空的日子、週末只在有事時顯示", () => {
    expect([capLevel(null), capLevel(60), capLevel(61), capLevel(91)]).toEqual(["off", "ok", "mid", "full"]);
    expect([hours(480), hours(90), hours(20)]).toEqual(["8", "1.5", "0.3"]);
    expect(freeSlot([])).toBe("09:00");
    expect(freeSlot([{ starts_at: "2026-11-24 09:00", duration: 90 }])).toBe("10:30");
    expect(freeSlot([{ starts_at: "2026-11-24 11:00", duration: 60 }])).toBe("09:00");
    expect(freeSlot([{ starts_at: "2026-11-24 09:00", duration: 480 }])).toBe("10:00"); // 排不下
    const days = [day("2026-11-23", { pct: 10 }), day("2026-11-24", { pct: 40 }), day("2026-11-25", { workday: false, pct: null }), day("2026-11-26", { pct: 5 })];
    expect(quietestDay(days, "2026-11-24")).toBe("2026-11-26");
    expect(quietestDay(days, "2026-11-30")).toBe("2026-11-30");
    expect(shownDays([day("2026-11-27"), day("2026-11-28", { workday: false }), day("2026-11-29", { workday: false, calls: 1 })]).map((d) => d.date)).toEqual([
      "2026-11-27",
      "2026-11-29",
    ]);
  });
});
