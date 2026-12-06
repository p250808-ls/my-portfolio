/** 工作管理 API：後台（/api/work、/api/calls*、/api/flows*、/api/deadlines、/api/dashboard、/api/push/preview …）、
 * LINE 手機行事曆的「本月工作」（/api/liff/schedule/staff/*）、每日推播（/internal/daily-push/run，只給 cron）。
 *
 * 移植自舊專案 crm_server.py 與 line_bot.py 的同名端點，權限、錯誤訊息、稽核內容不變：
 *  ・後台：沒有個案權限寫稽核 denied 並回 404；ValueError 400、PermissionError 403、LookupError 404（業務錯誤由 errors.ts 共用處理）。
 *  ・手機：沒有權限直接回 404（不寫 denied）；其他錯誤一律 400；稽核內容加「（手機）」、ip 記不到。
 * 送 LINE（推播）轉給 core。 */
import { timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import type pg from "pg";
import type { AuthEnv, Staff } from "../auth.js";
import { CoreError, type CoreClient } from "../core.js";
import { onMobileError } from "../errors.js";
import { canAccessAppt, getAppt, pyInt } from "../appts.js";
import { caseNotices } from "./admin.js";
import { buildPushMessages, claimPush, dashboard, deadlineItems, pushDue } from "../work/alerts.js";
import { canAccessFlow, createFlow, flowCaseChoices, flowsPayload, getFlow, updateFlow } from "../work/flows.js";
import { timelinePayload, weekPayload } from "../work/planner.js";
import { BRIEF_MAX, caseProgress, progressBriefs, setProgressDate } from "../work/progress.js";
import { claimDemoDaily, DAILY_KEY, demoDaily, RUN_AFTER } from "../work/demo_daily.js";
import { createTodo, deleteTodo, doneTodo, snooze, todayPayload, unsnooze, updateTodo } from "../work/today.js";
import {
  addCall,
  CALL_RESULTS,
  caseWork,
  deleteCall,
  getCall,
  HOME_LABEL,
  setCallKeyin,
  setPlanBase,
  setPlanSent,
  workCtx,
  workOverview,
  type Row,
  type WorkCtx,
} from "../work/work.js";
import { liffAudit } from "./appointments.js";
import { audit, canAccess, DEMO_DENY } from "./cases.js";

type C = Context<AuthEnv>;
const NO_CASE = "找不到個案或沒有權限";

/** 同舊 crm_server.body：JSON 解析失敗回 null（400「格式錯誤」）；不是物件當成 {}。 */
async function jsonBody(c: Context): Promise<Row | null> {
  const b = await c.req.json<unknown>().catch(() => undefined);
  if (b === undefined) return null;
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Row) : {};
}
/** 查詢參數的整數（FastAPI int）：空白＝0；不是整數回 null。 */
function qInt(v: string | undefined): number | null {
  if (v === undefined || v === "") return 0;
  return /^\s*[+-]?\d+\s*$/.test(v) ? parseInt(v, 10) : null;
}
const q7 = (v: string | undefined) => (v ?? "").slice(0, 7);
const q10 = (v: string | undefined) => (v ?? "").slice(0, 10);
const qWeeks = (v: string | undefined) => (v && /^\d{1,2}$/.test(v) ? Number(v) : undefined);
const late = (x: Row, k: string) => (x[k] ? "（逾期，已填說明）" : "");
/** Python f"{v}"：None → "None"。 */
const pyStr = (v: unknown) => (v === null ? "None" : v === undefined ? "" : typeof v === "boolean" ? (v ? "True" : "False") : String(v));

