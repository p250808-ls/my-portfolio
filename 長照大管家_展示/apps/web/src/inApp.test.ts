import { describe, expect, it } from "vitest";
import { externalUrl, inAppBrowser } from "./inApp";

describe("App 內建瀏覽器偵測", () => {
  it("LINE、Facebook、Android WebView 要提示；一般瀏覽器不提示", () => {
    expect(inAppBrowser("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.19.1")).toBe("line");
    expect(inAppBrowser("Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP1A; wv) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36 Line/14.19.0/IAB")).toBe("line");
    expect(inAppBrowser("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 [FBAN/FBIOS;FBAV/480.0]")).toBe("other");
    expect(inAppBrowser("Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36")).toBe("other");
    expect(inAppBrowser("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1")).toBeNull();
    expect(inAppBrowser("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36")).toBeNull();
    expect(inAppBrowser("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36")).toBeNull();
  });

  it("加上 openExternalBrowser=1，保留原本的參數與頁面位置", () => {
    expect(externalUrl("https://your-firebase-project.web.app/#cases")).toBe("https://your-firebase-project.web.app/?openExternalBrowser=1#cases");
    expect(externalUrl("https://your-firebase-project.web.app/?a=1#today")).toBe("https://your-firebase-project.web.app/?a=1&openExternalBrowser=1#today");
    expect(externalUrl("https://your-firebase-project.web.app/?openExternalBrowser=1")).toBe("https://your-firebase-project.web.app/?openExternalBrowser=1");
  });
});
