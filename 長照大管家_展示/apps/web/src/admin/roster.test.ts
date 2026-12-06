import { describe, expect, it } from "vitest";
import { buildDecisions, initialChoices, type Item } from "./roster";

const item = (row: number, o: Partial<Item>): Item => ({
  row,
  name: "",
  owner_text: "",
  birth: "",
  id_mask: "",
  errors: [],
  warnings: [],
  status: "same",
  how: null,
  note: "",
  case: null,
  diffs: [],
  suggestions: [],
  default_action: null,
  default_case: null,
  ...o,
});

describe("照管名冊：畫面上的選擇 → 送出的決定", () => {
  const items = [
    item(2, { status: "diff", default_action: "update" }),
    item(3, { status: "new", default_action: "link", default_case: 7 }),
    item(4, { status: "new", default_action: "create" }),
    item(5, { status: "same" }),
    item(6, { status: "problem" }),
  ];
  it("預設：有不同的勾起來；平台沒有的照建議（對應或建立）", () => {
    expect(initialChoices(items)).toEqual({ 2: true, 3: "case:7", 4: "create" });
    expect(buildDecisions(items, initialChoices(items), {})).toEqual([
      { row: 2, action: "update" },
      { row: 3, action: "link", case_id: 7 },
      { row: 4, action: "create" },
    ]);
  });
  it("取消勾選、這次不處理、自己輸入個案編號", () => {
    const ch = { 2: false, 3: "skip", 4: "other" };
    expect(buildDecisions(items, ch, { 4: "abc" })).toBe("第 4 列：請輸入要對應的個案編號（例：#12）");
    expect(buildDecisions(items, ch, { 4: " #12 " })).toEqual([{ row: 4, action: "link", case_id: 12 }]);
  });
});
