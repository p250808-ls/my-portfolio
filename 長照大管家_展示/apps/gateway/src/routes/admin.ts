/** ⑦ 後台：備忘錄、請假代理、稽核紀錄、系統設定。
 *
 * 移植自舊專案 crm_server.py（/api/memos、/api/delegations、/api/audit、/api/settings）與 crm_store.py
 * （_clean_memo、list_memos、save_memo、case_notices、delete_memo、list_delegations、create_delegation、revoke_delegation、
 * list_audit），規則、上限、錯誤訊息不變。系統設定的驗證與儲存在 core（Python 原樣搬，含 Python 內建的錯誤訊息）。
 *
 * 時間用 appts.ts 的 clock（新舊比對可固定時間），存到秒。 */
import { Hono, type Context } from "hono";
import type pg from "pg";
import type { AuthEnv, Staff } from "../auth.js";
import { CoreError, type CoreClient } from "../core.js";
import { nowLocal } from "../appts.js";
import { pyStrip } from "../plans/clean.js";
import { nowSec, pyLen } from "../plans/plans.js";
import { clearWorkSettings, isoDate } from "../work/days.js";
import { audit, canAccess, cut, DEMO_DENY, pyDumps } from "./cases.js";
import { serviceStatus } from "../status.js";
import { simulateDemo } from "../work/demo_sim.js";
import { workCtx } from "../work/work.js";
import { pyIntStrict } from "./plans.js";

type C = Context<AuthEnv>;
type Db = pg.Pool | pg.PoolClient;
type Row = Record<string, unknown>;

export const MEMO_MAX_ITEMS = 100;
export const MEMO_ITEM_LEN = 500;
export const MEMO_TITLE_LEN = 60;
const MEMO_LIMIT = 500;
const NOTICE_DAYS = 30;
const AUDIT_LIMIT = 300;
const ADMIN_ONLY = "只有管理員可以使用";

const TW = "'Asia/Taipei'";
const iso = (col: string) => `to_char(${col} AT TIME ZONE ${TW}, 'YYYY-MM-DD"T"HH24:MI:SS')`;
const TS = (n: number) => `to_timestamp($${n}::double precision / 1000)`;

/** 舊系統的錯誤分類（crm_server.bad）：權限 403、找不到 404、其他 400。 */
export class Bad extends Error {
  constructor(
    msg: string,
    readonly status: 400 | 403 | 404 = 400,
  ) {
    super(msg);
  }
}
export const intOrBad = (v: unknown): number => {
  const n = pyIntStrict(v);
  if (typeof n === "string") throw new Bad(n);
  return n;
};

