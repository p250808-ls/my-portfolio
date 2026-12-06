import { describe, expect, it } from "vitest";
import { CHAT_MIN, clampPanes, PANE_DEFAULT, PANE_MIN } from "./panes";

describe("個案頁三欄寬度", () => {
  it("夠寬時照使用者拉的寬度", () => {
    expect(clampPanes({ list: 400, side: 350 }, 1600)).toEqual({ list: 400, side: 350 });
    expect(clampPanes(PANE_DEFAULT, 1400)).toEqual(PANE_DEFAULT);
  });
  it("每欄不小於最小寬度", () => {
    expect(clampPanes({ list: 50, side: 10 }, 1600)).toEqual({ list: PANE_MIN, side: PANE_MIN });
  });
  it("放不下時縮欄，對話欄至少留最小寬度", () => {
    const w = clampPanes({ list: 700, side: 700 }, 1400);
    expect(w.list + w.side + CHAT_MIN + 32).toBeLessThanOrEqual(1400);
    expect(w.side).toBeGreaterThanOrEqual(PANE_MIN);
    expect(w.list).toBeGreaterThanOrEqual(PANE_MIN);
  });
  it("沒有右欄時只限制左欄", () => {
    expect(clampPanes({ list: 2000, side: 300 }, 1000, false)).toEqual({ list: 1000 - CHAT_MIN - 16, side: 300 });
  });
  it("壞掉的數字用最小寬度", () => {
    expect(clampPanes({ list: Number.NaN, side: 300 }, 1600).list).toBe(PANE_MIN);
  });
});
