/** ⑦ 後台：人員帳號（管理員）與通訊錄。
 *
 * 人員：移植自舊專案 crm_server.py（POST /api/staff、bind_line、switch_menu）與 crm_store.py（create_staff、update_staff、
 * bind_staff_line、clean_email），規則與錯誤訊息不變。刻意不同（docs/12 第 6 節第 1 題）：
 * - 登入改用 Firebase：「Google 登入」同現在（填 Email，第一次登入時對應）；「Email 密碼」由 gateway 建 Firebase 帳號，
 *   建立時就把 uid 綁定，再寄「設定密碼」信給本人。不產生、不顯示臨時密碼；「重設密碼」改成重寄設定密碼信。
 * - 改 Email 時清掉登入綁定（取代舊系統的「登出這個人所有 session」）；另有「解除登入綁定」。
 * 通訊錄：規則與 Excel／CSV 匯入在 core（Python 原樣搬），這裡只做權限、展示帳號與稽核。 */
import { Hono, type Context } from "hono";
import type pg from "pg";
import type { AuthEnv } from "../auth.js";
import { CoreError, type CoreClient } from "../core.js";
import { FirebaseError, type FirebaseAccounts } from "../firebase.js";
import { pyStrip } from "../plans/clean.js";
import { nowSec } from "../plans/plans.js";
import { pyStr } from "./admin.js";
import { audit, cut, DEMO_DENY, pyDumps } from "./cases.js";
import { pyIntStrict } from "./plans.js";

type C = Context<AuthEnv>;
type Row = Record<string, unknown>;
const ADMIN_ONLY = "只有管理員可以使用";
const ROLES = ["admin", "manager"];
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

class Bad extends Error {
  constructor(
    msg: string,
    readonly status: 400 | 404 | 503 = 400,
  ) {
    super(msg);
  }
}
const truthy = (v: unknown) =>
  Array.isArray(v) ? v.length > 0 : v && typeof v === "object" ? Object.keys(v).length > 0 : Boolean(v);
const intOrBad = (v: unknown): number => {
  const n = pyIntStrict(v);
  if (typeof n === "string") throw new Bad(n);
  return n;
};
const isUnique = (e: unknown) => (e as { code?: string })?.code === "23505";

type StaffSnap = { display_name: string; role: string; active: boolean; email: string | null };
const ROLE_LABEL: Record<string, string> = { admin: "管理員", manager: "個管師" };

/** 人員資料改前改後的差異，例如「顯示名稱：demo-admin → 王小明；角色：個管師 → 管理員」；沒有變動回空字串。 */
export function staffChanges(cur: StaffSnap, next: Row): string {
  const show = (k: string, v: unknown) =>
    k === "role" ? (ROLE_LABEL[v as string] ?? String(v)) : k === "active" ? (v ? "啟用" : "停用") : v === null || v === "" ? "（空白）" : String(v);
  const names: Record<string, string> = { display_name: "顯示名稱", role: "角色", active: "狀態", email: "Email" };
  return Object.keys(names)
    .filter((k) => k in next && next[k] !== cur[k as keyof StaffSnap])
    .map((k) => `${names[k]}：${show(k, cur[k as keyof StaffSnap])} → ${show(k, next[k])}`)
    .join("；");
}

export function cleanEmail(v: unknown): string {
  const e = pyStrip(pyStr(truthy(v) ? v : "")).toLowerCase();
  if (e && ([...e].length > 120 || !EMAIL_RE.test(e))) throw new Bad("Email 格式不正確");
  return e;
}

/** 管理員看到的人員清單（同舊系統 list_staff；登入方式改成 Firebase 的綁定狀態）。 */
export async function listStaffAdmin(pool: pg.Pool): Promise<Row[]> {
  const r = await pool.query(
    `SELECT s.id::int AS id, s.username, s.display_name, s.role, s.active, s.email, s.demo,
            s.firebase_uid IS NOT NULL AS login_bound,
            to_char(s.created_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at,
            s.line_case_id::int AS line_case_id, x.display_name AS line_name,
            s.deleted_at IS NOT NULL AS deleted
       FROM app.staff s LEFT JOIN app.cases x ON x.id = s.line_case_id ORDER BY s.role, s.id`,
  );
  return r.rows;
}