/** 今日待辦（docs/13、14）的後台／手機兩種接法：只差讀 body、稽核、看的範圍（docs/15 C1）。 */
interface TodayChannel {
  body(c: Context): Promise<Row | null>;
  audit(c: Context, action: string, caseId: number | null, detail: string): Promise<void>;
  /** 後台可以看全機構與指定人員；手機只看自己 */
  scope(c: Context): "mine" | "all";
  owner(c: Context): string;
}
function todayRoutes(r: Hono<any>, core: CoreClient, pool: pg.Pool, ch: TodayChannel): void {
  const ctxOf = () => workCtx(pool, core);
  r.get("/today", async (c) => c.json(await todayPayload(await ctxOf(), c.get("staff"), ch.scope(c))));
  r.get("/today/timeline", async (c) =>
    c.json(await timelinePayload(await ctxOf(), c.get("staff"), { from: q10(c.req.query("from")), owner: ch.owner(c), weeks: qWeeks(c.req.query("weeks")) })),
  );
  r.get("/today/week", async (c) => c.json(await weekPayload(await ctxOf(), c.get("staff"), { start: q10(c.req.query("start")), owner: ch.owner(c) })));
  /** 今日待辦的進度標示（docs/18 第二階段，後台與手機共用）：?cases=1,2,3（最多 100 位；看不到的個案略過）。 */
  r.get("/today/progress", async (c) => {
    const raw = (c.req.query("cases") ?? "").split(",").filter(Boolean);
    if (raw.length > BRIEF_MAX || raw.some((x) => !/^\d+$/.test(x))) return c.json({ error: "參數不正確" }, 400);
    return c.json({ progress: await progressBriefs(await ctxOf(), c.get("staff"), raw.map(Number)) });
  });
  /** POST：讀 body → 執行 → 寫稽核 → 回傳；業務錯誤（TodayError）交給共用的錯誤處理。 */
  const post = (path: string, action: string, fn: (ctx: WorkCtx, s: Staff, id: string | undefined, b: Row) => Promise<[number | null, string, Row?]>) =>
    r.post(path, async (c) => {
      const b = await ch.body(c);
      if (!b) return c.json({ error: "格式錯誤" }, 400);
      const [caseId, detail, out] = await fn(await ctxOf(), c.get("staff"), c.req.param("id"), b);
      await ch.audit(c, action, caseId, detail);
      return c.json(out ?? { ok: true });
    });
  post("/today/snooze", "snooze", async (ctx, s, _id, b) => {
    const [id, caseId, detail] = await snooze(ctx, s, b);
    return [caseId, detail, { id }];
  });
  post("/today/unsnooze", "unsnooze", async (ctx, s, _id, b) => {
    const [caseId, detail] = await unsnooze(ctx, s, b.id);
    return [caseId, detail];
  });
  post("/today/todos", "todo_create", async (ctx, s, _id, b) => {
    const [id, caseId, detail] = await createTodo(ctx, s, b);
    return [caseId, detail, { id }];
  });
  post("/today/todos/:id", "todo_update", (ctx, s, id, b) => updateTodo(ctx, s, id, b));
  post("/today/todos/:id/done", "todo_done", (ctx, s, id, b) => doneTodo(ctx, s, id, b.done !== false));
  post("/today/todos/:id/delete", "todo_delete", (ctx, s, id) => deleteTodo(ctx, s, id));
}

