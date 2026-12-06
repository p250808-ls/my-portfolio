import { describe, expect, it } from "vitest";
import { byYear, ctMarks, dailyText, ctMatch, ctWords, groupByMonth, holidayImportStatus, holidayWarning, memoDateLabel, mergeDays, parseHolidayLines, statusSummary, telHref, twToday } from "./logic";

describe("⑦ 前端規則（同舊系統 crm.js）", () => {
  it("日期與分組", () => {
    expect(twToday(Date.UTC(2026, 10, 26, 16, 30))).toBe("2026-11-27"); // 台灣 11/27 00:30
    expect(memoDateLabel("2026-11-27")).toBe("2026/11/27（五）");
    const g = groupByMonth([{ memo_date: "2026-11-27" }, { memo_date: "2026-11-01" }, { memo_date: "2026-10-31" }]);
    expect(g.map(([k, v]) => [k, v.length])).toEqual([["2026 年 11 月", 2], ["2026 年 10 月", 1]]);
    expect(byYear(["2027-01-01", "2026-10-10", "2026-01-01"])).toEqual([["2027", ["2027-01-01"]], ["2026", ["2026-01-01", "2026-10-10"]]]);
  });
  it("國定假日整年貼上與合併", () => {
    expect(parseHolidayLines("2027/1/1, 開國紀念日\n\n2027-02-04 春節\n2027.2.5")).toEqual({
      ok: [
        { date: "2027-01-01", name: "開國紀念日" },
        { date: "2027-02-04", name: "春節" },
        { date: "2027-02-05", name: "" },
      ],
    });
    expect(parseHolidayLines("1/1 元旦")).toEqual({ bad: "1/1 元旦" });
    expect(mergeDays([{ date: "2027-02-05", name: "春節" }], [{ date: "2027-02-05", name: "" }, { date: "2027-02-06", name: "x" }])).toEqual([
      { date: "2027-02-05", name: "春節" },
      { date: "2027-02-06", name: "x" },
    ]);
  });
  it("12 月起提醒隔年國定假日；撥號連結", () => {
    expect(holidayWarning("2026-11-30", [])).toBe("");
    expect(holidayWarning("2026-12-01", ["2027-01-01"])).toBe("");
    expect(holidayWarning("2027-12-01", [])).toContain("還沒有匯入 2028 年的國定假日");
    expect(holidayWarning("2027-12-01", [])).toContain("117 年辦公日曆表");
    expect(telHref("03-400-0100 #12")).toBe("tel:03400010012");
  });
});

describe("國定假日自動匯入的狀態（2026-11-27）", () => {
  it("連續 3 次失敗才紅色警示；成功顯示筆數；預設年份", () => {
    expect(holidayImportStatus(undefined, "2027-12-12")).toEqual({ alert: "", note: "", year: 2028 });
    const f2 = holidayImportStatus({ year: 2028, status: "failed", fails: 2, last_error: "連不上" }, "2027-12-11");
    expect([f2.alert, f2.note, f2.year]).toEqual(["", "自動匯入 2028 年失敗 2 次（連不上），明天會再試。", 2028]);
    const f3 = holidayImportStatus({ year: 2028, status: "failed", fails: 3, last_error: "連不上" }, "2028-01-05");
    expect(f3.alert).toContain("2028 年的國定行事曆尚未匯入：自動匯入已連續 3 天失敗（連不上）");
    expect(f3.year).toBe(2028);
    const ok = holidayImportStatus({ year: 2028, status: "ok", fails: 0, via: "auto", ok_at: "2027-12-10 02:00", holidays: 15, makeup_days: 1 }, "2027-12-20");
    expect(ok).toEqual({ alert: "", note: "✔ 2027-12-10 02:00 自動匯入 2028 年：國定假日 15 天、補班日 1 天。", year: 2028 });
    expect(holidayImportStatus({ year: 2027, status: "ok", fails: 0, via: "manual" }, "2027-03-01").year).toBe(2028);
  });

  it("通訊錄多條件搜尋：姓名、職稱、負責業務、單位，空白分開都要符合", () => {
    const c = { id: 1, name: "趙怡君", unit: "醫院", title: "出院準備護理師", phone: "", ext: "", mobile: "", note: "出院準備銜接長照", updated_at: "" };
    const d = { ...c, id: 2, name: "周建宏", title: "社工師", note: "經濟弱勢、福利諮詢" };
    expect(ctWords("  醫院   社工 ")).toEqual(["醫院", "社工"]);
    expect([c, d].filter((x) => ctMatch(x, "", "")).length).toBe(2);
    expect([c, d].filter((x) => ctMatch(x, "趙", "")).map((x) => x.id)).toEqual([1]);
    expect([c, d].filter((x) => ctMatch(x, "護理", "")).map((x) => x.id)).toEqual([1]);
    expect([c, d].filter((x) => ctMatch(x, "福利", "")).map((x) => x.id)).toEqual([2]);
    expect([c, d].filter((x) => ctMatch(x, "醫院 社工", "")).map((x) => x.id)).toEqual([2]);
    expect([c, d].filter((x) => ctMatch(x, "醫院 社工", "照管中心")).length).toBe(0);
    expect([c, d].filter((x) => ctMatch(x, "", "", "社工師")).map((x) => x.id)).toEqual([2]);
    expect(ctMatch({ ...c, name: "Amy" }, "amy", "")).toBe(true);
  });
  it("搜尋結果標亮", () => {
    expect(ctMarks("出院準備護理師", ["護理"])).toEqual([
      { t: "出院準備", hit: false },
      { t: "護理", hit: true },
      { t: "師", hit: false },
    ]);
    expect(ctMarks("abc", [])).toEqual([{ t: "abc", hit: false }]);
    expect(ctMarks("", ["a"])).toEqual([]);
  });
});

describe("系統服務狀態（2026-11-29）", () => {
  it("全部正常、未設定不算異常、列出異常的項目", () => {
    const it_ = (name: string, ok: boolean | null) => ({ key: name, name, ok });
    expect(statusSummary([it_("後台服務", true), it_("LINE 機器人", null)])).toEqual({ bad: false, text: "所有服務正常" });
    expect(statusSummary([it_("後台服務", true), it_("知識庫", false), it_("LINE 機器人", false)])).toEqual({
      bad: true,
      text: "有 2 項異常：知識庫、LINE 機器人",
    });
  });
});

describe("虛擬資料每日模擬的說明文字（2026-11-29）", () => {
  it("還沒跑、失敗、沒有資料、正常", () => {
    expect(dailyText(null)).toBe("每天自動模擬：還沒跑過（每天 10:00 以後第一次排程時跑）");
    expect(dailyText({ day: "2026-11-29", at: "2026-11-29 10:05", error: "TypeError" })).toBe("每天自動模擬：11/29 10:05 失敗（TypeError），明天會再試");
    expect(dailyText({ day: "2026-11-29", at: "2026-11-29 10:05", skipped: "沒有虛擬資料" })).toBe("每天自動模擬：11/29 10:05 沒有虛擬資料");
    expect(
      dailyText({ day: "2026-12-01", at: "2026-12-01 10:00", new_cases: 2, closed: 1, discharge_new: 1, discharge_done: 0, done_appts: 4, calls: 9, visits: 1, open_cases: 101 }),
    ).toBe("每天自動模擬：上次 12/1 10:00，新個案 2、結案 1、出院準備新增 1／完成 0、完成行程 4、電訪 9、家訪 1（目前 101 位）");
  });
});
