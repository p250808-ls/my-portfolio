/** 訪談行程 API：後台行事曆（/api/appointments*）與 LINE 裡的手機行事曆（/api/liff/schedule*）。
 *
 * 移植自舊專案 crm_server.py（/api/appointments*）與 line_bot.py（/api/schedule*），規則與錯誤訊息不變：
 *  ・後台：沒有權限寫稽核 denied 並回 404；找不到個案回 404。
 *  ・手機：沒有權限直接回 404（不寫 denied）；找不到個案回 400；稽核內容加「（手機）」。
 * 通知個案（Flex 卡片）與家屬的行程列表會碰 LINE／建立個案，轉給 core。 */
import { onMobileError } from "../errors.js";
import { Hono, type Context } from "hono";
import type pg from "pg";
import type { AuthEnv, Staff } from "../auth.js";
import { CoreError, type CoreClient } from "../core.js";
import {
  APPT_HOURS,
  APPT_KINDS,
  APPT_PLACES,
  APPT_STATUS,
  calendarDays,
  ApptConflict,
  canAccessAppt,
  conflictBriefs,
  createAppt,
  dayDiff,
  deleteAppt,
  getAppt,
  isNoneish,
  listAppts,
  noticeKind,
  parseDay,
  pickKeys,
  pyInt,
  pyTruthy,
  REMIND_OPTIONS,
  REMIND_WINDOW,
  updateAppt,
  USER_DAYS_AHEAD,
  type Appt,
} from "../appts.js";
import { audit, canAccess, cut, DEMO_DENY, visibleOwnerIds } from "./cases.js";
import { liffWorkRoutes } from "./work.js";
import { Bad, intOrBad, listMemos, saveMemo, truthy } from "./admin.js";
import { flowCaseChoices } from "../work/flows.js";

const NO_CASE = "找不到個案或沒有權限";
const NO_APPT = "找不到行程或沒有權限";
const OVERLAP = "這個時段和其他行程重疊";
const FAMILY_READONLY = "訪視時間由個管師安排，如需申請、改期或取消，請直接留言給我們";

type C = Context<AuthEnv>;

/** 後台（同舊 crm_server.body）：JSON 解析失敗回 null；不是物件當成 {}。 */
async function jsonBody(c: Context): Promise<Record<string, unknown> | null> {
  const b = await c.req.json<unknown>().catch(() => undefined);
  if (b === undefined) return null;
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}
/** 手機版（同舊 line_bot）：不是物件一律 null（400「格式錯誤」）。 */
async function liffBody(c: Context): Promise<Record<string, unknown> | null> {
  const b = await c.req.json<unknown>().catch(() => null);
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
}

/** int_or_none：None／""／0／"0" → null；不是整數丟錯。 */
function intOrNone(v: unknown): number | null | undefined {
  if (isNoneish(v)) return null;
  const n = pyInt(v);
  return n === null ? undefined : n;
}

async function meta(core: CoreClient) {
  return { places: APPT_PLACES, hours: APPT_HOURS, remind_options: REMIND_OPTIONS, remind_window: REMIND_WINDOW, ...(await calendarDays(core)) };
}

/** 送通知卡（core）。回傳 delivery；LINE 失敗時丟 CoreError（502，detail.line_status）。 */
async function notify(core: CoreClient, a: Appt, kind: string, staffId: number): Promise<string> {
  if (!kind) return "";
  const r = await core.call<{ delivery: string }>(`/internal/appointments/${a.id}/notice`, {
    body: { kind, staff_id: staffId },
    timeoutMs: 20_000,
  });
  return r.delivery;
}
function lineStatus(e: CoreError): string {
  try {
    return String((JSON.parse(e.body) as { detail?: { line_status?: number } }).detail?.line_status ?? "?");
  } catch {
    return "?";
  }
}

