import { describe, expect, it } from "vitest";
import { continueUrlOf, firebaseAccounts } from "../src/firebase.js";

/** 假的 Identity Toolkit：記下每次送的內容；body 帶 continueUrl 時可以模擬被拒絕。 */
function fake(rejectContinue: string | null) {
  const sent: Record<string, unknown>[] = [];
  const impl = (async (_url: string, init: { body: string }) => {
    const b = JSON.parse(init.body) as Record<string, unknown>;
    sent.push(b);
    if (rejectContinue && b.continueUrl) return new Response(JSON.stringify({ error: { message: rejectContinue } }), { status: 400 });
    return new Response(JSON.stringify({ email: b.email }), { status: 200 });
  }) as unknown as typeof fetch;
  return { sent, impl };
}

describe("設定密碼信：設定完可以點「繼續」回後台", () => {
  it("繼續網址取 WEB_ORIGINS 第一個 https", () => {
    expect(continueUrlOf(["http://localhost:5173", "https://your-firebase-project.web.app"])).toBe("https://your-firebase-project.web.app/");
    expect(continueUrlOf(["http://localhost:5173"])).toBe("http://localhost:5173/");
    expect(continueUrlOf([])).toBe("");
  });

  it("信裡帶繼續網址", async () => {
    const f = fake(null);
    await firebaseAccounts("k", f.impl, "https://your-firebase-project.web.app/").sendPasswordReset("a@example.org");
    expect(f.sent).toEqual([{ requestType: "PASSWORD_RESET", email: "a@example.org", continueUrl: "https://your-firebase-project.web.app/" }]);
  });

  it("網址不被接受時，改寄不帶網址的信（不能讓人收不到信）", async () => {
    const f = fake("UNAUTHORIZED_DOMAIN : Domain not allowlisted by project");
    await firebaseAccounts("k", f.impl, "https://x.example/").sendPasswordReset("a@example.org");
    expect(f.sent.map((b) => b.continueUrl ?? null)).toEqual(["https://x.example/", null]);
  });

  it("其他錯誤照樣丟出；沒設定網址時跟以前一樣", async () => {
    const f = fake("EMAIL_NOT_FOUND");
    await expect(firebaseAccounts("k", f.impl, "https://x.example/").sendPasswordReset("a@example.org")).rejects.toThrow("EMAIL_NOT_FOUND");
    const g = fake(null);
    await firebaseAccounts("k", g.impl).sendPasswordReset("a@example.org");
    expect(g.sent).toEqual([{ requestType: "PASSWORD_RESET", email: "a@example.org" }]);
  });
});
