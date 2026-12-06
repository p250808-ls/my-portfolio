/** 個案計畫 API（/api/plans*）：移植自舊專案 crm_server.py 的同名端點，權限、錯誤訊息、稽核內容不變。
 *  ・沒有個案權限：寫稽核 denied 並回 404「找不到個案或沒有權限」；計畫不存在（或已刪除）回 404「找不到這份計畫」。
 *  ・查看、編輯的稽核同一人同一份 30 分鐘內只記一次（自動存檔很頻繁）；新增、刪除、還原每次都記。
 *  ・存檔衝突回 409，附上伺服器目前的內容讓前端選「用我的覆蓋／改看對方的」。
 *  ・展示帳號不能寫入（同其他後台 API）。 */
import { Hono, type Context } from "hono";
import type pg from "pg";
import { pyTruthy } from "../appts.js";
import type { AuthEnv } from "../auth.js";
import {
  createPlan,
  deletePlan,
  getPlan,
  getRevision,
  listPlans,
  listRevisions,
  nowSec,
  PLAN_AUDIT_EVERY_MS,
  PlanConflict,
  restoreRevision,
  savePlan,
  type Row,
} from "../plans/plans.js";
import { pyStrip } from "../plans/clean.js";
import { audit, canAccess, cut, DEMO_DENY } from "./cases.js";

type C = Context<AuthEnv>;
const NO_CASE = "找不到個案或沒有權限";
const NO_PLAN = "找不到這份計畫";