// ======================= 後台 =======================
export function workRoutes(core: CoreClient, pool: pg.Pool): Hono<AuthEnv> {
  const r = new Hono<AuthEnv>();
  for (const p of ["/cases/:id/calls", "/cases/:id/plan_base", "/cases/:id/progress", "/calls/*", "/appointments/:id/plan", "/flows", "/flows/*", "/push/*", "/today/*"])
    r.use(p, async (c, next) => {
      if (c.req.method === "POST" && c.get("staff").demo === 1) return c.json({ error: DEMO_DENY }, 403);
      await next();
    });
  const isAdmin = (s: Staff) => s.role === "admin" && s.demo !== 1;

  async function checkCase(c: C, caseId: number): Promise<Response | null> {
    if (await canAccess(pool, c.get("staff"), caseId)) return null;
    await audit(pool, c, "denied", caseId);
    return c.json({ error: NO_CASE }, 404);
  }
  const pathId = (c: C) => pyInt(c.req.param("id") ?? "");

  r.get("/work", async (c) => {
    const s = c.get("staff");
    const owner = qInt(c.req.query("owner"));
    if (owner === null) return c.json({ error: "人員不正確" }, 400);
    if (owner && s.role !== "admin" && owner !== s.id) return c.json({ error: "只能看自己的統計" }, 403);
    return c.json(await workOverview(await workCtx(pool, core), s, q7(c.req.query("month")), owner || null));
  });

  /** 個案流程進度圖（docs/18）。 */
  r.get("/cases/:id/progress", async (c) => {
    const id = pathId(c);
    if (id === null) return c.json({ error: NO_CASE }, 404);
    const denied = await checkCase(c, id);
    if (denied) return denied;
    return c.json(await caseProgress(await workCtx(pool, core), c.get("staff"), id));
  });
  /** 手動填（或清除）沒有原始欄位的步驟日期（約家訪、撰寫計畫、等待照專、電話聯繫）。 */
  r.post("/cases/:id/progress", async (c) => {
    const id = pathId(c);
    if (id === null) return c.json({ error: NO_CASE }, 404);
    const denied = await checkCase(c, id);
    if (denied) return denied;
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const ctx = await workCtx(pool, core);
    await setProgressDate(ctx, c.get("staff"), id, b);
    await audit(pool, c, "progress_date", id, `${pyStr(b.track)} ${pyStr(b.step)} ${pyStr(b.date || "（清除）")}`);
    return c.json(await caseProgress(ctx, c.get("staff"), id));
  });

  r.get("/cases/:id/work", async (c) => {
    const id = pathId(c);
    if (id === null) return c.json({ error: NO_CASE }, 404);
    const denied = await checkCase(c, id);
    if (denied) return denied;
    const ctx = await workCtx(pool, core);
    const w = (await caseWork(ctx, [id], q7(c.req.query("month"))))[id];
    const notices = await caseNotices(pool, c.get("staff").id, id); // 備忘錄裡的醫院／照專電話通知（⑦）
    return c.json({ work: w, call_results: CALL_RESULTS, home_labels: HOME_LABEL, params: ctx.p, notices });
  });

  r.get("/case_choices", async (c) => c.json({ cases: await flowCaseChoices(pool, c.get("staff")) }));

  r.get("/deadlines", async (c) =>
    c.json({ items: await deadlineItems(await workCtx(pool, core), c.get("staff"), q10(c.req.query("start")), q10(c.req.query("end"))) }),
  );

  // ---------------- 📋 今日待辦（新功能，docs/13）；時間軸、週行事曆（docs/14） ----------------
  todayRoutes(r, core, pool, {
    body: jsonBody,
    audit: (c, action, caseId, detail) => audit(pool, c as C, action, caseId, detail),
    scope: (c) => (c.req.query("scope") === "all" ? "all" : "mine"),
    owner: (c) => c.req.query("owner") ?? "",
  });

  r.get("/dashboard", async (c) => {
    const s = c.get("staff");
    if (!isAdmin(s)) return c.json({ error: "只有管理員可以使用" }, 403);
    return c.json(await dashboard(await workCtx(pool, core), s, c.req.query("range") === "3m" ? "3m" : "month"));
  });

  /** 管理員：看今天每個人會收到的推播內容；send=1 只傳給自己（測試用，要先綁定 LINE）。 */
  r.post("/push/preview", async (c) => {
    const s = c.get("staff");
    if (!isAdmin(s)) return c.json({ error: "只有管理員可以使用" }, 403);
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const msgs = await buildPushMessages(await workCtx(pool, core));
    const names = new Map<number, string>(
      (await pool.query("SELECT id::int AS id, display_name FROM app.staff")).rows.map((x) => [x.id, x.display_name]),
    );
    const out = msgs.map((m) => ({ staff_id: m.staff_id, name: names.get(m.staff_id) ?? "", text: m.text }));
    let sent = false;
    if (b.send) {
      const mine = msgs.find((m) => m.staff_id === s.id);
      if (!mine) return c.json({ error: "您還沒綁定 LINE，或今天沒有紅色預警可以傳" }, 400);
      try {
        const res = await core.call<{ sent: number }>("/internal/line/push_texts", {
          body: { messages: [{ staff_id: s.id, text: "【測試】" + mine.text, card: { ...mine.card, date: `${mine.card.date}・測試` } }] },
          timeoutMs: 20_000,
        });
        if (!res.sent) return c.json({ error: "LINE 傳送失敗，請稍後再試" }, 502);
      } catch (e) {
        if (e instanceof CoreError && e.status === 503) return c.json({ error: "這台主機沒有設定 LINE，無法傳送" }, 400);
        throw e;
      }
      sent = true;
      await audit(pool, c, "push_test", null, "傳送工作預警測試給自己");
    }
    return c.json({ messages: out, sent });
  });

  r.post("/cases/:id/calls", async (c) => {
    const id = pathId(c);
    if (id === null) return c.json({ error: NO_CASE }, 404);
    const denied = await checkCase(c, id);
    if (denied) return denied;
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const call = await addCall(await workCtx(pool, core), id, c.get("staff").id, b.called_at, String(b.result ?? ""), b.note ?? "");
    await audit(pool, c, "call_log", id, `${call.called_at} ${CALL_RESULTS[call.result]}`);
    return c.json({ call });
  });

  r.post("/calls/:id/delete", async (c) => {
    const id = pathId(c);
    const cur = id === null ? null : await getCall(pool, id);
    if (!cur) return c.json({ error: "找不到這筆電訪紀錄" }, 404);
    const denied = await checkCase(c, cur.case_id);
    if (denied) return denied;
    const old = await deleteCall(pool, cur.id, c.get("staff"));
    await audit(pool, c, "call_delete", old.case_id, `${old.called_at} ${CALL_RESULTS[old.result] ?? ""}`);
    return c.json({ ok: true });
  });

  r.post("/cases/:id/plan_base", async (c) => {
    const id = pathId(c);
    if (id === null) return c.json({ error: NO_CASE }, 404);
    const denied = await checkCase(c, id);
    if (denied) return denied;
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    await setPlanBase(await workCtx(pool, core), id, b.plan_base || null);
    await audit(pool, c, "plan_base", id, b.plan_base ? pyStr(b.plan_base) : "清除");
    return c.json({ ok: true });
  });

  r.post("/appointments/:id/plan", async (c) => {
    const id = pathId(c);
    const cur = id === null ? null : await getAppt(pool, id);
    if (!cur) return c.json({ error: "找不到行程" }, 404);
    if (!(await canAccessAppt(pool, c.get("staff"), cur))) {
      await audit(pool, c, "denied", cur.case_id, `appt #${cur.id}`);
      return c.json({ error: "找不到行程或沒有權限" }, 404);
    }
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const a = await setPlanSent(await workCtx(pool, core), cur.id, b.plan_sent_on || null, b.plan_effective || null, b.late_reason);
    await audit(pool, c, "plan_sent", a.case_id,
      `#${cur.id} 送出 ${a.plan_sent_on || "（取消）"} 生效 ${a.plan_effective || "—"}` + late(a, "plan_late_reason"));
    return c.json({ appointment: a });
  });

  r.post("/calls/:id/keyin", async (c) => {
    const id = pathId(c);
    const cur = id === null ? null : await getCall(pool, id);
    if (!cur) return c.json({ error: "找不到這筆電訪紀錄" }, 404);
    const denied = await checkCase(c, cur.case_id);
    if (denied) return denied;
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const x = await setCallKeyin(await workCtx(pool, core), cur.id, b.keyed_on || null, b.late_reason);
    await audit(pool, c, "call_keyin", x.case_id, `${x.called_at} 電訪 登打 ${x.keyed_on || "（取消）"}` + late(x, "keyin_late_reason"));
    return c.json({ call: x });
  });

  r.get("/flows", async (c) => {
    const s = c.get("staff");
    const caseId = qInt(c.req.query("case"));
    const done = qInt(c.req.query("done"));
    const owner = qInt(c.req.query("owner"));
    if (caseId === null || done === null || owner === null) return c.json({ error: "參數不正確" }, 400);
    if (caseId) {
      const denied = await checkCase(c, caseId);
      if (denied) return denied;
    }
    if (owner && s.role !== "admin" && owner !== s.id) return c.json({ error: "只能看自己的流程" }, 403);
    return c.json(await flowsPayload(await workCtx(pool, core), s, { caseId: caseId || null, includeDone: !!done, ownerId: owner || null }));
  });

  r.post("/flows", async (c) => {
    const s = c.get("staff");
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const f = await createFlow(await workCtx(pool, core), s, b);
    await audit(pool, c, "flow_create", f.case_id, `#${f.id} ${f.kind_label} ${f.person}`.trim());
    return c.json({ flow: f });
  });

  r.post("/flows/:id", async (c) => {
    const s = c.get("staff");
    const ctx = await workCtx(pool, core);
    const id = pathId(c);
    const cur = id === null ? null : await getFlow(ctx, id);
    if (!cur || !(await canAccessFlow(pool, s, cur))) return c.json({ error: "找不到這筆流程或沒有權限" }, 404);
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const f = await updateFlow(ctx, s, cur.id, b);
    await audit(pool, c, "flow_update", f.case_id, `#${cur.id} ${f.kind_label} ${pyStr(b.action)}`);
    return c.json({ flow: f });
  });
  return r;
}

