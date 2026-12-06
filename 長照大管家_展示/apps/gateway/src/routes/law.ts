/** 法規查詢 API（後台）：驗身分 → 轉給 core（改寫、快取、回答、存紀錄都在 core）→ 寫稽核紀錄。 */
import { Hono, type Context } from "hono";
import type pg from "pg";
import type { AuthEnv } from "../auth.js";
import { CoreError, type CoreClient } from "../core.js";

interface LawResult {
  query?: { id: number; question: string; reused_from: number | null };
  match?: unknown;
  left: number;
}

const FIELDS = ["question", "thread_id", "mode", "std", "reuse_id", "flag_id"] as const;
const PASS_THROUGH = [400, 404, 429, 503] as const;
type PassStatus = (typeof PASS_THROUGH)[number];

function coreFailure(c: Context, e: unknown) {
  if (e instanceof CoreError && (PASS_THROUGH as readonly number[]).includes(e.status)) {
    let msg = "查詢失敗";
    try {
      msg = (JSON.parse(e.body) as { detail?: string }).detail ?? msg;
    } catch {
      /* 保留預設訊息 */
    }
    return c.json({ error: msg }, e.status as PassStatus);
  }
  console.error("法規查詢失敗", e);
  return c.json({ error: "查詢暫時失敗，請稍後再試" }, 502);
}

/** Railway 會把真實來源 IP 放在 X-Real-IP（舊系統實測）；格式不對就不記。 */
function clientIp(c: Context): string | null {
  const ip = (c.req.header("x-real-ip") ?? "").trim();
  return /^[0-9a-fA-F:.]{2,45}$/.test(ip) ? ip : null;
}

/** via：crm＝後台、line＝手機 LIFF（同舊系統的紀錄來源）。手機查詢的稽核在說明加「手機」、不記 IP
 * （舊系統在 IP 欄寫「LINE」；新系統的 IP 欄是 inet 型別，只能放 IP）。 */
export function lawRoutes(core: CoreClient, pool: pg.Pool, via: "crm" | "line" = "crm"): Hono<AuthEnv> {
  const r = new Hono<AuthEnv>();

  r.get("/", async (c) => {
    try {
      return c.json(await core.call(`/internal/law/list?staff_id=${c.get("staff").id}`));
    } catch (e) {
      return coreFailure(c, e);
    }
  });

  r.post("/", async (c) => {
    const staff = c.get("staff");
    if (staff.demo === 1) return c.json({ error: "展示帳號不能送出查詢" }, 403);
    const b = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!b || typeof b !== "object" || Array.isArray(b)) return c.json({ error: "格式錯誤" }, 400);
    const payload: Record<string, unknown> = { staff_id: staff.id, via };
    for (const k of FIELDS) if (b[k] !== undefined && b[k] !== null && b[k] !== "") payload[k] = b[k];
    let res: LawResult;
    try {
      // 回答可能要 10～30 秒（多輪工具呼叫）
      res = await core.call<LawResult>("/internal/law/query", { body: payload, timeoutMs: 120_000 });
    } catch (e) {
      return coreFailure(c, e);
    }
    if (res.query) {
      const q = res.query;
      const reused = q.reused_from ? `，沿用 #${q.reused_from}` : "";
      // 稽核只記筆數與字數，不記問題內容（同舊系統）
      await pool.query("INSERT INTO app.audit (staff_id, action, detail, ip) VALUES ($1, 'law_query', $2, $3)", [
        staff.id,
        `#${q.id}（${via === "line" ? "手機，" : ""}${[...q.question].length} 字${reused}）`,
        via === "line" ? null : clientIp(c),
      ]);
    }
    return c.json(res);
  });

  r.post("/:id/delete", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: "格式錯誤" }, 400);
    try {
      return c.json(await core.call("/internal/law/delete", { body: { staff_id: c.get("staff").id, id } }));
    } catch (e) {
      return coreFailure(c, e);
    }
  });
  return r;
}