/** Python int(v)：成功回數字；失敗回 Python 的錯誤訊息（舊系統直接把訊息回給前端）。 */
export function pyIntStrict(v: unknown): number | string {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : "cannot convert float infinity to integer";
  if (typeof v === "string") {
    const s = pyStrip(v);
    if (/^[+-]?\d+(_\d+)*$/.test(s)) return parseInt(s.replaceAll("_", ""), 10);
    const rep = v.includes("'") && !v.includes('"') ? `"${v}"` : `'${v.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
    return `invalid literal for int() with base 10: ${rep}`;
  }
  const t = v === null || v === undefined ? "NoneType" : Array.isArray(v) ? "list" : "dict";
  return `int() argument must be a string, a bytes-like object or a real number, not '${t}'`;
}
/** Python f"{v}" */
const pyStr = (v: unknown) =>
  v === null || v === undefined ? "None" : typeof v === "boolean" ? (v ? "True" : "False") : typeof v === "object" ? JSON.stringify(v) : String(v);
const pathInt = (v: string | undefined) => (v && /^[+-]?\d+$/.test(v) ? parseInt(v, 10) : null);

export function planRoutes(pool: pg.Pool): Hono<AuthEnv> {
  const r = new Hono<AuthEnv>();
  for (const p of ["/plans", "/plans/*"])
    r.use(p, async (c, next) => {
      if (c.req.method === "POST" && c.get("staff").demo === 1) return c.json({ error: DEMO_DENY }, 403);
      await next();
    });

  async function body(c: C): Promise<Row | null> {
    const b = await c.req.json<unknown>().catch(() => undefined);
    if (b === undefined) return null;
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Row) : {};
  }
  async function checkCase(c: C, caseId: number): Promise<Response | null> {
    if (await canAccess(pool, c.get("staff"), caseId)) return null;
    await audit(pool, c, "denied", caseId, "", nowSec());
    return c.json({ error: NO_CASE }, 404);
  }
  /** 找計畫並檢查個案權限；不行時回 Response。 */
  async function checkPlan(c: C): Promise<Row | Response> {
    const id = pathInt(c.req.param("id"));
    const p = id === null ? null : await getPlan(pool, id);
    if (!p) return c.json({ error: NO_PLAN }, 404);
    return (await checkCase(c, p.case_id as number)) ?? p;
  }
  /** 同一人同一份計畫、同一種動作，30 分鐘內記過就不再記。 */
  async function auditOnce(c: C, action: string, p: Row): Promise<void> {
    const now = nowSec();
    const seen = await pool.query(
      `SELECT 1 FROM app.audit WHERE staff_id = $1 AND action = $2 AND detail = $3
          AND created_at > to_timestamp($4::double precision / 1000)`,
      [c.get("staff").id, action, `#${p.id}`, now - PLAN_AUDIT_EVERY_MS],
    );
    if (!seen.rowCount) await audit(pool, c, action, p.case_id as number, `#${p.id}`, now);
  }

  r.get("/plans", async (c) => {
    const raw = c.req.query("case") ?? "";
    const caseId = raw === "" ? 0 : pathInt(raw.trim());
    if (caseId === null) return c.json({ error: "個案編號不正確" }, 422);
    if (caseId) {
      const denied = await checkCase(c, caseId);
      if (denied) return denied;
    }
    const q = cut(pyStrip(c.req.query("q") ?? ""), 50);
    return c.json({ plans: await listPlans(pool, c.get("staff"), caseId || null, q) });
  });

  r.post("/plans", async (c) => {
    const b = await body(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const caseId = pyIntStrict(pyTruthy(b.case_id) ? b.case_id : 0);
    if (typeof caseId === "string") return c.json({ error: "請選擇個案" }, 400);
    const denied = await checkCase(c, caseId);
    if (denied) return denied;
    const id = await createPlan(pool, caseId, c.get("staff").id, b.title ?? "");
    await audit(pool, c, "plan_create", caseId, `#${id}`, nowSec());
    return c.json(await getPlan(pool, id));
  });

  r.get("/plans/:id", async (c) => {
    const p = await checkPlan(c);
    if (p instanceof Response) return p;
    await auditOnce(c, "plan_view", p);
    return c.json(p);
  });

  r.post("/plans/:id", async (c) => {
    const p = await checkPlan(c);
    if (p instanceof Response) return p;
    const b = await body(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const version = pyIntStrict(Object.hasOwn(b, "version") ? b.version : 0);
    if (typeof version === "string") return c.json({ error: version }, 400);
    const staff = c.get("staff");
    try {
      const res = await savePlan(pool, p.id as number, staff.id, b.title, Object.hasOwn(b, "body") ? b.body : "", version, pyTruthy(b.overwrite));
      await auditOnce(c, "plan_edit", p);
      return c.json(res);
    } catch (e) {
      if (e instanceof PlanConflict) {
        const cur = e.current;
        const who = cur.updated_by
          ? ((await pool.query<{ n: string }>("SELECT display_name AS n FROM app.staff WHERE id = $1", [cur.updated_by])).rows[0]?.n ?? "")
          : "";
        return c.json(
          {
            error: e.message,
            conflict: true,
            current: { version: cur.version, title: cur.title, body: cur.body, updated_at: cur.updated_at, updated_by_name: who },
          },
          409,
        );
      }
      throw e; // PlanError 交給 errors.ts 的共用處理
    }
  });

  r.post("/plans/:id/delete", async (c) => {
    const p = await checkPlan(c);
    if (p instanceof Response) return p;
    await deletePlan(pool, p.id as number, c.get("staff").id);
    await audit(pool, c, "plan_delete", p.case_id as number, `#${p.id} ${p.title}`, nowSec());
    return c.json({ ok: true });
  });

  r.get("/plans/:id/revisions", async (c) => {
    const p = await checkPlan(c);
    if (p instanceof Response) return p;
    return c.json({ revisions: await listRevisions(pool, p.id as number) });
  });

  r.get("/plans/:id/revisions/:rev", async (c) => {
    const p = await checkPlan(c);
    if (p instanceof Response) return p;
    const rev = pathInt(c.req.param("rev"));
    const v = rev === null ? null : await getRevision(pool, p.id as number, rev);
    if (!v) return c.json({ error: "找不到這個版本" }, 404);
    return c.json(v);
  });

  r.post("/plans/:id/restore", async (c) => {
    const p = await checkPlan(c);
    if (p instanceof Response) return p;
    const b = await body(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const rev = pyIntStrict(Object.hasOwn(b, "rev_id") ? b.rev_id : 0);
    if (typeof rev === "string") return c.json({ error: rev }, 400);
    const res = await restoreRevision(pool, p.id as number, rev, c.get("staff").id);
    await audit(pool, c, "plan_restore", p.case_id as number, `#${p.id} 版本 ${Object.hasOwn(b, "rev_id") ? pyStr(b.rev_id) : "None"}`, nowSec());
    return c.json(res);
  });

  return r;
}
