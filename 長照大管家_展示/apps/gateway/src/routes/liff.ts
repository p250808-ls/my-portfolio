/** LINE 裡開的網頁（LIFF）用的 API。
 *   /api/calc/*        費用試算：不需登入（同舊系統），數字全部由 core 計算
 *   /api/liff/me       這個 LINE 帳號是個管師還是家屬
 *   /api/liff/ask      問題詢問：家屬留言給個管師（存進對話紀錄）；可附照片／PDF（multipart，2026-11-28）
 *   /api/liff/schedule 行事曆：個管師版（看、新增、修改、刪除行程）、家屬版（只能看）
 *   /api/liff/law/*    法規查詢（手機版）：只給綁定 LINE 的個管師，紀錄和後台共用（via=line）
 *   /api/liff/calc_share 費用試算「確認」：暫存試算條件，回傳聊天室要傳的短句（機器人收到後回明細字卡）
 */
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type pg from "pg";
import { CoreError, type CoreClient } from "../core.js";
import { requireLiff, requireLiffStaff, type LiffEnv, type LiffVerifier } from "../liff.js";
import { liffScheduleRoutes } from "./appointments.js";
import { lawRoutes } from "./law.js";

/** 問題詢問的附件限制（core 會再依檔頭判斷一次類型；這裡先擋掉明顯不對的，避免大檔轉進內網）。 */
export const ASK_MAX_FILES = 3;
export const ASK_MAX_BYTES = 10_000_000;
const ASK_TYPES = /^(image\/(jpeg|png|heic|heif)|application\/pdf)$/;
const ASK_EXTS = /\.(jpe?g|png|heic|heif|pdf)$/i;

type AskBody = { text: string; files: { name: string; data: string }[] };

/** 讀問題詢問的內容：JSON（只有文字，同舊版）或 multipart（text＋files）。格式不對回錯誤訊息字串。 */
async function readAsk(c: Context): Promise<AskBody | string> {
  if (!(c.req.header("content-type") ?? "").startsWith("multipart/form-data")) {
    const b = await c.req.json<{ text?: unknown }>().catch(() => null);
    if (!b || typeof b !== "object") return "格式錯誤";
    return { text: typeof b.text === "string" ? b.text : "", files: [] };
  }
  const form = await c.req.formData().catch(() => null);
  if (!form) return "格式錯誤";
  const text = form.get("text");
  const files = form.getAll("files").filter((f): f is File => typeof f !== "string");
  if (files.length > ASK_MAX_FILES) return `一次最多附加 ${ASK_MAX_FILES} 個檔案`;
  const out: AskBody["files"] = [];
  for (const f of files) {
    if (f.size === 0) return "附件是空的";
    if (f.size > ASK_MAX_BYTES) return `每個附件最多 ${ASK_MAX_BYTES / 1_000_000} MB`;
    if (!ASK_TYPES.test(f.type) && !ASK_EXTS.test(f.name)) return "只能附加照片（JPG、PNG、HEIC）或 PDF";
    out.push({ name: f.name.slice(0, 200), data: Buffer.from(await f.arrayBuffer()).toString("base64") });
  }
  return { text: typeof text === "string" ? text : "", files: out };
}

function passError(c: Context, e: unknown) {
  if (e instanceof CoreError && [400, 404, 429, 503].includes(e.status)) {
    let msg = "操作失敗";
    try {
      msg = (JSON.parse(e.body) as { detail?: string }).detail ?? msg;
    } catch {
      /* 保留預設訊息 */
    }
    return c.json({ error: msg }, e.status as 400 | 404 | 429 | 503);
  }
  console.error("LIFF API 失敗", e);
  return c.json({ error: "系統暫時忙碌，請稍後再試" }, 502);
}

export function calcRoutes(core: CoreClient): Hono {
  const r = new Hono();
  r.get("/options", async (c) => {
    try {
      return c.json(await core.call("/internal/calc/options"));
    } catch (e) {
      return passError(c, e);
    }
  });
  r.post("/estimate", async (c) => {
    const b = await c.req.json<unknown>().catch(() => null);
    if (!b || typeof b !== "object" || Array.isArray(b)) return c.json({ error: "參數格式錯誤" }, 400);
    try {
      return c.json(await core.call("/internal/calc/estimate", { body: b }));
    } catch (e) {
      if (e instanceof CoreError && e.status === 422) return c.json({ error: "參數格式錯誤" }, 400);
      return passError(c, e);
    }
  });
  return r;
}

export function liffRoutes(core: CoreClient, verify: LiffVerifier, pool: pg.Pool): Hono<LiffEnv> {
  const r = new Hono<LiffEnv>();
  r.use("*", requireLiff(verify));

  r.post("/calc_share", async (c) => {
    const b = await c.req.json<unknown>().catch(() => null);
    const text = b && typeof b === "object" && !Array.isArray(b) ? (b as { text?: unknown }).text : undefined;
    if (typeof text !== "string") return c.json({ error: "參數格式錯誤" }, 400);
    try {
      return c.json(await core.call("/internal/liff/calc_share", { body: { line_user_id: c.get("lineUserId"), text } }));
    } catch (e) {
      return passError(c, e);
    }
  });

  r.get("/me", async (c) => {
    try {
      const w = await core.call<{ staff: { display_name: string } | null }>("/internal/liff/whoami", {
        body: { line_user_id: c.get("lineUserId") },
      });
      return c.json(w.staff ? { role: "staff", display_name: w.staff.display_name } : { role: "family" });
    } catch (e) {
      return passError(c, e);
    }
  });

  r.get("/ask", async (c) => {
    try {
      return c.json(await core.call("/internal/liff/asks", { body: { line_user_id: c.get("lineUserId") } }));
    } catch (e) {
      return passError(c, e);
    }
  });
  r.post(
    "/ask",
    // 整個請求的上限：3 個附件＋文字與 multipart 的額外內容
    bodyLimit({ maxSize: ASK_MAX_FILES * ASK_MAX_BYTES + 1_000_000, onError: (c) => c.json({ error: "附件太大了" }, 413) }),
    async (c) => {
      const b = await readAsk(c);
      if (typeof b === "string") return c.json({ error: b }, 400);
      try {
        const body = b.files.length
          ? { line_user_id: c.get("lineUserId"), text: b.text, files: b.files }
          : { line_user_id: c.get("lineUserId"), text: b.text };
        return c.json(await core.call("/internal/liff/ask", { body, timeoutMs: b.files.length ? 60_000 : 10_000 }));
      } catch (e) {
        return passError(c, e);
      }
    },
  );

  r.route("/schedule", liffScheduleRoutes(core, pool));
  r.use("/law/*", requireLiffStaff(core));
  r.route("/law", lawRoutes(core, pool, "line") as unknown as Hono<LiffEnv>);
  return r;
}