// ======================= LINE 手機行事曆「本月工作」（掛在 /api/liff/schedule 底下，staff 已由上層設定） =======================
type LiffEnv = { Variables: { lineUserId: string; staff: Staff } };
type LiffC = Context<LiffEnv>;

/** 同舊 line_bot：request.json() 失敗或不是物件 → 400。 */
async function liffBody(c: LiffC): Promise<Row | null> {
  const b = await c.req.json<unknown>().catch(() => null);
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Row) : null;
}

export function liffWorkRoutes(core: CoreClient, pool: pg.Pool): Hono<LiffEnv> {
  const r = new Hono<LiffEnv>();
  r.onError(onMobileError); // 手機：業務錯誤一律 400（今日待辦照狀態碼），同舊系統
  const pathId = (c: LiffC) => pyInt(c.req.param("id") ?? "");

  r.get("/work", async (c) => {
    const s = c.get("staff");
    return c.json(await workOverview(await workCtx(pool, core), s, q7(c.req.query("month")), s.id));
  });

  // 📋 今日待辦（手機「本月工作」分頁上方）：只看自己，稽核加「（手機）」
  todayRoutes(r, core, pool, {
    body: liffBody,
    audit: (c, action, caseId, detail) => liffAudit(pool, c.get("staff").id, action, caseId, `${detail}（手機）`),
    scope: () => "mine",
    owner: () => "",
  });

  r.post("/cases/:id/calls", async (c) => {
    const s = c.get("staff");
    const id = pathId(c);
    if (id === null || !(await canAccess(pool, s, id))) return c.json({ error: NO_CASE }, 404);
    const b = await liffBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const call = await addCall(await workCtx(pool, core), id, s.id, b.called_at, String(b.result ?? ""), b.note ?? "");
    await liffAudit(pool, s.id, "call_log", id, `${call.called_at} ${CALL_RESULTS[call.result]}（手機）`);
    return c.json({ call });
  });

  r.post("/appointments/:id/plan", async (c) => {
    const s = c.get("staff");
    const id = pathId(c);
    const cur = id === null ? null : await getAppt(pool, id);
    if (!cur || !(await canAccessAppt(pool, s, cur))) return c.json({ error: "找不到行程或沒有權限" }, 404);
    const b = await liffBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const a = await setPlanSent(await workCtx(pool, core), cur.id, b.plan_sent_on || null, b.plan_effective || null, b.late_reason);
    await liffAudit(pool, s.id, "plan_sent", a.case_id, `#${cur.id} 送出 ${pyStr(a.plan_sent_on)}（手機）` + late(a, "plan_late_reason"));
    return c.json({ appointment: a });
  });

  r.post("/calls/:id/keyin", async (c) => {
    const s = c.get("staff");
    const id = pathId(c);
    const cur = id === null ? null : await getCall(pool, id);
    if (!cur || !(await canAccess(pool, s, cur.case_id))) return c.json({ error: "找不到電訪紀錄或沒有權限" }, 404);
    const b = await liffBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const x = await setCallKeyin(await workCtx(pool, core), cur.id, b.keyed_on || null, b.late_reason);
    await liffAudit(pool, s.id, "call_keyin", x.case_id,
      `${x.called_at} 電訪 登打 ${x.keyed_on || "（取消）"}（手機）` + late(x, "keyin_late_reason"));
    return c.json({ call: x });
  });

  r.get("/deadlines", async (c) =>
    c.json({ items: await deadlineItems(await workCtx(pool, core), c.get("staff"), q10(c.req.query("start")), q10(c.req.query("end"))) }),
  );

  r.get("/flows", async (c) => {
    const s = c.get("staff");
    return c.json(await flowsPayload(await workCtx(pool, core), s, { ownerId: s.id }));
  });

  r.post("/flows", async (c) => {
    const s = c.get("staff");
    const b = (await c.req.json<unknown>().catch(() => null)) as Row | null;
    if (b === null) return c.json({ error: "格式錯誤" }, 400);
    const f = await createFlow(await workCtx(pool, core), s, b && typeof b === "object" && !Array.isArray(b) ? b : {});
    await liffAudit(pool, s.id, "flow_create", f.case_id, `#${f.id} ${f.kind_label}（手機）`);
    return c.json({ flow: f });
  });

  r.post("/flows/:id", async (c) => {
    const s = c.get("staff");
    const ctx = await workCtx(pool, core);
    const id = pathId(c);
    const cur = id === null ? null : await getFlow(ctx, id);
    if (!cur || !(await canAccessFlow(pool, s, cur))) return c.json({ error: "找不到流程或沒有權限" }, 404);
    const raw = (await c.req.json<unknown>().catch(() => null)) as Row | null;
    if (raw === null) return c.json({ error: "格式錯誤" }, 400);
    const b = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const f = await updateFlow(ctx, s, cur.id, b);
    await liffAudit(pool, s.id, "flow_update", f.case_id, `#${cur.id} ${f.kind_label} ${pyStr(b.action ?? "")}（手機）`);
    return c.json({ flow: f });
  });
  return r;
}