// ======================= 後台 =======================
export function appointmentRoutes(core: CoreClient, pool: pg.Pool): Hono<AuthEnv> {
  const r = new Hono<AuthEnv>();
  r.use("/appointments/*", async (c, next) => {
    if (c.req.method === "POST" && c.get("staff").demo === 1) return c.json({ error: DEMO_DENY }, 403);
    await next();
  });

  async function checkCase(c: C, caseId: number): Promise<Response | null> {
    if (await canAccess(pool, c.get("staff"), caseId)) return null;
    await audit(pool, c, "denied", caseId);
    return c.json({ error: NO_CASE }, 404);
  }
  async function checkAppt(c: C, a: Appt): Promise<Response | null> {
    if (await canAccessAppt(pool, c.get("staff"), a)) return null;
    await audit(pool, c, "denied", a.case_id, `appt #${a.id}`);
    return c.json({ error: NO_APPT }, 404);
  }
  async function fail(c: C, e: unknown): Promise<Response> {
    if (e instanceof ApptConflict)
      return c.json({ error: OVERLAP, conflicts: await conflictBriefs(pool, c.get("staff"), e) }, 409);
    throw e; // ApptError 等業務錯誤交給 errors.ts 的共用處理
  }
  async function notifyCase(c: C, a: Appt, kind: string): Promise<Response | string> {
    try {
      return await notify(core, a, kind, c.get("staff").id);
    } catch (e) {
      if (e instanceof CoreError && e.status === 503)
        return c.json({ error: "行程已儲存，但沒有設定 LINE 金鑰，無法通知個案" }, 503);
      if (e instanceof CoreError && e.status === 502)
        return c.json({ error: `行程已儲存，但 LINE 通知失敗（HTTP ${lineStatus(e)}），個案可能已封鎖官方帳號` }, 502);
      throw e;
    }
  }

  r.get("/appointments", async (c) => {
    const start = parseDay(c.req.query("start") ?? "");
    const end = parseDay(c.req.query("end") ?? "");
    if (!start || !end) return c.json({ error: "日期格式不正確" }, 400);
    const days = dayDiff(start, end);
    if (!(days > 0 && days <= 120)) return c.json({ error: "查詢範圍需在 120 天內" }, 400);
    const q = c.req.query("case") ?? "";
    if (q && !/^-?\d+$/.test(q.trim())) return c.json({ error: "個案不正確" }, 400);
    const caseId = q ? parseInt(q, 10) : 0;
    if (caseId) {
      const denied = await checkCase(c, caseId);
      if (denied) return denied;
    }
    return c.json({
      appointments: await listAppts(pool, c.get("staff"), start, end, caseId || null),
      status: APPT_STATUS,
      kinds: APPT_KINDS,
      ...(await meta(core)),
    });
  });

  r.post("/appointments", async (c) => {
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const s = c.get("staff");
    const caseId = intOrNone(b.case_id);
    if (caseId === undefined) return c.json({ error: "個案不正確" }, 400);
    if (caseId) {
      const denied = await checkCase(c, caseId);
      if (denied) return denied;
    }
    let id: number;
    try {
      id = await createAppt(pool, caseId, s.id, pickKeys(b), b.allow_overlap === true);
    } catch (e) {
      return fail(c, e);
    }
    const nw = (await getAppt(pool, id))!;
    await audit(pool, c, "appt_create", caseId, `#${id} ${nw.kind_label} ${nw.starts_at} ${nw.status}`);
    const kind = pyTruthy(b.notify) ? noticeKind(null, nw) : "";
    const n = await notifyCase(c, nw, kind);
    return typeof n === "string" ? c.json({ id, notified: n }) : n;
  });

  r.post("/appointments/:id", async (c) => {
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const id = pyInt(c.req.param("id"));
    const cur = id === null ? null : await getAppt(pool, id);
    if (!cur) return c.json({ error: "找不到行程" }, 404);
    const denied = await checkAppt(c, cur);
    if (denied) return denied;
    const fields = pickKeys(b);
    const link = intOrNone(b.case_id);
    if (link === undefined) return c.json({ error: "個案不正確" }, 400);
    if (link && !cur.case_id) {
      // 新案補連結 LINE 好友
      const d = await checkCase(c, link);
      if (d) return d;
      fields.case_id = link;
    }
    let res;
    try {
      res = await updateAppt(pool, cur, c.get("staff").id, fields, b.allow_overlap === true);
    } catch (e) {
      return fail(c, e);
    }
    const nw = res.new;
    await audit(pool, c, "appt_update", nw.case_id, `#${cur.id} ${cur.starts_at}→${nw.starts_at} ${cur.status}→${nw.status}`);
    const kind = pyTruthy(b.notify) ? noticeKind(res.old, nw) : "";
    const n = await notifyCase(c, nw, kind);
    return typeof n === "string" ? c.json({ ok: true, notified: n }) : n;
  });

  r.post("/appointments/:id/delete", async (c) => {
    const id = pyInt(c.req.param("id"));
    const cur = id === null ? null : await getAppt(pool, id);
    if (!cur) return c.json({ error: "找不到行程" }, 404);
    const denied = await checkAppt(c, cur);
    if (denied) return denied;
    const old = await deleteAppt(pool, cur.id);
    await audit(pool, c, "appt_delete", old.case_id, `#${cur.id} ${old.kind_label} ${old.starts_at} ${old.status}`);
    return c.json({ ok: true });
  });
  return r;
}

