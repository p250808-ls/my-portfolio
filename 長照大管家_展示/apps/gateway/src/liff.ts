/** LIFF 身分驗證：網頁送來 LIFF ID token → 交給 LINE 驗證（簽章、期限、是不是發給我們的 LIFF）→ 取得 userId。
 * 網頁自己報的 userId 不可信。同舊系統 Line.liff_user（結果快取 10 分鐘）。 */
import { createHash } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { Staff } from "./auth.js";
import type { CoreClient } from "./core.js";

export type LiffVerifier = (idToken: string) => Promise<string>;

export class LiffAuthError extends Error {
  constructor(
    message: string,
    readonly status: 401 | 503,
  ) {
    super(message);
  }
}

export function lineLiffVerifier(liffId: string, fetchImpl: typeof fetch = fetch): LiffVerifier {
  const channel = liffId.split("-")[0] ?? "";
  const cache = new Map<string, { uid: string; until: number }>();
  return async (idToken) => {
    if (!channel) throw new LiffAuthError("尚未設定 LIFF", 503);
    const key = createHash("sha256").update(idToken).digest("hex");
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return hit.uid;
    let res: Response;
    try {
      res = await fetchImpl("https://api.line.me/oauth2/v2.1/verify", {
        method: "POST",
        body: new URLSearchParams({ id_token: idToken, client_id: channel }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new LiffAuthError("暫時無法連線 LINE，請稍後再試", 503);
    }
    if (res.status === 400) throw new LiffAuthError("登入已過期，請從選單重新開啟", 401);
    if (!res.ok) throw new LiffAuthError("暫時無法連線 LINE，請稍後再試", 503);
    const v = (await res.json()) as { sub?: string; aud?: string; exp?: number };
    const uid = String(v.sub ?? "");
    if (String(v.aud) !== channel || !/^U[0-9a-f]{32}$/.test(uid)) throw new LiffAuthError("不是本服務的登入憑證", 401);
    if (cache.size > 500) cache.clear();
    cache.set(key, { uid, until: Math.min(Date.now() + 600_000, Number(v.exp ?? 0) * 1000) });
    return uid;
  };
}

export type LiffEnv = { Variables: { lineUserId: string; staff: Staff } };

/** 驗 LIFF token，把 lineUserId 放進 context。 */
export function requireLiff(verify: LiffVerifier): MiddlewareHandler<LiffEnv> {
  return async (c, next) => {
    const m = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
    const token = m?.[1] ?? "";
    if (!token || token.length > 2000) return c.json({ error: "請從 LINE 開啟" }, 401);
    try {
      c.set("lineUserId", await verify(token));
    } catch (e) {
      if (e instanceof LiffAuthError) return c.json({ error: e.message }, e.status);
      throw e;
    }
    await next();
  };
}

/** 只給綁定 LINE 的個管師（法規查詢）：查 core 的綁定，放進 staff。 */
export function requireLiffStaff(core: CoreClient): MiddlewareHandler<LiffEnv> {
  return async (c, next) => {
    const r = await core.call<{ staff: (Staff & { id: number }) | null }>("/internal/liff/whoami", {
      body: { line_user_id: c.get("lineUserId") },
    });
    if (!r.staff) return c.json({ error: "法規查詢只開放給個管師；請先請管理員在後台綁定您的 LINE 帳號" }, 403);
    c.set("staff", { id: r.staff.id, display_name: r.staff.display_name, role: r.staff.role, demo: r.staff.demo ?? 0 });
    await next();
  };
}
