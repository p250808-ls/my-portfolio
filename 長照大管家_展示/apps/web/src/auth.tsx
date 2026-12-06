/** 登入：正式用 Firebase Auth（Google、Email 密碼）；本機開發沒有 Firebase 設定時，改用開發登入（只填 email）。
 * 身分一律由 gateway 驗證 ID token 後對應到人員名單，網頁自己不判斷權限。 */
import { initializeApp, type FirebaseApp } from "firebase/app";
import {
  GoogleAuthProvider,
  getAuth,
  onIdTokenChanged,
  sendPasswordResetEmail,
  signInAnonymously,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  type Auth,
} from "firebase/auth";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { BASE, setDemoAs } from "./api";
import { markActive } from "./idle";

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY as string | undefined,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN as string | undefined,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID as string | undefined,
};

/** firebase：正式登入；dev：本機開發登入（gateway 要設 AUTH_MODE=dev）；none：沒設定也不是開發環境 */
export type AuthMode = "firebase" | "dev" | "none";
export const AUTH_MODE: AuthMode = firebaseConfig.apiKey ? "firebase" : import.meta.env.DEV ? "dev" : "none";

let fbAuth: Auth | null = null;
function auth(): Auth {
  if (!fbAuth) {
    const app: FirebaseApp = initializeApp(firebaseConfig);
    fbAuth = getAuth(app);
    fbAuth.languageCode = "zh-TW";
  }
  return fbAuth;
}

const DEV_KEY = "daguanjia.devEmail";

interface AuthState {
  ready: boolean;
  signedIn: boolean;
  label: string;
  getToken: () => Promise<string | null>;
  loginGoogle: () => Promise<void>;
  loginPassword: (email: string, password: string) => Promise<void>;
  loginDev: (email: string) => void;
  /** 展示帳號：Firebase 匿名登入（gateway 對應到展示帳號） */
  loginDemo: () => Promise<void>;
  /** 寄「重設密碼」信（忘記密碼、或登入後自己改密碼） */
  resetPassword: (email: string) => Promise<void>;
  /** 用 Email 密碼登入的人（可以改密碼） */
  passwordUser: boolean;
  /** 登出（why=idle：閒置自動登出）。先通知 gateway 記稽核「登出」，再登出 */
  logout: (why?: "idle") => Promise<void>;
}

/** 通知 gateway（稽核用）：失敗或 3 秒沒回應都不影響登入登出。 */
function notify(path: string, token: string | null, body: unknown): Promise<void> {
  return Promise.race([
    fetch(BASE + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }).then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((ok) => setTimeout(ok, 3000)),
  ]);
}

/** 密碼錯誤：Firebase 自己判斷，gateway 看不到，由登入頁回報給稽核（gateway 標「網頁回報」）。 */
const WRONG = ["auth/invalid-credential", "auth/wrong-password", "auth/user-not-found"];

const Ctx = createContext<AuthState | null>(null);