export function staffRoutes(core: CoreClient, pool: pg.Pool, accounts: FirebaseAccounts | null): Hono<AuthEnv> {
  const r = new Hono<AuthEnv>();
  for (const p of ["/staff", "/contacts"])
    r.use(p, async (c, next) => {
      if (c.req.method === "POST" && c.get("staff").demo === 1) return c.json({ error: DEMO_DENY }, 403);
      await next();
    });
  const isAdmin = (c: C) => c.get("staff").role === "admin" && c.get("staff").demo !== 1;
  async function body(c: C): Promise<Row | null> {
    const b = await c.req.json<unknown>().catch(() => undefined);
    if (b === undefined) return null;
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Row) : {};
  }
  function coreMsg(e: CoreError, fallback: string): string {
    try {
      return (JSON.parse(e.body) as { detail?: string }).detail ?? fallback;
    } catch {
      return fallback;
    }
  }

  /** 切換圖文選單（個管師版／家屬版）；回傳提示文字（空字串＝成功或不需要）。 */
  async function switchMenu(lineUserId: string | null, on: boolean): Promise<string> {
    if (!lineUserId) return "";
    try {
      return (await core.call<{ menu?: string }>("/internal/line/staff_menu", { body: { line_user_id: lineUserId, on } })).menu ?? "";
    } catch (e) {
      console.error("切換圖文選單失敗", e);
      return "圖文選單切換失敗，請稍後再試一次";
    }
  }
  const lineUserOf = async (staffId: number) =>
    (
      await pool.query<{ u: string }>("SELECT x.line_user_id AS u FROM app.staff s JOIN app.cases x ON x.id = s.line_case_id WHERE s.id = $1", [
        staffId,
      ])
    ).rows[0]?.u ?? null;

  // ---------------- 人員（管理員） ----------------
  /** 修改人員；回傳「改了什麼（改前 → 改後）」給稽核用（2026-11-30 使用者要求：改名後仍能追查原本的名字）。 */
  async function updateStaff(sid: number, b: Row): Promise<string> {
    const allowed: Row = {};
    if (b.display_name !== undefined && b.display_name !== null) allowed.display_name = pyStr(b.display_name);
    if (b.role !== undefined && b.role !== null) allowed.role = b.role;
    if (b.active !== undefined && b.active !== null) allowed.active = truthy(b.active);
    if (b.email !== undefined && b.email !== null) allowed.email = cleanEmail(b.email) || null;
    if ("role" in allowed && !ROLES.includes(allowed.role as string)) throw new Bad("角色不正確");
    if (!Object.keys(allowed).length) return "";
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      if (allowed.role === "manager" || allowed.active === false) {
        const n = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM app.staff WHERE role = 'admin' AND active AND id <> $1", [sid]);
        if (!n.rows[0]!.n) throw new Bad("至少要保留一位啟用中的管理員");
      }
      // 舊系統：只用 Google 登入的人員一定要有 Email。新系統兩種登入方式都靠 Email，所以一律要有
      if ("email" in allowed && allowed.email === null) throw new Bad("只用 Google 登入的人員一定要有 Email");
      const cur = (
        await db.query<StaffSnap>("SELECT display_name, role, active, email FROM app.staff WHERE id = $1 FOR UPDATE", [sid])
      ).rows[0];
      const keys = Object.keys(allowed);
      try {
        await db.query(`UPDATE app.staff SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")} WHERE id = $${keys.length + 1}`, [
          ...keys.map((k) => allowed[k]),
          sid,
        ]);
      } catch (e) {
        if (isUnique(e)) throw new Bad("這個 Email 已經被其他人員使用");
        throw e;
      }
      // 換 Email：原本綁定的登入帳號不再有效，要用新 Email 重新登入（取代舊系統刪除 session）
      if (cur && "email" in allowed && allowed.email !== cur.email) await db.query("UPDATE app.staff SET firebase_uid = NULL WHERE id = $1", [sid]);
      await db.query("COMMIT");
      return cur ? staffChanges(cur, allowed) : "";
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    } finally {
      db.release();
    }
  }

  /** 把人員綁到一個 LINE 好友（case_id）；null＝解除。一個 LINE 帳號只能綁一位人員。 */
  async function bindLine(c: C, sid: number, raw: unknown): Promise<Response> {
    const caseId = truthy(raw) ? intOrBad(raw) : null;
    const row = (
      await pool.query<{ u: string | null; active: boolean }>(
        "SELECT x.line_user_id AS u, s.active FROM app.staff s LEFT JOIN app.cases x ON x.id = s.line_case_id WHERE s.id = $1",
        [sid],
      )
    ).rows[0];
    if (!row) throw new Bad("找不到人員", 404);
    let newUid: string | null = null;
    if (caseId) {
      const x = (await pool.query<{ u: string | null }>("SELECT line_user_id AS u FROM app.cases WHERE id = $1", [caseId])).rows[0];
      if (!x || !x.u) throw new Bad("找不到這位 LINE 好友", 404); // 未加 LINE 的個案（照管名冊匯入）不能綁
      const other = (await pool.query<{ n: string }>("SELECT display_name AS n FROM app.staff WHERE line_case_id = $1 AND id <> $2", [caseId, sid]))
        .rows[0];
      if (other) throw new Bad(`這個 LINE 帳號已綁定給「${other.n}」`);
      newUid = x.u;
    }
    await pool.query("UPDATE app.staff SET line_case_id = $1 WHERE id = $2", [caseId, sid]);
    await audit(pool, c, caseId ? "bind_line" : "unbind_line", caseId, String(sid), nowSec());
    const notes: string[] = [];
    if (row.u && row.u !== newUid) notes.push(await switchMenu(row.u, false));
    if (newUid && row.active) notes.push(await switchMenu(newUid, true));
    return c.json({ ok: true, menu: notes.filter(Boolean).join("；") });
  }

  /** 刪除人員（2026-11-29 使用者要求）：只能刪「已停用」、不是自己、不是展示帳號或虛擬人員、沒有負責個案的人。
   * 不真的刪那一列（稽核、記事、行程等都指向它）：標記已刪除，清掉 Email、帳號名稱、登入綁定、LINE 綁定，姓名留著（見 migration 20261129000200）。 */
  async function deleteStaff(c: C, sid: number): Promise<Response> {
    if (sid === c.get("staff").id) throw new Bad("不能刪除自己");
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const s = (
        await db.query<{ display_name: string; email: string | null; active: boolean; demo: number; deleted: boolean }>(
          "SELECT display_name, email, active, demo, deleted_at IS NOT NULL AS deleted FROM app.staff WHERE id = $1 FOR UPDATE",
          [sid],
        )
      ).rows[0];
      if (!s || s.deleted) throw new Bad("找不到人員", 404);
      if (s.demo) throw new Bad("展示帳號與虛擬人員不能刪除");
      if (s.active) throw new Bad("請先停用這位人員，再刪除");
      const n = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM app.cases WHERE owner_id = $1", [sid])).rows[0]!.n;
      if (n) throw new Bad(`這位人員還有 ${n} 位負責個案，請先轉給其他個管師再刪除`);
      await db.query(
        `UPDATE app.staff SET deleted_at = now(), email = NULL, firebase_uid = NULL, line_case_id = NULL,
                username = 'deleted-' || id || '-' || username
          WHERE id = $1`,
        [sid],
      );
      await db.query("COMMIT");
      await audit(pool, c, "delete_staff", null, `${s.display_name}（${s.email ?? "沒有 Email"}）`, nowSec());
      return c.json({ ok: true });
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    } finally {
      db.release();
    }
  }

  r.post("/staff", async (c) => {
    if (!isAdmin(c)) return c.json({ error: ADMIN_ONLY }, 403);
    const b = await body(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    try {
      if (truthy(b.id)) {
        const sid = intOrBad(b.id);
        const gone = await pool.query("SELECT 1 FROM app.staff WHERE id = $1 AND deleted_at IS NOT NULL", [sid]);
        if (gone.rowCount) throw new Bad("找不到人員", 404); // 已刪除的人員不能再改
        if (truthy(b.role) || truthy(b.reset_password) || truthy(b.email) || "line_case_id" in b || truthy(b.unbind_login)) {
          const d = (await pool.query<{ demo: number }>("SELECT demo FROM app.staff WHERE id = $1", [sid])).rows[0]?.demo ?? 0;
          if (d) throw new Bad("展示帳號與虛擬人員不能改角色、Email、密碼或綁定 LINE");
        }
        if (truthy(b.reset_password)) {
          // 新系統：重寄「設定密碼」信（Firebase）；不產生臨時密碼
          if (!accounts) throw new Bad("尚未設定 Email 密碼登入（FIREBASE_API_KEY）", 503);
          const e = (await pool.query<{ email: string | null }>("SELECT email FROM app.staff WHERE id = $1", [sid])).rows[0]?.email;
          if (!e) throw new Bad("這位人員沒有 Email");
          await accounts.sendPasswordReset(e);
          await audit(pool, c, "reset_password", null, String(sid), nowSec());
          return c.json({ ok: true, sent_to: e });
        }
        if (truthy(b.delete)) return await deleteStaff(c, sid);
        if (truthy(b.unbind_login)) {
          const u = await pool.query("UPDATE app.staff SET firebase_uid = NULL WHERE id = $1", [sid]);
          if (!u.rowCount) throw new Bad("找不到人員", 404);
          await audit(pool, c, "unbind_login", null, String(sid), nowSec());
          return c.json({ ok: true });
        }
        if ("line_case_id" in b) return await bindLine(c, sid, b.line_case_id);
        const changed = await updateStaff(sid, b);
        // 稽核記「人員 #編號：欄位 改前 → 改後」；沒有實際變動時照舊記送出的內容
        await audit(pool, c, "update_staff", null, changed ? `人員 #${sid}：${changed}` : pyDumps(b), nowSec());
        if (b.active !== undefined && b.active !== null) {
          // 停用 → 換回家屬版選單；重新啟用 → 換回個管師版
          return c.json({ ok: true, menu: await switchMenu(await lineUserOf(sid), truthy(b.active)) });
        }
        return c.json({ ok: true });
      }
      // 新人員：Google 登入（填 Email）或 Email 密碼（建 Firebase 帳號、寄設定密碼信）
      const role = pyStr(Object.hasOwn(b, "role") ? b.role : "manager");
      if (!ROLES.includes(role)) throw new Bad("角色只能是 admin 或 manager");
      const email = cleanEmail(b.email ?? null);
      const password = b.method === "password";
      if (!email) throw new Bad(password ? "請填 Email" : "請填 Google Email");
      const name = cut(pyStrip(pyStr(Object.hasOwn(b, "display_name") ? b.display_name : "")), 30) || email;
      let uid: string | null = null;
      if (password) {
        if (!accounts) throw new Bad("尚未設定 Email 密碼登入（FIREBASE_API_KEY）", 503);
        const dup = await pool.query("SELECT 1 FROM app.staff WHERE username = $1 OR lower(email) = $1", [email]);
        if (dup.rowCount) throw new Bad("帳號或 Email 已存在");
        uid = (await accounts.create(email))?.uid ?? null; // 已有 Firebase 帳號（用過 Google 登入）→ 第一次登入時以 Email 對應
      }
      let sid: number;
      try {
        sid = (
          await pool.query<{ id: number }>(
            `INSERT INTO app.staff (username, display_name, role, email, firebase_uid, created_at)
             VALUES ($1, $2, $3, $4, $5, to_timestamp($6::double precision / 1000)) RETURNING id::int AS id`,
            [email, name, role, email, uid, nowSec()],
          )
        ).rows[0]!.id;
      } catch (e) {
        if (isUnique(e)) throw new Bad("帳號或 Email 已存在");
        throw e;
      }
      if (password) {
        await accounts!.sendPasswordReset(email);
        await audit(pool, c, "create_staff", null, `Email 密碼 ${email}`, nowSec());
        return c.json({ id: sid, sent_to: email });
      }
      await audit(pool, c, "create_staff", null, pyStr(b.email ?? null), nowSec());
      return c.json({ id: sid });
    } catch (e) {
      if (e instanceof Bad) return c.json({ error: e.message }, e.status);
      if (e instanceof FirebaseError) {
        console.error("Firebase 帳號操作失敗", (e as Error).message);
        return c.json({ error: "建立登入帳號或寄信失敗，請稍後再試" }, 502);
      }
      throw e;
    }
  });

  // ---------------- 通訊錄：所有人可查，管理員維護 ----------------
  r.get("/contacts", async (c) => {
    try {
      // 展示帳號看範例名單（虛構），不看真的通訊錄
      return c.json(await core.call<Row>(`/internal/contacts${c.get("staff").demo === 1 ? "?sample=true" : ""}`));
    } catch (e) {
      console.error("通訊錄：core 失敗", e);
      return c.json({ error: "通訊錄暫時無法使用，請稍後再試" }, 502);
    }
  });
  r.post("/contacts", async (c) => {
    if (!isAdmin(c)) return c.json({ error: ADMIN_ONLY }, 403);
    const b = await body(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    try {
      const out = await core.call<{ result: Row; audit: { action: string; detail: string } | null }>("/internal/contacts/edit", {
        body: b,
        timeoutMs: 60_000,
      });
      if (out.audit) await audit(pool, c, out.audit.action, null, out.audit.detail, nowSec());
      return c.json(out.result);
    } catch (e) {
      if (e instanceof CoreError && (e.status === 400 || e.status === 404)) return c.json({ error: coreMsg(e, "格式錯誤") }, e.status);
      console.error("通訊錄：core 失敗", e);
      return c.json({ error: "通訊錄暫時無法使用，請稍後再試" }, 502);
    }
  });

  return r;
}