// ======================= LINE 手機行事曆（LIFF） =======================
type LiffC = Context<{ Variables: { lineUserId: string; staff: Staff } }>;

/** 手機版的稽核：ip 記不到（舊系統寫 "LINE"），內容加「（手機）」。 */
export async function liffAudit(pool: pg.Pool, staffId: number, action: string, caseId: number | null, detail: string) {
  await pool.query("INSERT INTO app.audit (staff_id, action, case_id, detail, ip) VALUES ($1, $2, $3, $4, NULL)", [
    staffId,
    action,
    caseId,
    cut(detail, 500),
  ]);
}

export function liffScheduleRoutes(core: CoreClient, pool: pg.Pool) {
  const r = new Hono<{ Variables: { lineUserId: string; staff: Staff } }>();
  r.onError(onMobileError);
  const whoami = (c: LiffC) =>
    core.call<{ staff: (Staff & { id: number }) | null }>("/internal/liff/whoami", { body: { line_user_id: c.get("lineUserId") } });

  /** 綁定 LINE 的個管師 → 個管師版；其他人 → 家屬版（只能看自己的行程）。 */
  r.get("/", async (c) => {
    const META = { ...(await meta(core)), days_ahead: USER_DAYS_AHEAD };
    const w = await whoami(c);
    if (w.staff)
      return c.json({
        mode: "staff",
        me: { display_name: w.staff.display_name, role: w.staff.role },
        status: APPT_STATUS,
        kinds: APPT_KINDS,
        ...META,
      });
    const f = await core.call<{ appointments: Appt[] }>("/internal/liff/schedule", { body: { line_user_id: c.get("lineUserId") } });
    return c.json({ mode: "family", appointments: f.appointments, ...META });
  });
  // 家屬版改成只能看：申請、提醒設定、取消一律請家屬留言給個管師（同舊系統）
  for (const p of ["/", "/:id/remind", "/:id/cancel"]) r.post(p, (c) => c.json({ error: FAMILY_READONLY }, 403));

  // ---- 個管師版：權限與後台相同 ----
  r.use("/staff/*", async (c, next) => {
    const w = await whoami(c);
    if (!w.staff) return c.json({ error: "這個 LINE 帳號沒有綁定個管師" }, 403);
    c.set("staff", { id: w.staff.id, display_name: w.staff.display_name, role: w.staff.role, demo: w.staff.demo ?? 0 });
    await next();
  });
  r.route("/staff", liffWorkRoutes(core, pool)); // 本月工作、期限、流程（⑤）

  async function fail(c: LiffC, e: unknown): Promise<Response> {
    if (e instanceof ApptConflict)
      return c.json({ error: OVERLAP, conflicts: await conflictBriefs(pool, c.get("staff"), e) }, 409);
    throw e; // ApptError：手機版一律 400（同舊系統），由 onMobileError 處理
  }
  async function staffNotify(c: LiffC, a: Appt, kind: string): Promise<Response | string> {
    try {
      return await notify(core, a, kind, c.get("staff").id);
    } catch (e) {
      if (e instanceof CoreError && (e.status === 502 || e.status === 503))
        return c.json({ error: `行程已儲存，但 LINE 通知失敗（HTTP ${e.status === 502 ? lineStatus(e) : "503"}）` }, 502);
      throw e;
    }
  }

  // ---- 備忘錄（手機行事曆的「🗒️ 備忘錄」分頁；同舊系統 /api/schedule/staff/memos）與通訊錄（⑦） ----
  r.get("/staff/memos", async (c) => c.json({ memos: await listMemos(pool, c.get("staff").id) }));
  r.post("/staff/memos", async (c) => {
    const b = await c.req.json<unknown>().catch(() => null);
    if (!b || typeof b !== "object" || Array.isArray(b)) return c.json({ error: "格式錯誤" }, 400);
    const body = b as Record<string, unknown>;
    const s = c.get("staff");
    try {
      if (truthy(body.delete)) {
        const id = intOrBad(body.delete);
        const d = await pool.query("DELETE FROM app.memos WHERE id = $1 AND staff_id = $2", [id, s.id]);
        if (!d.rowCount) throw new Bad("找不到這則備忘錄", 404);
        await liffAudit(pool, s.id, "delete_memo", null, `#${id}（手機）`);
        return c.json({ ok: true });
      }
      const m = await saveMemo(pool, s, body);
      await liffAudit(pool, s.id, truthy(body.id) ? "update_memo" : "create_memo", null, `#${m.id} ${m.memo_date}（手機）`);
      return c.json({ memo: m });
    } catch (e) {
      if (e instanceof Bad) return c.json({ error: e.message }, e.status === 404 ? 404 : 400);
      throw e;
    }
  });
  r.get("/staff/case_choices", async (c) => c.json({ cases: await flowCaseChoices(pool, c.get("staff")) })); // 備忘錄連結個案用
  r.get("/staff/contacts", async (c) => {
    try {
      return c.json(await core.call("/internal/contacts"));
    } catch (e) {
      console.error("通訊錄（手機）：core 失敗", e);
      return c.json({ error: "通訊錄暫時無法使用，請稍後再試" }, 502);
    }
  });

  r.get("/staff/appointments", async (c) => {
    const start = parseDay(c.req.query("start") ?? "", true);
    const end = parseDay(c.req.query("end") ?? "", true);
    if (!start || !end) return c.json({ error: "日期格式不正確" }, 400);
    const days = dayDiff(start, end);
    if (!(days > 0 && days <= 120)) return c.json({ error: "查詢範圍需在 120 天內" }, 400);
    return c.json({ appointments: await listAppts(pool, c.get("staff"), start, end) });
  });

  r.get("/staff/cases", async (c) => {
    // 同舊系統 list_cases(staff, "all")：看得到的個案，最近有訊息的在前，最多 300 筆
    const ids = await visibleOwnerIds(pool, c.get("staff"));
    const rows = await pool.query(
      `SELECT x.id::int AS id, x.display_name, x.alias, s.display_name AS owner_name, x.followed, x.demo, x.line_user_id IS NULL AS no_line
         FROM app.cases x LEFT JOIN app.staff s ON s.id = x.owner_id
        ${ids === null ? "" : `WHERE x.owner_id = ANY($1::bigint[])${c.get("staff").demo === 1 ? " AND x.demo = 1" : ""}`}
        ORDER BY COALESCE(x.last_at, x.created_at) DESC, x.id LIMIT 300`,
      ids === null ? [] : [ids],
    );
    return c.json({ cases: rows.rows });
  });

  r.post("/staff/appointments", async (c) => {
    const b = await liffBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const s = c.get("staff");
    const caseId = intOrNone(b.case_id);
    if (caseId === undefined) return c.json({ error: "個案不正確" }, 400);
    if (caseId && !(await canAccess(pool, s, caseId))) return c.json({ error: NO_CASE }, 404);
    let id: number;
    try {
      id = await createAppt(pool, caseId, s.id, pickKeys(b), b.allow_overlap === true);
    } catch (e) {
      return fail(c, e);
    }
    const nw = (await getAppt(pool, id))!;
    await liffAudit(pool, s.id, "appt_create", caseId, `#${id} ${nw.kind_label} ${nw.starts_at}（手機）`);
    const kind = pyTruthy(b.notify) ? noticeKind(null, nw) : "";
    const n = await staffNotify(c, nw, kind);
    return typeof n === "string" ? c.json({ id, notified: n }) : n;
  });

  r.post("/staff/appointments/:id", async (c) => {
    const b = await liffBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const s = c.get("staff");
    const id = pyInt(c.req.param("id"));
    const cur = id === null ? null : await getAppt(pool, id);
    if (!cur || !(await canAccessAppt(pool, s, cur))) return c.json({ error: NO_APPT }, 404);
    const fields = pickKeys(b);
    const link = intOrNone(b.case_id);
    if (link === undefined) return c.json({ error: "個案不正確" }, 400);
    if (link && !cur.case_id) {
      if (!(await canAccess(pool, s, link))) return c.json({ error: NO_CASE }, 404);
      fields.case_id = link;
    }
    let res;
    try {
      res = await updateAppt(pool, cur, s.id, fields, b.allow_overlap === true);
    } catch (e) {
      return fail(c, e);
    }
    const nw = res.new;
    await liffAudit(pool, s.id, "appt_update", nw.case_id,
      `#${cur.id} ${cur.starts_at}→${nw.starts_at} ${cur.status}→${nw.status}（手機）`);
    const kind = pyTruthy(b.notify) ? noticeKind(res.old, nw) : "";
    const n = await staffNotify(c, nw, kind);
    return typeof n === "string" ? c.json({ ok: true, notified: n }) : n;
  });

  r.post("/staff/appointments/:id/delete", async (c) => {
    const s = c.get("staff");
    const id = pyInt(c.req.param("id"));
    const cur = id === null ? null : await getAppt(pool, id);
    if (!cur || !(await canAccessAppt(pool, s, cur))) return c.json({ error: NO_APPT }, 404);
    const old = await deleteAppt(pool, cur.id);
    await liffAudit(pool, s.id, "appt_delete", old.case_id, `#${cur.id} ${old.kind_label} ${old.starts_at}（手機）`);
    return c.json({ ok: true });
  });
  return r;
}
