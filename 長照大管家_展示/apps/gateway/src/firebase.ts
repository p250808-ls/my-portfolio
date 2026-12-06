/** Firebase Auth 的 Email 密碼帳號（⑦ 新增人員用）：只用 Identity Toolkit REST API＋Web API 金鑰，不用 firebase-admin。
 *
 * - 建立帳號：accounts:signUp（隨機密碼，不給任何人看）→ 回傳 uid，gateway 直接寫進 staff.firebase_uid。
 * - 寄「設定密碼」信：accounts:sendOobCode（PASSWORD_RESET），由本人自己設定密碼；忘記密碼、管理員重寄都用這個。
 * 需要在 Firebase 主控台打開「電子郵件／密碼」登入方式。 */
import { randomBytes } from "node:crypto";

export interface FirebaseAccounts {
  /** 建立 Email 密碼帳號；Email 已經有 Firebase 帳號（例如用過 Google 登入）時回 null。 */
  create(email: string): Promise<{ uid: string } | null>;
  sendPasswordReset(email: string): Promise<void>;
}

export class FirebaseError extends Error {}

const API = "https://identitytoolkit.googleapis.com/v1";

/** 設定密碼後「繼續」回到的後台網址（2026-12-01 使用者要求：設定完密碼要能直接點回後台）。
 * 用 WEB_ORIGINS 第一個 https 網址；網域沒有在 Firebase「已授權網域」時 Firebase 會拒絕，改成不帶網址再寄一次。 */
export function continueUrlOf(webOrigins: string[]): string {
  const o = webOrigins.find((x) => x.startsWith("https://")) ?? webOrigins[0] ?? "";
  return o ? `${o.replace(/\/+$/, "")}/` : "";
}

export function firebaseAccounts(apiKey: string, fetchImpl: typeof fetch = fetch, continueUrl = ""): FirebaseAccounts {
  async function call(path: string, body: unknown): Promise<Record<string, unknown>> {
    const res = await fetchImpl(`${API}/${path}?key=${encodeURIComponent(apiKey)}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-firebase-locale": "zh-TW" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const msg = String((j.error as { message?: string } | undefined)?.message ?? res.status);
      throw new FirebaseError(msg);
    }
    return j;
  }
  return {
    async create(email) {
      try {
        const j = await call("accounts:signUp", { email, password: randomBytes(24).toString("base64url"), returnSecureToken: false });
        return { uid: String(j.localId) };
      } catch (e) {
        if (e instanceof FirebaseError && e.message.startsWith("EMAIL_EXISTS")) return null;
        throw e;
      }
    },
    async sendPasswordReset(email) {
      if (continueUrl) {
        try {
          await call("accounts:sendOobCode", { requestType: "PASSWORD_RESET", email, continueUrl });
          return;
        } catch (e) {
          // 網址不被接受（UNAUTHORIZED_DOMAIN、INVALID_CONTINUE_URI 等）：照舊寄不帶網址的信，不能讓人收不到信
          if (!(e instanceof FirebaseError && /CONTINUE_URI|UNAUTHORIZED_DOMAIN/.test(e.message))) throw e;
        }
      }
      await call("accounts:sendOobCode", { requestType: "PASSWORD_RESET", email });
    },
  };
}
