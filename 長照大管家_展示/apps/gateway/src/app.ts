/** gateway：唯一對外的 API。驗身分後讀寫 Railway Postgres，或經內網轉給 core。 */
import { onAppError } from "./errors.js";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import type pg from "pg";
import { DEMO_AS_HEADER, requireStaff, type AuthEnv, type TokenVerifier } from "./auth.js";
import type { Config } from "./config.js";
import type { CoreClient } from "./core.js";
import type { FirebaseAccounts } from "./firebase.js";
import { adminRoutes } from "./routes/admin.js";
import { appointmentRoutes } from "./routes/appointments.js";
import { caseRoutes, delegators } from "./routes/cases.js";
import { rosterRoutes } from "./routes/roster.js";
import { lawRoutes } from "./routes/law.js";
import { lineRoutes } from "./routes/line.js";
import { planRoutes } from "./routes/plans.js";
import { staffRoutes } from "./routes/staff.js";
import { internalWorkRoutes, workRoutes } from "./routes/work.js";
import { calcRoutes, liffRoutes } from "./routes/liff.js";
import type { LiffVerifier } from "./liff.js";
import { recordLogout, reportFailed } from "./loginAudit.js";

export interface Deps {
  config: Config;
  pool: pg.Pool | null;
  core: CoreClient;
  verify: TokenVerifier;
  verifyLiff?: LiffVerifier;
  /** Email 密碼帳號（Firebase）；沒設定 FIREBASE_API_KEY 時是 null */
  accounts?: FirebaseAccounts | null;
}

async function check(fn: () => Promise<unknown>): Promise<{ ok: boolean; error?: string }> {
  try {
    await fn();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.name : "Error" };
  }
}

export function createApp({ config, pool, core, verify, verifyLiff, accounts }: Deps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  app.use("*", secureHeaders());
  // 同舊系統：所有 API 回應（含個案資料與檔案）都不讓瀏覽器或代理快取
  app.use("/api/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });
  app.use("/api/*", cors({ origin: config.webOrigins, allowHeaders: ["authorization", "content-type", DEMO_AS_HEADER], maxAge: 600 }));

  /** 存活檢查（Railway healthcheck）：服務活著就回 200，相依服務的狀態只列出來。 */
  app.get("/healthz", async (c) => {
    const [db, coreStatus] = await Promise.all([
      pool ? check(() => pool.query("SELECT 1 FROM app.settings LIMIT 1")) : Promise.resolve({ ok: false, error: "未設定" }),
      check(() => core.call("/internal/ping", { timeoutMs: 3000 })),
    ]);
    return c.json({ ok: true, service: "gateway", db, core: coreStatus });
  });

  if (config.lineChannelSecret) app.route("/line", lineRoutes(core, config.lineChannelSecret));
  app.route("/api/calc", calcRoutes(core));

  if (pool) {
    /** 登入頁：展示帳號有沒有開放（同舊系統登入頁的 demo 旗標；不需登入、不含任何個資）。 */
    app.get("/api/login_info", async (c) => {
      const r = await pool.query<{ on: boolean }>("SELECT value = 'true'::jsonb AS on FROM app.settings WHERE key = 'demo_enabled'");
      return c.json({ demo: !!r.rows[0]?.on });
    });
    /** 登入頁回報「密碼錯誤」（不需登入；密碼由 Firebase 驗證，gateway 只能照網頁說的記，見 loginAudit.ts）。 */
    app.post("/api/login_failed", async (c) => {
      await reportFailed(pool, c, await c.req.json().catch(() => ({})));
      return c.json({ ok: true }); // 記不記（格式不對、次數太多）都回一樣，不透露任何事
    });
    const auth = requireStaff(verify, pool);
    app.use("/api/me", auth);
    app.use("/api/logout", auth);
    /** 登出前網頁先通知（稽核「登出」；閒置自動登出 why=idle）。同舊系統 /api/logout 的稽核，detail 多記閒置。 */
    app.post("/api/logout", async (c) => {
      const b = (await c.req.json().catch(() => ({}))) as { why?: unknown };
      await recordLogout(pool, c, c.get("staff"), b.why === "idle");
      return c.json({ ok: true });
    });
    app.use("/api/law/*", auth);      // Hono 的 /api/law/* 也涵蓋 /api/law 本身
    for (const p of ["/api/cases/*", "/api/notes/*", "/api/files/*", "/api/tags/*", "/api/quota", "/api/staff/*", "/api/appointments/*",
      "/api/work/*", "/api/calls/*", "/api/flows/*", "/api/case_choices", "/api/deadlines", "/api/dashboard", "/api/push/*", "/api/plans", "/api/plans/*",
      "/api/memos", "/api/delegations", "/api/audit", "/api/settings", "/api/settings/*", "/api/contacts", "/api/demo_data", "/api/today", "/api/today/*",
      "/api/roster/*"]) app.use(p, auth);
    /** 目前登入的人員（前端用來顯示名稱、判斷展示帳號）。 */
    app.get("/api/me", async (c) => {
      const s = c.get("staff");
      return c.json({
        id: s.id,
        display_name: s.display_name,
        role: s.role,
        demo: s.demo === 1,
        delegators: await delegators(pool, s.id), // 今天由我代理的人（列表的「代理中」）
        viewing: !!s.viewing,
        // 展示帳號可以選看的虛擬個管師（只給展示帳號；只有姓名，沒有其他欄位）
        demo_staff:
          s.demo === 1
            ? (await pool.query<{ id: number; display_name: string }>(
                "SELECT id::int AS id, display_name FROM app.staff WHERE demo = 2 AND active ORDER BY id",
              )).rows
            : [],
      });
    });
    app.route("/api/law", lawRoutes(core, pool));
    app.route("/api", caseRoutes(core, pool));
    app.route("/api", rosterRoutes(core, pool));
    app.route("/api", appointmentRoutes(core, pool));
    app.route("/api", workRoutes(core, pool));
    app.route("/api", planRoutes(pool));
    app.route("/api", adminRoutes(core, pool));
    app.route("/api", staffRoutes(core, pool, accounts ?? null));
    app.route("/internal", internalWorkRoutes(core, pool, config.internalToken));
    if (verifyLiff) app.route("/api/liff", liffRoutes(core, verifyLiff, pool) as unknown as Hono<AuthEnv>);
  }

  app.notFound((c) => c.json({ error: "Not Found" }, 404));
  app.onError(onAppError); // AppError → { error } 與狀態碼；其他 → 500（errors.ts）
  return app;
}
