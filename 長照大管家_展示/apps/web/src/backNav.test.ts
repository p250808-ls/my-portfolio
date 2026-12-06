import { describe, expect, it } from "vitest";
import { nextBack } from "./backNav";

const cases = { tab: "cases", hash: "#cases" };
const sched5 = { tab: "schedule", hash: "#schedule:5" };

describe("返回鍵", () => {
  it("從頁面裡的連結跳到別頁：返回原本那頁", () => {
    expect(nextBack(null, cases, sched5, false)).toEqual(cases);
  });

  it("用頂端導覽列切換：沒有返回", () => {
    expect(nextBack(cases, sched5, { tab: "plans", hash: "#plans" }, true)).toBeNull();
  });

  it("同一頁裡換網址：返回目標不變", () => {
    expect(nextBack(cases, sched5, { tab: "schedule", hash: "#schedule" }, false)).toEqual(cases);
  });

  it("按返回或瀏覽器上一頁回到原本那頁：返回鍵消失", () => {
    expect(nextBack(cases, sched5, cases, false)).toBeNull();
  });

  it("目標頁再連到第三頁：返回改成上一個頁面（只記一層）", () => {
    expect(nextBack(cases, sched5, { tab: "flows", hash: "#flows:5" }, false)).toEqual(sched5);
  });

  it("目標頁連回原本那一頁的另一個網址（例如行事曆裡打開別的個案）：返回改成行事曆", () => {
    expect(nextBack(cases, sched5, { tab: "cases", hash: "#cases:7" }, false)).toEqual(sched5);
  });
});
