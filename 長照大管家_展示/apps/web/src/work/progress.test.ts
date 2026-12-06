import { describe, expect, it } from "vitest";
import { briefText, currentStep, editRequest, progressCount, splitItems, stepActions, stepClass, stepHref, stepLine, type Step, type Track } from "./progress";

const s = (o: Partial<Step>): Step => ({
  key: "x",
  label: "x",
  state: "todo",
  date: null,
  sub: "",
  deadline: null,
  left: null,
  level: null,
  link: null,
  edit: null,
  ...o,
});

describe("進度圖", () => {
  it("格子下面那一行：日期、期限與剩幾天、約定時間、補充", () => {
    expect(stepLine(s({ state: "done", date: "2026-11-20" }))).toBe("11/20");
    expect(stepLine(s({ state: "current", deadline: "2026-11-23", left: 1, level: "urgent" }))).toBe("期限 11/23・今天到期");
    expect(stepLine(s({ state: "current", deadline: "2026-11-27", left: 4, level: "warn" }))).toBe("期限 11/27・剩 4 天");
    expect(stepLine(s({ state: "current", deadline: "2026-11-20", left: 0, level: "overdue" }))).toBe("期限 11/20・已逾期");
    expect(stepLine(s({ state: "booked", date: "2026-11-26", sub: "10:00" }))).toBe("約 11/26 10:00");
    expect(stepLine(s({ state: "wait", sub: "已等 3 天" }))).toBe("已等 3 天");
    expect(stepLine(s({ state: "nodate", sub: "未填生效日" }))).toBe("未填生效日");
    expect(stepLine(s({ state: "todo" }))).toBe("");
  });
  it("樣式、進度、目前這一步、連結", () => {
    expect(stepClass(s({ state: "current", level: "urgent" }))).toBe("pg-current pg-urgent");
    expect(stepClass(s({ state: "nodate" }))).toBe("pg-nodate");
    const t: Track = {
      key: "new_case:1",
      kind: "new_case",
      label: "新案",
      flow_id: 1,
      done: false,
      steps: [s({ key: "a", state: "done" }), s({ key: "b", state: "nodate" }), s({ key: "c", state: "current" }), s({ key: "d" })],
    };
    expect(progressCount(t)).toEqual([2, 4]);
    expect(currentStep(t)?.key).toBe("c");
    expect(stepHref(s({ link: "schedule" }), 7)).toBe("#schedule:7");
    expect(stepHref(s({ link: "plans" }), 7)).toBe("#plans:7");
    expect(stepHref(s({}), 7)).toBeNull();
  });
  it("改日期的請求：手動、送出計畫（保留生效日與逾期說明）、流程", () => {
    expect(editRequest({ via: "manual", track: "new_case:1", step: "write" }, 7, "2026-11-21")).toEqual([
      "/api/cases/7/progress",
      { track: "new_case:1", step: "write", date: "2026-11-21" },
    ]);
    expect(editRequest({ via: "manual", track: "new_case:1", step: "write" }, 7, "")?.[1]).toMatchObject({ date: null });
    const plan = { via: "plan" as const, appt_id: 3, sent_on: "2026-11-21", effective: null, late_reason: "家屬改時間" };
    expect(editRequest({ ...plan, field: "plan_effective" }, 7, "2026-11-30")).toEqual([
      "/api/appointments/3/plan",
      { plan_sent_on: "2026-11-21", plan_effective: "2026-11-30", late_reason: "家屬改時間" },
    ]);
    expect(editRequest({ ...plan, field: "plan_sent_on" }, 7, "")).toBeNull();
    expect(editRequest({ via: "flow", flow_id: 5, action: "item", field: "done_on", index: 1 }, 7, "2026-11-22")).toEqual([
      "/api/flows/5",
      { action: "item", done_on: "2026-11-22", index: 1 },
    ]);
  });
});

describe("進度圖：每一格可以直接做的事", () => {
  const track = (kind: Track["kind"], steps: Step[]): Track => ({ key: "k", kind, label: "", flow_id: 9, done: false, steps });
  it("排家訪、家訪完成（約定日已到才可以）、送出計畫", () => {
    const book = s({ key: "book", state: "current" });
    expect(stepActions(track("new_case", [book]), book, "2026-11-23")).toEqual(["book"]);
    const visit = s({ key: "visit", state: "booked", date: "2026-11-23", appt_id: 3 });
    expect(stepActions(track("new_case", [visit]), visit, "2026-11-23")).toEqual(["visit_done"]);
    expect(stepActions(track("new_case", [visit]), visit, "2026-11-22")).toEqual([]);
    const plan = { via: "plan" as const, appt_id: 3, field: "plan_sent_on" as const, sent_on: null, effective: null, late_reason: null };
    const send = s({ key: "send", state: "current", edit: plan });
    expect(stepActions(track("home", [send]), send, "2026-11-23")).toEqual(["send"]);
  });
  it("核准後還沒有派案流程：建立派案；派案各項：今天已派案；出院準備：記錄電話聯繫", () => {
    const approve = s({ key: "approve", state: "nodate" });
    const refer = s({ key: "refer", state: "todo" });
    expect(stepActions(track("new_case", [approve, refer]), refer, "2026-11-23")).toEqual(["create_refer"]);
    expect(stepActions(track("new_case", [s({ key: "approve", state: "wait" }), refer]), refer, "2026-11-23")).toEqual([]);
    const item = s({ key: "refer-0", state: "current", edit: { via: "flow", flow_id: 2, action: "item", field: "done_on", index: 0 } });
    expect(stepActions(track("refer_b", [item]), item, "2026-11-23")).toEqual(["refer_today"]);
    const call = s({ key: "call", state: "done" });
    expect(stepActions(track("discharge", [call]), call, "2026-11-23")).toEqual(["log_call"]);
  });
  it("派案服務名稱：頓號、逗號、空白分開，去掉重複", () => {
    expect(splitItems("居家服務、交通接送, 日照  居家服務")).toEqual(["居家服務", "交通接送", "日照"]);
    expect(splitItems("  ")).toEqual([]);
  });
});

describe("今日待辦的進度標示", () => {
  it("流程名稱、第幾步、目前這一步", () => {
    expect(briefText({ kind: "new_case", label: "新案", n: 4, total: 7, step: "送出計畫", level: "urgent" })).toBe("新案 4／7・送出計畫");
    expect(briefText({ kind: "review", label: "複評", n: 1, total: 6, step: "", level: null })).toBe("複評 1／6");
    expect(briefText({ kind: "refer_b", label: "派案 B單位", n: 1, total: 2, step: "派案 B單位", level: null })).toBe("派案 B單位 1／2");
  });
});
