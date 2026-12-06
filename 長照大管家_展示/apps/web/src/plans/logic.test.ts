import { describe, expect, it } from "vitest";
import { draftAction, plainText, twTime, zoomStep, type PNode } from "./logic";

const t = (s: string): PNode => ({ nodeType: 3, nodeName: "#text", nodeValue: s, childNodes: [] });
const h = (tag: string, ...c: (PNode | string)[]): PNode => ({
  nodeType: 1,
  nodeName: tag.toUpperCase(),
  nodeValue: null,
  childNodes: c.map((x) => (typeof x === "string" ? t(x) : x)),
});

describe("個案計畫前端規則（同舊系統 crm.js）", () => {
  it("複製內文：標題、段落、編號、條列、巢狀、換行", () => {
    const root = h(
      "div",
      h("h2", "評估"),
      h("p", "第一段  有  空白", h("br"), "換行"),
      h("p"),
      h("ol", h("li", "甲", h("ol", h("li", "甲一"), h("li", "甲二"))), h("li", h("b", "乙"))),
      h("ul", h("li", "丙")),
      h("blockquote", "引言"),
    );
    expect(plainText(root)).toBe("評估\n第一段 有 空白\n換行\n\n1. 甲\n  1. 甲一\n  2. 甲二\n2. 乙\n・丙\n引言");
    expect(plainText(h("div"))).toBe("");
  });

  it("草稿：沒人改過就接回、改過就問、一樣就丟掉", () => {
    const p = { title: "計畫", body: "<p>a</p>", version: 3 };
    expect(draftAction(null, p)).toBe("none");
    expect(draftAction({ title: "計畫", body: "<p>a</p>", base: 2, at: 0 }, p)).toBe("clear");
    expect(draftAction({ title: "計畫", body: "<p>b</p>", base: 3, at: 0 }, p)).toBe("restore");
    expect(draftAction({ title: "計畫", body: "<p>b</p>", base: 2, at: 0 }, p)).toBe("ask");
  });

  it("縮放與時間", () => {
    expect([zoomStep(100, 1), zoomStep(200, 1), zoomStep(70, -1), zoomStep(55, -1)]).toEqual([110, 200, 70, 90]);
    expect(twTime("2026-11-27T09:00:00")).toBe("2026-11-27T09:00:00+08:00");
    expect(twTime("2026-11-27T01:00:00Z")).toBe("2026-11-27T01:00:00Z");
  });
});