// ---------------- Python 轉字串（舊系統用 str(x)） ----------------
function pyQuote(s: string): string {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (ch === "\\") out += "\\\\";
    else if (ch === q) out += `\\${q}`;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (cp < 0x20 || cp === 0x7f) out += `\\x${cp.toString(16).padStart(2, "0")}`;
    else out += ch;
  }
  return q + out + q;
}
/** Python repr()（JSON 解析出來的值）。 */
export function pyRepr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "string") return pyQuote(v);
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(v);
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(", ")}]`;
  return `{${Object.entries(v as Row)
    .map(([k, x]) => `${pyQuote(k)}: ${pyRepr(x)}`)
    .join(", ")}}`;
}
/** Python str()。 */
export const pyStr = (v: unknown): string => (typeof v === "string" ? v : pyRepr(v));
/** Python 的真假值。 */
export const truthy = (v: unknown) =>
  Array.isArray(v) ? v.length > 0 : v && typeof v === "object" ? Object.keys(v).length > 0 : Boolean(v);
/** re.sub(r"\s+", " ", s)（Python 的 \s：str.isspace 的字元）。 */
// eslint-disable-next-line no-control-regex -- 刻意比對 Python 的空白字元
const PY_WS_RE = /[\t\n\x0b\x0c\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/gu;

// ---------------- 備忘錄 ----------------
const MEMO_COLS = `m.id::int AS id, m.staff_id::int AS staff_id, to_char(m.memo_date, 'YYYY-MM-DD') AS memo_date, m.title, m.items,
  ${iso("m.created_at")} AS created_at, ${iso("m.updated_at")} AS updated_at, m.case_id::int AS case_id, m.notice::int AS notice`;

export function cleanMemo(memoDate: unknown, title: unknown, items: unknown): { memo_date: string; title: string; items: string[] } {
  const d = isoDate(pyStr(truthy(memoDate) ? memoDate : ""));
  if (!d) throw new Bad("請選擇日期");
  const t = pyStrip(pyStr(truthy(title) ? title : "").replace(PY_WS_RE, " "));
  if (pyLen(t) > MEMO_TITLE_LEN) throw new Bad(`標題最多 ${MEMO_TITLE_LEN} 字`);
  if (!Array.isArray(items)) throw new Bad("項目格式不正確");
  const clean = items.filter((x) => pyStrip(pyStr(truthy(x) ? x : ""))).map((x) => pyStrip(pyStr(x)));
  if (clean.length > MEMO_MAX_ITEMS) throw new Bad(`項目最多 ${MEMO_MAX_ITEMS} 項`);
  if (clean.some((x) => pyLen(x) > MEMO_ITEM_LEN)) throw new Bad(`每個項目最多 ${MEMO_ITEM_LEN} 字`);
  if (!t && !clean.length) throw new Bad("請輸入標題或至少一個項目");
  return { memo_date: d, title: t, items: clean };
}

export async function listMemos(db: Db, staffId: number): Promise<Row[]> {
  const r = await db.query(
    `SELECT ${MEMO_COLS} FROM app.memos m WHERE m.staff_id = $1
      ORDER BY m.memo_date DESC, m.updated_at DESC, m.id DESC LIMIT ${MEMO_LIMIT}`,
    [staffId],
  );
  return r.rows;
}

/** 個案頁提示：自己記在備忘錄、連結這位個案而且標記「電話通知」的（近 30 天）。 */
export async function caseNotices(db: Db, staffId: number, caseId: number): Promise<Row[]> {
  const since = nowLocal().slice(0, 10);
  const r = await db.query(
    `SELECT ${MEMO_COLS} FROM app.memos m
      WHERE m.staff_id = $1 AND m.case_id = $2 AND m.notice AND m.memo_date >= $3::date - ${NOTICE_DAYS}
      ORDER BY m.memo_date DESC, m.id DESC`,
    [staffId, caseId, since],
  );
  return r.rows;
}

export async function saveMemo(db: Db, s: Staff, b: Row): Promise<Row> {
  const v = cleanMemo(b.memo_date, b.title ?? "", truthy(b.items) ? b.items : []);
  const now = nowSec();
  const cid = truthy(b.case_id) ? intOrBad(b.case_id) : null;
  if (cid && !(await canAccess(db, s, cid))) throw new Bad("沒有這位個案的權限");
  const nt = truthy(b.notice) && cid ? true : false;
  let id: number;
  if (truthy(b.id)) {
    id = intOrBad(b.id);
    const u = await db.query(
      `UPDATE app.memos SET memo_date = $1, title = $2, items = $3, case_id = $4, notice = $5, updated_at = ${TS(6)}
        WHERE id = $7 AND staff_id = $8`,
      [v.memo_date, v.title, JSON.stringify(v.items), cid, nt, now, id, s.id],
    );
    if (!u.rowCount) throw new Bad("找不到這則備忘錄", 404);
  } else {
    const ins = await db.query<{ id: number }>(
      `INSERT INTO app.memos (staff_id, memo_date, title, items, case_id, notice, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, ${TS(7)}, ${TS(7)}) RETURNING id::int AS id`,
      [s.id, v.memo_date, v.title, JSON.stringify(v.items), cid, nt, now],
    );
    id = ins.rows[0]!.id;
  }
  return (await db.query(`SELECT ${MEMO_COLS} FROM app.memos m WHERE m.id = $1`, [id])).rows[0] as Row;
}

// ---------------- 請假代理 ----------------
/** date.fromisoformat(s)：成功回 YYYY-MM-DD；失敗回 Python 的錯誤訊息。 */
export function pyFromIso(s: string): { d: string } | { err: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s) ?? /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (!m) return { err: `Invalid isoformat string: ${pyQuote(s)}` };
  const [y, mo, d] = [+m[1]!, +m[2]!, +m[3]!];
  if (y < 1) return { err: `year 0 is out of range` };
  if (mo < 1 || mo > 12) return { err: "month must be in 1..12" };
  const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (d < 1 || d > dim) return { err: "day is out of range for month" };
  return { d: `${m[1]}-${m[2]}-${m[3]}` };
}
const dayNum = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86_400_000;

export async function listDelegations(db: Db, s: Staff): Promise<Row[]> {
  const args: unknown[] = [nowLocal().slice(0, 10)];
  let where = "NOT d.revoked AND d.ends_on >= $1::date";
  if (s.role !== "admin") {
    args.push(s.id);
    where += " AND (d.from_staff = $2 OR d.to_staff = $2)";
  }
  const r = await db.query(
    `SELECT d.id::int AS id, d.from_staff::int AS from_staff, d.to_staff::int AS to_staff,
            to_char(d.starts_on, 'YYYY-MM-DD') AS starts_on, to_char(d.ends_on, 'YYYY-MM-DD') AS ends_on, d.reason,
            d.created_by::int AS created_by, ${iso("d.created_at")} AS created_at, d.revoked::int AS revoked,
            a.display_name AS from_name, b.display_name AS to_name
       FROM app.delegations d JOIN app.staff a ON a.id = d.from_staff JOIN app.staff b ON b.id = d.to_staff
      WHERE ${where} ORDER BY d.starts_on, d.id`,
    args,
  );
  return r.rows;
}

/** 管理員可替任何人設定；個管師只能設定「自己請假、由誰代理」。 */
async function createDelegation(db: Db, s: Staff, b: Row): Promise<number> {
  const from = intOrBad(truthy(b.from_staff) ? b.from_staff : s.id);
  const to = intOrBad(b.to_staff ?? null);
  if (s.role !== "admin" && from !== s.id) throw new Bad("只能設定自己的代理人", 403);
  if (from === to) throw new Bad("代理人不能是自己");
  const sd = pyFromIso(pyStr(b.starts_on ?? null));
  if ("err" in sd) throw new Bad(sd.err);
  const ed = pyFromIso(pyStr(b.ends_on ?? null));
  if ("err" in ed) throw new Bad(ed.err);
  const span = dayNum(ed.d) - dayNum(sd.d);
  if (span < 0 || span > 90) throw new Bad("日期不正確（最長 90 天）");
  const n = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM app.staff WHERE id = ANY($1::bigint[]) AND active", [
    [from, to],
  ]);
  if (n.rows[0]!.n !== 2) throw new Bad("找不到這位人員");
  const reason = cut(pyStrip(pyStr(Object.hasOwn(b, "reason") ? b.reason : "")), 50);
  const ins = await db.query<{ id: number }>(
    `INSERT INTO app.delegations (from_staff, to_staff, starts_on, ends_on, reason, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, ${TS(7)}) RETURNING id::int AS id`,
    [from, to, sd.d, ed.d, reason, s.id, nowSec()],
  );
  return ins.rows[0]!.id;
}

async function revokeDelegation(db: Db, s: Staff, id: number): Promise<void> {
  const r = await db.query<{ from_staff: number }>("SELECT from_staff::int AS from_staff FROM app.delegations WHERE id = $1", [id]);
  const d = r.rows[0];
  if (!d) throw new Bad("找不到代理設定", 404);
  if (s.role !== "admin" && d.from_staff !== s.id) throw new Bad("只能取消自己的代理設定", 403);
  await db.query("UPDATE app.delegations SET revoked = true WHERE id = $1", [id]);
}

// ---------------- 稽核 ----------------
export async function listAudit(db: Db, staffId: number | null, caseId: number | null): Promise<Row[]> {
  const where: string[] = [];
  const args: unknown[] = [];
  if (staffId) {
    args.push(staffId);
    where.push(`a.staff_id = $${args.length}`);
  }
  if (caseId) {
    args.push(caseId);
    where.push(`a.case_id = $${args.length}`);
  }
  const r = await db.query(
    `SELECT a.id::int AS id, a.staff_id::int AS staff_id, a.action, a.case_id::int AS case_id, a.detail,
            COALESCE(host(a.ip), '') AS ip, ${iso("a.created_at")} AS created_at,
            s.display_name AS staff_name, x.display_name AS case_name, x.alias AS case_alias
       FROM app.audit a LEFT JOIN app.staff s ON s.id = a.staff_id LEFT JOIN app.cases x ON x.id = a.case_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY a.id DESC LIMIT ${AUDIT_LIMIT}`,
    args,
  );
  return r.rows;
}

// ---------------- 路由 ----------------
export function adminRoutes(core: CoreClient, pool: pg.Pool): Hono<AuthEnv> {
  const r = new Hono<AuthEnv>();
  // 展示帳號：可以操作畫面，但任何寫入都不會存（同舊系統的中介層）
  for (const p of ["/memos", "/delegations", "/settings", "/settings/*"])
    r.use(p, async (c, next) => {
      if (c.req.method === "POST" && c.get("staff").demo === 1) return c.json({ error: DEMO_DENY }, 403);
      await next();
    });

  const isAdmin = (c: C) => c.get("staff").role === "admin" && c.get("staff").demo !== 1;
  /** 同舊系統 body()：不是 JSON → null（400 格式錯誤）；不是物件 → {}。 */
  async function body(c: C): Promise<Row | null> {
    const b = await c.req.json<unknown>().catch(() => undefined);
    if (b === undefined) return null;
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Row) : {};
  }
  function fail(c: C, e: unknown): Response {
    if (e instanceof Bad) return c.json({ error: e.message }, e.status);
    throw e;
  }
  /** FastAPI 的 int 查詢參數：沒給用 0，不是整數回 422。 */
  const qInt = (v: string | undefined): number | null => (v === undefined || v === "" ? 0 : /^\s*[+-]?\d+\s*$/.test(v) ? parseInt(v, 10) : null);

  // ---------------- 備忘錄：個人的，只看得到、改得到自己的 ----------------
  r.get("/memos", async (c) => c.json({ memos: await listMemos(pool, c.get("staff").id) }));

  r.post("/memos", async (c) => {
    const b = await body(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const s = c.get("staff");
    try {
      if (truthy(b.delete)) {
        const id = intOrBad(b.delete);
        const d = await pool.query("DELETE FROM app.memos WHERE id = $1 AND staff_id = $2", [id, s.id]);
        if (!d.rowCount) throw new Bad("找不到這則備忘錄", 404);
        await audit(pool, c, "delete_memo", null, `#${id}`, nowSec());
        return c.json({ ok: true });
      }
      const m = await saveMemo(pool, s, b);
      await audit(pool, c, truthy(b.id) ? "update_memo" : "create_memo", null, `#${m.id} ${m.memo_date}`, nowSec());
      return c.json({ memo: m });
    } catch (e) {
      return fail(c, e);
    }
  });

  // ---------------- 請假代理 ----------------
  r.get("/delegations", async (c) => c.json({ delegations: await listDelegations(pool, c.get("staff")) }));

  r.post("/delegations", async (c) => {
    const b = await body(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const s = c.get("staff");
    try {
      if (truthy(b.revoke)) {
        await revokeDelegation(pool, s, intOrBad(b.revoke));
        await audit(pool, c, "revoke_delegation", null, pyStr(b.revoke), nowSec());
        return c.json({ ok: true });
      }
      const id = await createDelegation(pool, s, b);
      await audit(pool, c, "create_delegation", null, pyDumps(b), nowSec());
      return c.json({ id });
    } catch (e) {
      return fail(c, e);
    }
  });

  // ---------------- 稽核紀錄（管理員） ----------------
  r.get("/audit", async (c) => {
    if (!isAdmin(c)) return c.json({ error: ADMIN_ONLY }, 403);
    const sid = qInt(c.req.query("staff_id"));
    const cid = qInt(c.req.query("case_id"));
    if (sid === null || cid === null) return c.json({ error: "格式錯誤" }, 422);
    return c.json({ audit: await listAudit(pool, sid || null, cid || null) });
  });

  // ---------------- 系統設定：所有人可看，管理員可改（驗證與儲存在 core） ----------------
  function coreFail(c: C, e: unknown): Response {
    if (e instanceof CoreError && e.status === 400) {
      let msg = "格式錯誤";
      try {
        msg = (JSON.parse(e.body) as { detail?: string }).detail ?? msg;
      } catch {
        /* 保留預設訊息 */
      }
      return c.json({ error: msg }, 400);
    }
    console.error("系統設定：core 失敗", e);
    return c.json({ error: "系統設定暫時無法使用，請稍後再試" }, 502);
  }
  r.get("/settings", async (c) => {
    try {
      return c.json(await core.call<Row>("/internal/admin/settings", { timeoutMs: 20_000 }));
    } catch (e) {
      return coreFail(c, e);
    }
  });
  r.post("/settings", async (c) => {
    if (!isAdmin(c)) return c.json({ error: ADMIN_ONLY }, 403);
    const b = await body(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    try {
      const s = await core.call<Row>("/internal/admin/settings", { body: b });
      clearWorkSettings(); // 期限參數、國定假日立即生效（同舊系統 _WP["t"] = 0）
      await audit(pool, c, "settings", null, pyDumps(b), nowSec());
      return c.json(s);
    } catch (e) {
      return coreFail(c, e);
    }
  });

  // 國定假日「立即匯入」（新系統新增，2026-11-27）：從臺北市資料開放平臺匯入某一年；自動匯入由 cron 每天呼叫 core
  r.post("/settings/holidays_import", async (c) => {
    if (!isAdmin(c)) return c.json({ error: ADMIN_ONLY }, 403);
    const b = await body(c);
    const year = Number(b?.year);
    if (!b || !Number.isInteger(year)) return c.json({ error: "格式錯誤" }, 400);
    try {
      const r = await core.call<Row>("/internal/holidays/import", { body: { year }, timeoutMs: 60_000 });
      clearWorkSettings();
      await audit(pool, c, "holiday_import", null, `${year} 年：國定假日 ${r.holidays} 天、補班日 ${r.makeup_days} 天`, nowSec());
      return c.json(r);
    } catch (e) {
      return coreFail(c, e);
    }
  });

  // 系統服務狀態（2026-11-29 使用者要求，取代「重啟服務」）：只檢查各項服務是否正常，不重啟（見 ../status.ts）
  r.get("/settings/status", async (c) => {
    if (!isAdmin(c)) return c.json({ error: ADMIN_ONLY }, 403);
    return c.json(await serviceStatus(pool, core));
  });

  // ---------------- 展示帳號與虛擬測試資料（管理員；產生／刪除在 core） ----------------
  r.get("/demo_data", async (c) => {
    if (!isAdmin(c)) return c.json({ error: ADMIN_ONLY }, 403);
    try {
      const counts = await core.call<Row>("/internal/demo_data");
      // 每天的模擬（2026-11-29）上次的結果
      const daily = (await pool.query("SELECT value FROM app.job_state WHERE key = 'demo_daily'")).rows[0]?.value ?? null;
      return c.json({ ...counts, daily });
    } catch (e) {
      return coreFail(c, e);
    }
  });
  r.post("/demo_data", async (c) => {
    if (c.get("staff").demo === 1) return c.json({ error: DEMO_DENY }, 403);
    if (!isAdmin(c)) return c.json({ error: ADMIN_ONLY }, 403);
    const b = await body(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const action = typeof b.action === "string" ? b.action : "";
    if (action !== "create" && action !== "delete") return c.json({ error: "不明的動作" }, 400);
    try {
      const out = await core.call<{ result: Row; counts: Row }>("/internal/demo_data", { body: { action }, timeoutMs: 180_000 });
      // 2026-11-28：產生後接著「模擬工作」——5 位虛擬個管師、完成到今天該做的工作、排好接下來的行程
      const simulated = action === "create" ? await simulateDemo(await workCtx(pool, core)) : null;
      await audit(pool, c, "demo_data", null, cut(`${action} ${pyDumps(out.result)}`, 200), nowSec());
      return c.json({ ...out.result, ...out.counts, ...(simulated ? { simulated, staff: simulated.managers } : {}) });
    } catch (e) {
      return coreFail(c, e);
    }
  });

  return r;
}
