/** 身分驗證：後台用 Firebase ID token，驗完對應到 app.staff。
 * 用 jose 對 Google 的公開金鑰驗 JWT，不需要 firebase-admin。 */
import type { MiddlewareHandler } from "hono";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type pg from "pg";
import { recordDenied, recordLogin } from "./loginAudit.js";

export interface Staff {
  id: number;
  display_name: string;
  role: "admin" | "manager";
  demo: number;
  /** 展示帳號正在用某位虛擬個管師的身分檢視（id、display_name 換成那位；demo 仍是 1，照樣唯讀） */
  viewing?: boolean;
}

/** 展示帳號選看的虛擬個管師（前端用這個標頭帶 staff id；只對展示帳號有效）。 */
export const DEMO_AS_HEADER = "x-demo-as";

/** 展示帳號（demo=1）帶了 x-demo-as 時，換成那位虛擬個管師（demo=2、在職）的身分檢視；其餘一律原樣。
 *  demo 維持 1：所有「展示帳號不能寫入」「只看虛擬個案」的檢查照舊；role 固定 manager（看到的就是那位個管師的畫面）。 */
export async function demoView(pool: pg.Pool, staff: Staff, raw: string | undefined): Promise<Staff> {
  if (staff.demo !== 1 || !raw || !/^\d+$/.test(raw)) return staff;
  const r = await pool.query<{ id: number; display_name: string }>(
    "SELECT id::int AS id, display_name FROM app.staff WHERE id = $1 AND demo = 2 AND active",
    [Number(raw)],
  );
  const v = r.rows[0];
  return v ? { id: v.id, display_name: v.display_name, role: "manager", demo: 1, viewing: true } : staff;
}

export interface Identity {
  uid: string;
  email?: string;
  emailVerified: boolean;
  /** 本機開發登入：只用 email 對應人員，不寫入 firebase_uid（避免假身分綁到真實人員） */
  dev?: boolean;
  /** Firebase 匿名登入：只能對應到展示帳號（⑦，docs/12 第 6 節第 2 題） */
  anonymous?: boolean;
  /** 這次登入的時間，Unix 秒（token 的 auth_time；換新 token 不會變）。稽核用來判斷是不是新的一次登入（loginAudit.ts） */
  authTime?: number;
  /** 登入方式（token 的 firebase.sign_in_provider：google.com、password、anonymous） */
  provider?: string;
}

export type TokenVerifier = (token: string) => Promise<Identity>;

const FIREBASE_JWKS = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

export function firebaseVerifier(projectId: string): TokenVerifier {
  const jwks = createRemoteJWKSet(new URL(FIREBASE_JWKS));
  return async (token) => {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: `https://securetoken.google.com/${projectId}`,
      audience: projectId,
      algorithms: ["RS256"],
    });
    const p = payload as JWTPayload & { email?: string; email_verified?: boolean; auth_time?: number; firebase?: { sign_in_provider?: string } };
    if (!p.sub) throw new Error("token 沒有 sub");
    return {
      uid: p.sub,
      email: p.email,
      emailVerified: p.email_verified === true,
      anonymous: p.firebase?.sign_in_provider === "anonymous",
      authTime: typeof p.auth_time === "number" ? p.auth_time : undefined,
      provider: p.firebase?.sign_in_provider,
    };
  };
}

/** 本機開發用：不接 Firebase，token 寫成「dev:<email>」就當成已驗證的那個 email。
 * 只在 AUTH_MODE=dev 時使用；在 Railway（有 RAILWAY_ENVIRONMENT）或 NODE_ENV=production 一律拒絕啟動。 */
export function devVerifier(env: NodeJS.ProcessEnv = process.env): TokenVerifier {
  if (env.RAILWAY_ENVIRONMENT || env.RAILWAY_ENVIRONMENT_NAME || env.NODE_ENV === "production") {
    throw new Error("AUTH_MODE=dev 只能在本機使用");
  }
  // 開發登入沒有真正的「登入時間」：當成 gateway 啟動時登入（稽核每次啟動記一次登入）
  const started = Math.floor(Date.now() / 1000);
  return async (token) => {
    const m = /^dev:([^\s@]+@[^\s@]+)$/.exec(token);
    if (!m?.[1]) throw new Error("開發模式的 token 格式是 dev:<email>");
    return { uid: `dev-${m[1].toLowerCase()}`, email: m[1], emailVerified: true, dev: true, authTime: started };
  };
}

/** 以 firebase_uid 找人員；第一次登入時用已驗證的 email 對應並綁定 uid。停用的人員一律拒絕。
 * 已綁定其他 uid 的人員不會被改綁（email 被轉給別人時，不能用來接管帳號）；要換綁由管理員清除 firebase_uid。
 * 開發登入只用 email 查，不綁定。 */
export async function findStaff(pool: pg.Pool, id: Identity): Promise<Staff | null> {
  const cols = "id::int AS id, display_name, role, demo";
  // 匿名登入 → 展示帳號（demo=1）；展示功能有沒有開放由 requireStaff 檢查。匿名身分不綁定、不對應任何真人
  if (id.anonymous) {
    const r = await pool.query<Staff>(`SELECT ${cols} FROM app.staff WHERE demo = 1 AND active ORDER BY id LIMIT 1`);
    return r.rows[0] ?? null;
  }
  if (id.dev) {
    const r = await pool.query<Staff>(`SELECT ${cols} FROM app.staff WHERE lower(email) = lower($1) AND active`, [id.email]);
    return r.rows[0] ?? null;
  }
  const byUid = await pool.query<Staff>(`SELECT ${cols} FROM app.staff WHERE firebase_uid = $1 AND active`, [id.uid]);
  if (byUid.rows[0]) return byUid.rows[0];
  if (!id.email || !id.emailVerified) return null;
  const bound = await pool.query<Staff>(
    `UPDATE app.staff SET firebase_uid = $1
      WHERE lower(email) = lower($2) AND firebase_uid IS NULL AND active
      RETURNING ${cols}`,
    [id.uid, id.email],
  );
  return bound.rows[0] ?? null;
}

export type AuthEnv = { Variables: { staff: Staff; identity: Identity } };

export function requireStaff(verify: TokenVerifier, pool: pg.Pool): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const m = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
    if (!m?.[1]) return c.json({ error: "請先登入" }, 401);
    let identity: Identity;
    try {
      identity = await verify(m[1]);
    } catch {
      return c.json({ error: "登入已失效，請重新登入" }, 401);
    }
    const staff = await findStaff(pool, identity);
    if (!staff) {
      await recordDenied(pool, c, identity); // 稽核「登入失敗」：Google／密碼對了，但不在人員名單或已停用
      return c.json({ error: "這個帳號沒有使用權限，請洽管理員" }, 403);
    }
    // 展示帳號：管理員關掉展示功能（設定 demo_enabled）時立刻不能用（同舊系統 session_staff）
    if (staff.demo === 1) {
      const r = await pool.query<{ on: boolean }>(
        "SELECT value = 'true'::jsonb AS on FROM app.settings WHERE key = 'demo_enabled'",
      );
      if (!r.rows[0]?.on) return c.json({ error: "展示帳號目前沒有開放" }, 403);
    }
    c.set("identity", identity);
    await recordLogin(pool, c, staff, identity); // 稽核「登入」：這次登入第一次出現時記一筆（記展示帳號本身）
    c.set("staff", await demoView(pool, staff, c.req.header(DEMO_AS_HEADER)));
    await next();
  };
}