// ======================= 每日推播（cron reminders 每 5 分鐘呼叫；只接受 INTERNAL_TOKEN） =======================
function tokenOk(got: string | undefined, want: string): boolean {
  if (!want || !got) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function internalWorkRoutes(core: CoreClient, pool: pg.Pool, token: string): Hono {
  const r = new Hono();
  // 從外網打、或 token 不對：一律 404（同 core 的 /internal/*，不透露有這個端點）
  r.use("*", async (c, next) => {
    if (!tokenOk(c.req.header("x-internal-token"), token)) return c.json({ error: "Not Found" }, 404);
    await next();
  });

  /** 工作日、到了推播時間、2 小時內、今天還沒送 → 組好每個人的文字，交給 core 送 LINE。 */
  r.post("/daily-push/run", async (c) => {
    const ctx = await workCtx(pool, core);
    if (!pushDue(ctx)) return c.json({ due: false, sent: 0 });
    if (!(await claimPush(ctx))) return c.json({ due: true, already: true, sent: 0 });
    const messages = await buildPushMessages(ctx);
    if (!messages.length) {
      await pool.query("UPDATE app.push_log SET detail = $1 WHERE day = $2", ["沒有紅色預警", ctx.today]);
      return c.json({ due: true, sent: 0 });
    }
    let res: { sent: number; failed: number[]; unbound: number[] };
    try {
      res = await core.call("/internal/line/push_texts", { body: { messages }, timeoutMs: 120_000 });
    } catch (e) {
      // core 明確回覆失敗（例如沒有 LINE 金鑰）或連不上：還沒送出，放掉今天的紀錄，下一輪（5 分鐘後）再試；逾時則不重送，避免重複
      const unsent = (e instanceof CoreError && e.status === 503) || (e instanceof TypeError && !(e.cause instanceof DOMException));
      if (unsent) await pool.query("DELETE FROM app.push_log WHERE day = $1", [ctx.today]);
      console.error("每日工作預警推播失敗", e instanceof Error ? e.name : e, unsent ? "（下一輪重試）" : "");
      return c.json({ due: true, error: "推播失敗", retry: unsent }, 502);
    }
    await pool.query("UPDATE app.push_log SET detail = $1 WHERE day = $2", [
      `送出 ${res.sent}、失敗 ${res.failed.length}、未綁定 ${res.unbound.length}`,
      ctx.today,
    ]);
    console.log(`每日工作預警推播：送出 ${res.sent} 則`);
    return c.json({ due: true, ...res });
  });

  /** 虛擬資料每天的模擬（2026-11-29，見 ../work/demo_daily.ts）：10:00 以後、今天還沒跑過才跑。結果記在 job_state。 */
  r.post("/demo-daily/run", async (c) => {
    const ctx = await workCtx(pool, core);
    if (ctx.now.slice(11, 16) < RUN_AFTER) return c.json({ due: false });
    if (!(await claimDemoDaily(pool, ctx.today))) return c.json({ due: true, already: true });
    const save = (v: Record<string, unknown>) =>
      pool.query("UPDATE app.job_state SET value = $2, updated_at = now() WHERE key = $1", [DAILY_KEY, JSON.stringify({ day: ctx.today, at: ctx.now, ...v })]);
    try {
      const res = await demoDaily(ctx);
      await save(res as unknown as Record<string, unknown>);
      if (!("skipped" in res))
        console.log(`虛擬資料每日模擬：新個案 ${res.new_cases}、結案 ${res.closed}、出院準備 ${res.discharge_new}、完成行程 ${res.done_appts}、電訪 ${res.calls}`);
      return c.json({ due: true, ...res });
    } catch (e) {
      // 今天不再重試（下一輪 5 分鐘後又失敗只會一直寫 log）；明天照常
      await save({ error: e instanceof Error ? e.name : "Error" });
      console.error("虛擬資料每日模擬失敗", e instanceof Error ? e.message : e);
      return c.json({ due: true, error: "模擬失敗" }, 500);
    }
  });
  return r;
}