function sessionGet(): string {
  try {
    return sessionStorage.getItem(DEV_KEY) ?? "";
  } catch {
    return "";
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(AUTH_MODE !== "firebase");
  const [label, setLabel] = useState(AUTH_MODE === "dev" ? sessionGet() : "");
  const [passwordUser, setPasswordUser] = useState(false);

  useEffect(() => {
    if (AUTH_MODE !== "firebase") return;
    return onIdTokenChanged(auth(), (u) => {
      setLabel(u ? (u.isAnonymous ? "展示帳號" : (u.email ?? u.uid)) : "");
      setPasswordUser(!!u?.providerData.some((p) => p.providerId === "password"));
      setReady(true);
    });
  }, []);

  const value = useMemo<AuthState>(
    () => ({
      ready,
      signedIn: !!label,
      label,
      getToken: async () => {
        if (AUTH_MODE === "dev") return label ? `dev:${label}` : null;
        if (AUTH_MODE === "firebase") return (await auth().currentUser?.getIdToken()) ?? null;
        return null;
      },
      loginGoogle: async () => {
        markActive(); // 登入當下重設閒置計時（上次的閒置時間不算）
        await signInWithPopup(auth(), new GoogleAuthProvider());
      },
      loginPassword: async (email, password) => {
        markActive();
        try {
          await signInWithEmailAndPassword(auth(), email, password);
        } catch (e) {
          const code = (e as { code?: string })?.code ?? "";
          if (WRONG.includes(code) || code === "auth/too-many-requests")
            void notify("/api/login_failed", null, { email, reason: code === "auth/too-many-requests" ? "locked" : "wrong" });
          throw e;
        }
      },
      loginDemo: async () => {
        markActive();
        await signInAnonymously(auth());
      },
      resetPassword: async (email) => {
        // 設定完密碼後，Firebase 的頁面會出現「繼續」回到後台（2026-12-01 使用者要求）；網域不被接受時照舊寄不帶網址的信
        try {
          await sendPasswordResetEmail(auth(), email, { url: `${window.location.origin}/` });
        } catch (e) {
          const code = (e as { code?: string })?.code ?? "";
          if (code !== "auth/unauthorized-continue-uri" && code !== "auth/invalid-continue-uri") throw e;
          await sendPasswordResetEmail(auth(), email);
        }
      },
      passwordUser,
      loginDev: (email) => {
        markActive();
        try {
          sessionStorage.setItem(DEV_KEY, email);
        } catch {
          /* 無痕模式等存不進去時，只在這個分頁有效 */
        }
        setLabel(email);
      },
      logout: async (why) => {
        // 稽核「登出」要用還沒登出的身分送
        const token = AUTH_MODE === "dev" ? (label ? `dev:${label}` : null) : AUTH_MODE === "firebase" ? ((await auth().currentUser?.getIdToken().catch(() => null)) ?? null) : null;
        if (token) await notify("/api/logout", token, why ? { why } : {});
        if (AUTH_MODE === "firebase") {
          const u = auth().currentUser;
          // 展示帳號的匿名身分用完就刪，不在 Firebase 累積
          if (u?.isAnonymous) await u.delete().catch(() => signOut(auth()));
          else await signOut(auth());
        }
        setDemoAs(""); // 展示帳號選看的個管師不留到下一位登入的人
        try {
          sessionStorage.removeItem(DEV_KEY);
        } catch {
          /* 略過 */
        }
        setLabel("");
      },
    }),
    [ready, label, passwordUser],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAuth 要放在 AuthProvider 裡");
  return v;
}

/** 2026-12-01 使用者要求：提醒要先請管理員登記 Google 帳號（登入頁與「沒有使用權限」畫面共用）。 */
export const GOOGLE_NOTE = "用 Google 登入前，請先請管理員把您的 Google 帳號（Gmail）登記到人員名單，登記後才能使用。這是為了保護個案的個人資料。";

/** Firebase 的錯誤代碼轉成看得懂的話。 */
export function loginError(e: unknown): string {
  const code = (e as { code?: string })?.code ?? "";
  if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") return "";
  if (code === "auth/popup-blocked") return "瀏覽器擋下了登入視窗，請允許這個網站開啟彈出視窗後再試一次";
  if (["auth/invalid-credential", "auth/wrong-password", "auth/user-not-found", "auth/invalid-email"].includes(code))
    // 只用 Google 登入的帳號沒有密碼，Firebase 也回同一個錯誤（不透露帳號是否存在），所以一併提示（2026-11-29 使用者實測）
    return "帳號或密碼不正確。平常用 Google 登入的人，請按上方「用 Google 帳號登入」；想改用密碼可按「設定或重設本系統的密碼」";
  if (code === "auth/too-many-requests") return "嘗試次數太多，請稍後再試";
  if (code === "auth/network-request-failed") return "網路連線失敗，請確認網路後再試";
  if (code === "auth/operation-not-allowed" || code === "auth/admin-restricted-operation") return "這種登入方式尚未開放，請聯絡系統管理員";
  return "登入失敗，請稍後再試";
}
