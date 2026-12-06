import { describe, expect, it } from "vitest";
import { flowState, homeText, leftText, lvCls, mmdd, overdueCsv, phoneText, reviewText, showReview, WORK_FILTERS, type CaseWork, type Flow } from "./logic";

const w = (o: Partial<CaseWork> = {}): CaseWork => ({
  month: "2026-11",
  phone: { done: false, status: "todo", level: "warn", done_at: null, attempts: 0, calls: [] },
  home: { status: "due", due: "2026-11", basis: "2026-05-10", basis_src: "上次家訪日", done: null, booked: null, level: "warn", note: "" },
  plan: null,
  plan_base: null,
  keyin: [],
  review: null,
  alert: null,
  ...o,
});

describe("工作管理顯示規則（同舊系統 crm.js）", () => {
  it("日期與期限文字", () => {
    expect(mmdd("2026-01-05")).toBe("1/5");
    expect(mmdd(null)).toBe("");
    expect(leftText({ level: "urgent", deadline: "2026-11-27", left: 2 })).toBe("剩 2 個工作日（期限 11/27）");
    expect(leftText({ level: "overdue", deadline: "2026-11-27", left: 0 })).toBe("已逾期（期限 11/27）");
    expect([lvCls("urgent"), lvCls("overdue"), lvCls("warn"), lvCls(null, "ok")]).toEqual(["bad", "bad", "todo", "ok"]);
  });

  it("電訪與家訪文字", () => {
    expect(phoneText(w())).toBe("未電訪");
    expect(phoneText(w({ phone: { ...w().phone, attempts: 2, level: "urgent" } }))).toBe("⚠ 電訪 2 次未完成");
    expect(phoneText(w({ phone: { ...w().phone, level: "overdue" } }))).toBe("未電訪（當月未完成）");
    expect(phoneText(w({ phone: { ...w().phone, status: "exempt", done: true } }))).toBe("本月已家訪，免電訪");
    expect(homeText(w())).toBe("本月應家訪・待安排");
    expect(homeText(w({ home: { ...w().home, status: "overdue", due: "2026-09" } }))).toBe("家訪逾期（2026/09 應訪）・待安排");
    const booked = { id: 1, kind: "home", kind_label: "家訪", starts_at: "2026-11-28 14:00" };
    expect(homeText(w({ home: { ...w().home, status: "booked", booked } }))).toBe("已約訪 11/28 14:00");
    expect(homeText(w({ home: { ...w().home, status: "later", due: "2027-05", booked } }))).toBe("下次家訪 2027/05・已約 11/28");
  });

  it("複評：複評期間的家訪狀態已經寫了就不重複", () => {
    const review = { status: "waiting" as const, due: "2026-12", basis: "2025-12-10" };
    expect(reviewText(review)).toBe("即將複評（2026/12 滿一年），等待照專通知");
    expect(showReview(w({ review }))).toBe(true);
    expect(showReview(w({ review, home: { ...w().home, status: "review_wait" } }))).toBe(false);
  });

  it("篩選", () => {
    expect(WORK_FILTERS.home_todo!(w(), false)).toBe(true);
    expect(WORK_FILTERS.phone_done!(w(), false)).toBe(false);
    expect(WORK_FILTERS.next_home!(w(), true)).toBe(true);
    expect(WORK_FILTERS.keyin!(w({ keyin: [{ call_id: 1, called_at: "", deadline: "", left: 1, level: "warn" }] }), false)).toBe(true);
  });

  it("流程狀態：出院準備用「天」、其他用「個工作日」；自動完成", () => {
    const f = (o: Partial<Flow>): Flow =>
      ({ id: 1, kind: "new_case", kind_label: "新案", case_id: 1, person: "", start_on: null, data: {}, note: "", done_on: null, late_reason: null, logs: [],
        status: { deadline: "2026-11-27", left: 2, level: "urgent", hint: "", auto_done: null, done: null }, ...o }) as Flow;
    expect(flowState(f({}))).toEqual({ cls: "bad", text: "⚠ 剩 2 個工作日（期限 11/27）" });
    expect(flowState(f({ kind: "discharge", status: { deadline: "2026-11-27", left: 3, level: "warn", hint: "", auto_done: null, done: null } })).text).toBe(
      "剩 3 天（期限 11/27）",
    );
    expect(flowState(f({ status: { deadline: null, left: null, level: "warn", hint: "", auto_done: null, done: null } })).text).toBe("進行中");
    expect(flowState(f({ status: { deadline: "2026-11-27", left: null, level: null, hint: "", auto_done: "2026-11-26", done: "2026-11-26" } })).text).toBe(
      "✔ 已完成 11/26（自動）",
    );
  });

  it("逾期紀錄 CSV：BOM、引號跳脫", () => {
    expect(overdueCsv([["a", 'b"c', null]])).toBe('﻿"a","b""c",""');
  });
});
