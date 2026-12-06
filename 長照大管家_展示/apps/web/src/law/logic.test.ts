import { describe, expect, it } from "vitest";
import { matchThread, normQuestion, plainText, shortTime, splitBasis, stdTag, toThreads, type LawQuery } from "./logic";

const q = (id: number, thread: number | null, question: string, extra: Partial<LawQuery> = {}): LawQuery => ({
  id,
  thread_id: thread,
  question,
  std_question: null,
  answer: `答${id}`,
  sources: [],
  via: "crm",
  reused_from: null,
  flagged: false,
  created_at: "2026-11-25T14:03:00",
  ...extra,
});

describe("toThreads", () => {
  it("同串依 id 排、串之間以最新一題排前面", () => {
    const ts = toThreads([q(5, 1, "追問二"), q(1, 1, "第一題"), q(3, 3, "另一串"), q(2, 1, "追問一")]);
    expect(ts.map((t) => t.id)).toEqual([1, 3]);
    expect(ts[0]!.items.map((x) => x.id)).toEqual([1, 2, 5]);
    expect(ts[0]!.last.id).toBe(5);
  });
});

describe("stdTag", () => {
  it("只差客套話與標點時不顯示", () => {
    expect(stdTag({ question: "請問 居家喘息幾天？", std_question: "居家喘息幾天" })).toBeNull();
    expect(normQuestion("想請問（BA07）？")).toBe("BA07");
  });
  it("有改寫時顯示；沿用與有誤優先", () => {
    expect(stdTag({ question: "那住宿式的呢", std_question: "住宿式喘息一年幾天？" })).toEqual({
      kind: "understood",
      std: "住宿式喘息一年幾天？",
    });
    expect(stdTag({ question: "x", std_question: "y", reused_from: 3 })).toEqual({ kind: "reused", std: "y" });
    expect(stdTag({ question: "x", std_question: "y", reused_from: 3, flagged: true })).toEqual({ kind: "flagged" });
  });
});

describe("文字", () => {
  it("複製內容含參考資料編號", () => {
    expect(plainText({ question: "Q1", answer: "A1", sources: [{ source: "辦法 第 3 頁", score: 0.7 }] })).toBe(
      "Q：Q1\n\nA1\n\n參考資料：\n1. 辦法 第 3 頁",
    );
    expect(plainText({ question: "Q1", answer: "A1", sources: [] })).toBe("Q：Q1\n\nA1");
  });
  it("時間格式", () => {
    expect(shortTime("2026-01-05T08:09:00")).toBe("1/5 08:09");
  });
  it("搜尋紀錄：台臺相同、不分大小寫、比對整串", () => {
    const [t] = toThreads([q(1, 1, "台北市喘息"), q(2, 1, "追問", { answer: "BA07 說明" })]);
    expect(matchThread(t!, "臺北")).toBe(true);
    expect(matchThread(t!, "ba07")).toBe(true);
    expect(matchThread(t!, "沒有")).toBe(false);
    expect(matchThread(t!, "  ")).toBe(true);
  });
});

describe("splitBasis", () => {
  it("白話說明在前、法規依據在下；沒有標記時整段是白話", () => {
    expect(splitBasis("可以。\n・先問醫院\n\n【法規依據】\n・規定（文件 第 1 頁）\n")).toEqual({
      plain: "可以。\n・先問醫院",
      basis: "・規定（文件 第 1 頁）",
    });
    expect(splitBasis("  舊答案（文件 第 3 頁）  ")).toEqual({ plain: "舊答案（文件 第 3 頁）", basis: "" });
  });
});
