import { describe, expect, it } from "vitest";
import { paneOf } from "./schedulePane";

describe("paneOf", () => {
  it("依網址的 pane 決定一開始的分頁", () => {
    expect(paneOf("?pane=work")).toBe("work");
    expect(paneOf("?pane=memo")).toBe("memo");
    expect(paneOf("?pane=sched")).toBe("sched");
    expect(paneOf("?pane=xyz")).toBe("sched");
    expect(paneOf("")).toBe("sched");
    expect(paneOf("?a=1&pane=work")).toBe("work");
  });
});
