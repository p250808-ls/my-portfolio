/** 稽核：登入、登出、登入失敗（2026-11-29 使用者要求補上）。
 *
 * 舊系統由自己的登入 API 在登入當下寫稽核（crm_store._new_session、login、login_google）。新系統的密碼與 Google 驗證在 Firebase，
 * 不經過 gateway，所以改成：
 * - 登入：token 裡的 auth_time 是「這次登入的時間」（換新 token 不會變）。gateway 第一次看到某個 auth_time 就記一筆「登入」，
 *   detail 同舊系統寫登入方式（Google／密碼／展示帳號）。判斷「看過沒」：同一個程式先看記憶體，再看資料庫有沒有這次登入之後的登入紀錄。
 * - 登入失敗（gateway 確認）：Google 或密碼驗證通過、但不在人員名單或已停用（同舊系統 login_google 的失敗紀錄）。
 * - 登入失敗（網頁回報）：密碼錯誤只有 Firebase 知道，由登入頁回報；gateway 無法確認真假，detail 標「網頁回報」，並限制次數。
 * - 登出：網頁按登出或閒置自動登出時先通知 gateway（routes 在 app.ts）。直接關瀏覽器不會有登出紀錄（舊系統也一樣）。 */
import type { Context } from "hono";
import type pg from "pg";
import type { Identity, Staff } from "./auth.js";

/** Railway 會把真實來源 IP 放在 X-Real-IP；格式不對就不記（同 routes/cases.ts）。 */
function clientIp(c: Context): string | null {
  const ip = (c.req.header("x-real-ip") ?? "").trim();
  return /^[0-9a-fA-F:.]{2,45}$/.test(ip) ? ip : null;
}

const cut = (s: string, n: number) => [...s].slice(0, n).join("");

const METHOD: Record<string, string> = { "google.com": "Google", password: "密碼", anonymous: "展示帳號" };
/** 稽核 detail 的登入方式（同舊系統的「Google」「密碼」）。 */
export function loginMethod(id: Identity): string {
  if (id.dev) return "開發登入";
  if (id.anonymous) return "展示帳號";
  return METHOD[id.provider ?? ""] ?? id.provider ?? "";
}

/** 這個程式已經處理過的登入（uid＋auth_time），不必每個請求都查資料庫。 */
const seen = new Set<string>();
function firstTime(key: string): boolean {
  if (seen.has(key)) return false;
  if (seen.size > 5000) seen.clear();
  seen.add(key); // 先記再寫資料庫：同一頁同時發出的多個請求只會有一個去寫
  return true;
}

/** 測試用：清掉記憶體裡的紀錄（模擬重新啟動）。 */
export function resetLoginSeen(): void {
  seen.clear();
}

/** 驗證通過且是名單上的人：這次登入第一次出現時記「登入」。token 沒有 auth_time（測試的假身分）就不記。 */
export async function recordLogin(pool: pg.Pool, c: Context, staff: Staff, id: Identity): Promise<void> {
  if (id.authTime === undefined || !firstTime(`ok:${id.uid}:${id.authTime}`)) return;
  try {
    // 這次登入（auth_time）之後已經有登入紀錄＝別的 gateway 程式或重新啟動前記過了
    await pool.query(
      `INSERT INTO app.audit (staff_id, action, detail, ip)
       SELECT $1, 'login', $2, $3
        WHERE NOT EXISTS (SELECT 1 FROM app.audit WHERE staff_id = $1 AND action = 'login' AND created_at >= to_timestamp($4))`,
      [staff.id, loginMethod(id), clientIp(c), id.authTime],
    );
  } catch (e) {
    seen.delete(`ok:${id.uid}:${id.authTime}`);
    console.warn("稽核（登入）寫入失敗：", e instanceof Error ? e.message : e);
  }
}

/** 登出。開著好幾個分頁時每個分頁都會通知（閒置自動登出各自觸發），30 秒內同一人只記一筆。 */
export async function recordLogout(pool: pg.Pool, c: Context, staff: Staff, idle: boolean): Promise<void> {
  await pool.query(
    `INSERT INTO app.audit (staff_id, action, detail, ip)
     SELECT $1, 'logout', $2, $3
      WHERE NOT EXISTS (SELECT 1 FROM app.audit WHERE staff_id = $1 AND action = 'logout' AND created_at > now() - interval '30 seconds')`,
    [staff.id, idle ? "閒置自動登出" : "", clientIp(c)],
  );
}

/** 找 Email 對應的人員（含已停用；同舊系統失敗紀錄也記 staff_id）。 */
async function staffIdByEmail(pool: pg.Pool, email: string): Promise<number | null> {
  if (!email) return null;
  const r = await pool.query<{ id: number }>("SELECT id::int AS id FROM app.staff WHERE lower(email) = lower($1) ORDER BY id LIMIT 1", [email]);
  return r.rows[0]?.id ?? null;
}

async function insertFailed(pool: pg.Pool, c: Context, staffId: number | null, detail: string): Promise<void> {
  await pool.query("INSERT INTO app.audit (staff_id, action, detail, ip) VALUES ($1, 'login_failed', $2, $3)", [
    staffId,
    cut(detail, 80),
    clientIp(c),
  ]);
}

/** 驗證通過但不在人員名單（或已停用）：記「登入失敗」，同一次登入只記一筆。 */
export async function recordDenied(pool: pg.Pool, c: Context, id: Identity): Promise<void> {
  if (id.anonymous || !firstTime(`ng:${id.uid}:${id.authTime ?? ""}`)) return;
  try {
    const email = id.email ?? "";
    await insertFailed(pool, c, await staffIdByEmail(pool, email), `${loginMethod(id)}：${email || "（沒有 Email）"}`);
  } catch (e) {
    console.warn("稽核（登入失敗）寫入失敗：", e instanceof Error ? e.message : e);
  }
}

// ---------------- 網頁回報的密碼錯誤 ----------------
/** 同舊系統登入的頻率限制（RateLimiter.RULES["login"]：10 分鐘 20 次），超過的不記。 */
export const REPORT_LIMIT = 20;
const REPORT_WINDOW_MS = 600_000;
const reports = new Map<string, { n: number; until: number }>();

export function resetReportLimit(): void {
  reports.clear();
}

const REASON: Record<string, string> = { wrong: "網頁回報", locked: "嘗試次數太多，網頁回報" };

/** POST /api/login_failed（不用登入）：{ email, reason: "wrong" | "locked" }。回 true＝有記下。 */
export async function reportFailed(pool: pg.Pool, c: Context, body: unknown, now = Date.now()): Promise<boolean> {
  const b = (body ?? {}) as { email?: unknown; reason?: unknown };
  const email = typeof b.email === "string" ? b.email.trim() : "";
  const reason = typeof b.reason === "string" && b.reason in REASON ? b.reason : "wrong";
  if (!/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(email)) return false;
  const key = clientIp(c) ?? "";
  const r = reports.get(key);
  if (r && r.until > now) {
    if (r.n >= REPORT_LIMIT) return false;
    r.n += 1;
  } else {
    if (reports.size > 5000) reports.clear();
    reports.set(key, { n: 1, until: now + REPORT_WINDOW_MS });
  }
  await insertFailed(pool, c, await staffIdByEmail(pool, email), `密碼：${email}（${REASON[reason]}）`);
  return true;
}
