import { describe, expect, it } from "vitest";
import { caseName, fmtTime, initial, isSeen, messageBody, messageMeta, replyHint, scopesFor, tagColor } from "./logic";

describe("個案頁顯示規則（同舊系統 crm.js）", () => {
  it("範圍按鈕：代理中只在有代理時出現、未指派只給管理員", () => {
    expect(scopesFor({ role: "manager", delegators: [] }).map((x) => x[1])).toEqual(["我負責的", "我的＋代理"]);
    expect(scopesFor({ role: "admin", delegators: [3] }).map((x) => x[0])).toEqual(["mine", "delegated", "all", "unassigned"]);
  });

  it("名稱與大頭貼縮寫", () => {
    expect(caseName({ alias: "王○○（父）", display_name: "小明" })).toBe("王○○（父）（小明）");
    expect(caseName({ alias: "王○○", display_name: "" })).toBe("王○○（未知）");
    expect(caseName({ alias: "", display_name: "" })).toBe("（未取得名稱）");
    expect(initial({ alias: "", display_name: "😀阿明" })).toBe("😀");
    expect(initial({ alias: "", display_name: "" })).toBe("?");
  });

  it("時間：今天只顯示時分，其他日子加月/日（台灣時間）", () => {
    const now = new Date("2026-11-26T12:00:00+08:00");
    expect(fmtTime("2026-11-26T01:05:00Z", now)).toBe("09:05");
    expect(fmtTime("2026-11-25T16:30:00Z", now)).toBe("00:30");
    expect(fmtTime("2026-11-21T03:25:09Z", now)).toBe("11/21 11:25");
    expect(fmtTime("2025-11-26T01:05:00Z", now)).toBe("11/26 09:05");
    expect(fmtTime(null, now)).toBe("");
  });

  it("訊息內容：圖片、檔案、過期、貼圖、位置、行程", () => {
    const m = (kind: string, extra = {}) => ({ kind, text: "", has_file: false, file_expired: false, ...extra });
    expect(messageBody(m("image", { has_file: true }))).toEqual({ type: "image" });
    expect(messageBody(m("image", { file_expired: true }))).toEqual({ type: "note", text: "[圖片（已過保存期限刪除）]" });
    expect(messageBody(m("image"))).toEqual({ type: "note", text: "[圖片（未能下載）]" });
    expect(messageBody(m("file", { has_file: true, text: "診斷書.pdf" }))).toEqual({ type: "file", label: "📎 診斷書.pdf" });
    expect(messageBody(m("audio", { file_expired: true }))).toEqual({ type: "note", text: "[audio（已過保存期限刪除）]" });
    expect(messageBody(m("video"))).toEqual({ type: "note", text: "[video（未能下載）]" });
    expect(messageBody(m("sticker", { text: "52002734" }))).toEqual({
      type: "sticker",
      url: "https://stickershop.line-scdn.net/stickershop/v1/sticker/52002734/android/sticker.png",
    });
    expect(messageBody(m("sticker", { text: "x" }))).toEqual({ type: "note", text: "（貼圖）" });
    expect(messageBody(m("location", { text: "桃園市" }))).toEqual({ type: "text", text: "📍 桃園市" });
    expect(messageBody(m("appt", { text: "11/30 家訪" }))).toEqual({ type: "text", text: "📅 11/30 家訪" });
  });

  it("訊息下方：誰、送達方式、已讀／未讀", () => {
    expect(messageMeta({ direction: "bot", staff_name: null, delivery: "reply", read_at: null })).toEqual({
      who: "🤖 長照小幫手",
      how: "・回覆",
      unread: false,
    });
    expect(messageMeta({ direction: "staff", staff_name: "甲", delivery: "push", read_at: null }).how).toBe("・推送（計入則數）");
    expect(messageMeta({ direction: "in", staff_name: null, delivery: null, read_at: "x" }).how).toBe("・已讀");
    expect(messageMeta({ direction: "in", staff_name: null, delivery: null, read_at: null }).unread).toBe(true);
  });

  it("免費回覆提示、看到的判斷、標籤顏色", () => {
    expect(replyHint(37)).toEqual({ free: true, text: "✓ 37 秒內回覆免費" });
    expect(replyHint(0).free).toBe(false);
    expect(isSeen({ visibilityState: "visible", hasFocus: () => true })).toBe(true);
    expect(isSeen({ visibilityState: "hidden", hasFocus: () => true })).toBe(false);
    expect(isSeen({ visibilityState: "visible", hasFocus: () => false })).toBe(false);
    expect(tagColor("#e708be")).toBe("#e708be");
    expect(tagColor("red; x")).toBe("#24566E");
  });
});
