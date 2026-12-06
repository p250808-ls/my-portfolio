/** 後台「個案」：列表、對話、回覆、已讀、個案資料、記事、標籤、檔案、訊息額度。
 *
 * 移植自舊專案 crm_server.py（/api/cases*、/api/notes、/api/tags、/api/files、/api/quota）與 crm_store.py
 * （visible_owner_ids、can_access、list_cases、case_detail、set_case、set_case_tags、add_note、edit_note、標籤），
 * 規則、上限、錯誤訊息不變。碰 LINE（回覆、已讀、額度）與 Storage（檔案）的動作轉給 core。 */
import { Hono, type Context } from "hono";
import type pg from "pg";
import type { AuthEnv, Staff } from "../auth.js";
import { CoreError, type CoreClient } from "../core.js";
import { nowLocal } from "../appts.js";
import { listStaffAdmin } from "./staff.js";
import { checkElder, closureRoutes } from "./caseClosure.js";

export const DEMO_DENY = "展示帳號：可以試用各項功能，但不會儲存";
export const REPLY_TOKEN_SECS = 50; // 同 core/cases.py（舊系統 REPLY_TOKEN_SECS）
const NO_ACCESS = "找不到個案或沒有權限";
const LIST_LIMIT = 300;
const MSG_LIMIT = 200;

type C = Context<AuthEnv>;
type Db = pg.Pool | pg.PoolClient;

/** 依 Unicode 字元（不是 UTF-16 單位）截斷，同 Python 的 s[:n]。 */
export function cut(s: string, n: number): string {
  const a = [...s];
  return a.length > n ? a.slice(0, n).join("") : s;
}

/** 同 Python json.dumps(v, ensure_ascii=False) 的格式（稽核內容新舊一致）。 */
export function pyDumps(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return `[${v.map(pyDumps).join(", ")}]`;
  if (typeof v === "object")
    return `{${Object.entries(v as Record<string, unknown>)
      .map(([k, x]) => `${JSON.stringify(k)}: ${pyDumps(x)}`)
      .join(", ")}}`;
  return JSON.stringify(v);
}

/** Railway 會把真實來源 IP 放在 X-Real-IP；格式不對就不記（同 law.ts）。 */
function clientIp(c: C): string | null {
  const ip = (c.req.header("x-real-ip") ?? "").trim();
  return /^[0-9a-fA-F:.]{2,45}$/.test(ip) ? ip : null;
}

/** at：指定時間（毫秒，個案計畫用 clock 的時間，新舊比對才能固定時間）；不給用資料庫的 now()。 */
export async function audit(db: Db, c: C, action: string, caseId: number | null = null, detail = "", at?: number): Promise<void> {
  await db.query(
    `INSERT INTO app.audit (staff_id, action, case_id, detail, ip, created_at)
     VALUES ($1, $2, $3, $4, $5, COALESCE(to_timestamp($6::double precision / 1000), now()))`,
    [c.get("staff").id, action, caseId, cut(String(detail), 500), clientIp(c), at ?? null],
  );
}

// ---------------- 權限：管理員看全部；個管師看自己負責的＋今天代理中的人；展示帳號只看虛擬人員 ----------------
export async function delegators(db: Db, staffId: number): Promise<number[]> {
  const r = await db.query<{ id: number }>(
    `SELECT from_staff::int AS id FROM app.delegations
      WHERE to_staff = $1 AND NOT revoked AND starts_on <= $2::date AND ends_on >= $2::date`,
    [staffId, nowLocal().slice(0, 10)], // 台灣的「今天」（同 appts 的 clock，新舊比對可固定日期）
  );
  return r.rows.map((x) => x.id);
}

/** 展示帳號（demo=1）只看得到虛擬個案（x.demo=1）：真實個案就算被誤指派給虛擬人員也看不到（2026-12-01 使用者要求）。
 *  回傳要加進 WHERE 的條件；不是展示帳號時回傳 null。 */
export function demoCaseOnly(s: Staff, col = "x"): string | null {
  return s.demo === 1 ? `${col}.demo = 1` : null;
}

/** null＝全部可見（管理員）。 */
export async function visibleOwnerIds(db: Db, s: Staff): Promise<number[] | null> {
  // 只有展示帳號（demo=1）套展示規則；虛擬個管師（demo=2）照一般個管師（同舊系統 session_staff 的 demo 判斷）
  // 展示帳號選看某位虛擬個管師（viewing）時，照那位個管師：自己負責＋今天代理中的
  if (s.demo === 1 && !s.viewing) {
    const r = await db.query<{ id: number }>("SELECT id::int AS id FROM app.staff WHERE demo > 0");
    return r.rows.map((x) => x.id);
  }
  if (s.role === "admin") return null;
  return [s.id, ...(await delegators(db, s.id))];
}

export async function canAccess(db: Db, s: Staff, caseId: number): Promise<boolean> {
  const r = await db.query<{ owner_id: number | null; demo: number }>(
    "SELECT owner_id::int AS owner_id, demo FROM app.cases WHERE id = $1",
    [caseId],
  );
  const row = r.rows[0];
  if (!row) return false;
  if (s.demo === 1 && row.demo !== 1) return false; // 展示帳號只看虛擬個案
  const ids = await visibleOwnerIds(db, s);
  return ids === null || (row.owner_id !== null && ids.includes(row.owner_id));
}

const isAdmin = (s: Staff) => s.role === "admin" && s.demo !== 1;

function intParam(v: string | undefined, dflt = 0): number | null {
  if (v === undefined || v === "") return dflt;
  return /^-?\d+$/.test(v) ? Number(v) : null;
}

async function tagsFor(db: Db, caseIds: number[]): Promise<Map<number, { id: number; name: string; color: string }[]>> {
  const out = new Map<number, { id: number; name: string; color: string }[]>();
  if (!caseIds.length) return out;
  const r = await db.query<{ case_id: number; id: number; name: string; color: string }>(
    `SELECT ct.case_id::int AS case_id, t.id::int AS id, t.name, t.color
       FROM app.case_tags ct JOIN app.tags t ON t.id = ct.tag_id
      WHERE ct.case_id = ANY($1::bigint[]) ORDER BY t.name COLLATE "C"`,
    [caseIds],
  );
  for (const x of r.rows) {
    if (!out.has(x.case_id)) out.set(x.case_id, []);
    out.get(x.case_id)!.push({ id: x.id, name: x.name, color: x.color });
  }
  return out;
}

class Bad extends Error {}

export function caseRoutes(core: CoreClient, pool: pg.Pool): Hono<AuthEnv> {
  const r = new Hono<AuthEnv>();

  // 展示帳號：可以操作畫面，但任何寫入都不會存（同舊系統的中介層）
  // 只套在本檔的路徑：這個子應用掛在 /api 底下，不能影響 /api/liff、/api/calc 等不用後台登入的 API
  for (const p of ["/cases/*", "/notes/*", "/tags/*"])
    r.use(p, async (c, next) => {
      if (c.req.method === "POST" && c.get("staff").demo === 1) return c.json({ error: DEMO_DENY }, 403);
      await next();
    });

  /** 檢查個案權限；沒有權限回 404 並寫稽核 denied（同舊系統 check_case）。 */
  async function guard(c: C, caseId: number): Promise<Response | null> {
    if (await canAccess(pool, c.get("staff"), caseId)) return null;
    await audit(pool, c, "denied", caseId);
    return c.json({ error: NO_ACCESS }, 404);
  }
  async function jsonBody(c: C): Promise<Record<string, unknown> | null> {
    const b = await c.req.json<unknown>().catch(() => null);
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  }
  function coreError(c: C, e: unknown, fallback: string) {
    if (e instanceof CoreError && [400, 404, 409, 502, 503].includes(e.status)) {
      let msg = fallback;
      try {
        msg = (JSON.parse(e.body) as { detail?: string }).detail ?? msg;
      } catch {
        /* 保留預設訊息 */
      }
      return c.json({ error: msg }, e.status as 400 | 404 | 409 | 502 | 503);
    }
    console.error(fallback, e);
    return c.json({ error: fallback }, 502);
  }

  // ---------------- 列表 ----------------
  r.get("/cases", async (c) => {
    const s = c.get("staff");
    const scope = c.req.query("scope") ?? "mine";
    const status = c.req.query("status") ?? "";
    const tag = intParam(c.req.query("tag"));
    const q = cut((c.req.query("q") ?? "").trim(), 50);
    if (tag === null) return c.json({ error: "格式錯誤" }, 400);
    const ids = await visibleOwnerIds(pool, s);
    const where: string[] = [];
    const args: unknown[] = [];
    const arg = (v: unknown) => {
      args.push(v);
      return `$${args.length}`;
    };
    if (scope === "mine") where.push(`x.owner_id = ${arg(s.id)}`);
    else if (scope === "delegated") {
      const d = await delegators(pool, s.id);
      if (!d.length) return c.json({ cases: [] });
      where.push(`x.owner_id = ANY(${arg(d)}::bigint[])`);
    } else if (scope === "unassigned") {
      if (s.role !== "admin") return c.json({ cases: [] });
      where.push("x.owner_id IS NULL");
    }
    if (ids !== null) where.push(`x.owner_id = ANY(${arg(ids)}::bigint[])`);
    const dq = demoCaseOnly(s);
    if (dq) where.push(dq);
    if (status === "open" || status === "done") where.push(`x.status = ${arg(status)}`);
    // 結案（新系統新增）：「已結案」篩選只看結案的；其他情況不顯示結案個案，除非有未讀訊息（家屬又傳訊息）或正在搜尋
    if (status === "closed") where.push("x.closed_at IS NOT NULL");
    else if (!q) where.push("(x.closed_at IS NULL OR x.unread > 0)");
    if (tag) where.push(`EXISTS (SELECT 1 FROM app.case_tags t WHERE t.case_id = x.id AND t.tag_id = ${arg(tag)})`);
    if (q) {
      // 同舊系統 SQLite LIKE：英文不分大小寫、% 與 _ 照萬用字元，不另設跳脫字元
      const like = arg(`%${q}%`);
      where.push(
        `(x.display_name ILIKE ${like} ESCAPE '' OR x.alias ILIKE ${like} ESCAPE ''
          OR EXISTS (SELECT 1 FROM app.messages m WHERE m.case_id = x.id AND m.text ILIKE ${like} ESCAPE '')
          OR EXISTS (SELECT 1 FROM app.notes n WHERE n.case_id = x.id AND n.body ILIKE ${like} ESCAPE ''))`,
      );
    }
    const rows = (
      await pool.query(
        `SELECT x.id::int AS id, x.display_name, x.alias, x.picture_url, x.status, x.owner_id::int AS owner_id,
                x.followed, x.last_at, x.last_preview, x.unread, s.display_name AS owner_name,
                x.demo, -- 新系統新增：行程對話框對虛擬個案不提供 LINE 通知（2026-11-27）
                x.closed_at, -- 新系統新增：結案（2026-11-28）
                x.line_user_id IS NULL AS no_line -- 新系統新增：未加 LINE（照管名冊匯入，2026-11-29）
           FROM app.cases x LEFT JOIN app.staff s ON s.id = x.owner_id
          ${where.length ? "WHERE " + where.join(" AND ") : ""}
          ORDER BY COALESCE(x.last_at, x.created_at) DESC, x.id
          LIMIT ${arg(LIST_LIMIT)}`,
        args,
      )
    ).rows as { id: number }[];
    const tags = await tagsFor(
      pool,
      rows.map((x) => x.id),
    );
    return c.json({ cases: rows.map((x) => ({ ...x, tags: tags.get(x.id) ?? [] })) });
  });

  // ---------------- 對話 ----------------
  r.get("/cases/:id", async (c) => {
    const id = intParam(c.req.param("id"));
    const before = intParam(c.req.query("before"));
    const poll = intParam(c.req.query("poll"));
    const seenQ = intParam(c.req.query("seen"));
    if (!id || before === null || poll === null || seenQ === null) return c.json({ error: "格式錯誤" }, 400);
    const denied = await guard(c, id);
    if (denied) return denied;
    // 點開對話＝看到了；自動更新只有在分頁位於前景且視窗作用中（seen=1）才算看到
    const viewed = !poll || !!seenQ;
    const x = (
      await pool.query(
        `SELECT x.id::int AS id, x.display_name, x.alias, x.picture_url, x.status, x.owner_id::int AS owner_id,
                x.followed, x.created_at, x.last_at, x.last_preview, x.unread,
                x.plan_base::text AS plan_base, x.demo, -- date 轉文字：pg 會把 date 變成本地午夜的 Date，送出後會差一天
                x.elder_name, x.elder_birth::text AS elder_birth, x.closed_at, x.close_reason, x.close_note, x.reopened_at, -- 結案（新系統新增）
                x.line_user_id IS NULL AS no_line, x.id_mask, to_char(x.roster_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD') AS roster_at, -- 照管名冊（新系統新增）：不送身分證本身；日期用台灣時間
                s.display_name AS owner_name
           FROM app.cases x LEFT JOIN app.staff s ON s.id = x.owner_id WHERE x.id = $1`,
        [id],
      )
    ).rows[0] as Record<string, unknown>; // 不把 LINE userId 送到網頁
    const msgs = (
      await pool.query(
        `SELECT m.id::int AS id, m.direction, m.kind, m.text, m.file_object IS NOT NULL AS has_file, m.file_expired,
                m.delivery, m.created_at, m.read_at, s.display_name AS staff_name
           FROM app.messages m LEFT JOIN app.staff s ON s.id = m.staff_id
          WHERE m.case_id = $1 ${before ? "AND m.id < $3" : ""}
          ORDER BY m.id DESC LIMIT $2`,
        before ? [id, MSG_LIMIT, before] : [id, MSG_LIMIT],
      )
    ).rows.reverse() as { id: number; direction: string; read_at: unknown }[];
    const notes = (
      await pool.query(
        `SELECT n.id::int AS id, n.body, n.created_at, n.updated_at, n.staff_id::int AS staff_id,
                s.display_name AS staff_name
           FROM app.notes n JOIN app.staff s ON s.id = n.staff_id WHERE n.case_id = $1 ORDER BY n.id DESC`,
        [id],
      )
    ).rows;
    x.tags = (await tagsFor(pool, [id])).get(id) ?? [];
    if (viewed) await pool.query("UPDATE app.cases SET unread = 0 WHERE id = $1", [id]);
    if (!before && !poll) await audit(pool, c, "view", id); // 自動更新不重複記稽核
    const win = await pool.query<{ left: number }>(
      `SELECT GREATEST(0, floor(${REPLY_TOKEN_SECS} - extract(epoch FROM now() - created_at)))::int AS left
         FROM app.messages WHERE case_id = $1 AND direction = 'in' AND reply_token IS NOT NULL
          AND id = (SELECT max(id) FROM app.messages WHERE case_id = $1 AND direction = 'in')`,
      [id],
    );
    // 個管師打開對話 → 在個案的 LINE 顯示「已讀」（失敗不影響畫面）
    if (viewed) {
      try {
        const mr = await core.call<{ ids: number[]; read_at: string }>(`/internal/cases/${id}/mark_read`, {
          method: "POST",
          body: {},
          timeoutMs: 10_000,
        });
        const marked = new Set(mr.ids);
        for (const m of msgs) if (marked.has(m.id)) m.read_at = mr.read_at;
      } catch (e) {
        console.info("標為已讀失敗", e instanceof CoreError ? e.status : e);
      }
    }
    return c.json({ case: x, messages: msgs, notes, reply_window: win.rows[0]?.left ?? 0 });
  });

  // ---------------- 個案資料：狀態、備註名稱、負責人（管理員）、標籤 ----------------
  r.post("/cases/:id", async (c) => {
    const id = intParam(c.req.param("id"));
    if (!id) return c.json({ error: "格式錯誤" }, 400);
    const denied = await guard(c, id);
    if (denied) return denied;
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const changes: Record<string, unknown> = {};
    if ("status" in b) changes.status = b.status;
    if ("alias" in b) changes.alias = b.alias;
    // 長者姓名＋出生日期（新系統新增：比對是不是同一位長者）；稽核不記生日本身
    let elder: { elder_name: string; elder_birth: string | null } | null = null;
    if ("elder_name" in b || "elder_birth" in b) {
      const ch = checkElder(b.elder_name, b.elder_birth, nowLocal().slice(0, 10));
      if (typeof ch === "string") return c.json({ error: ch }, 400);
      elder = ch;
    }
    if ("owner_id" in b) {
      if (!isAdmin(c.get("staff"))) return c.json({ error: "只有管理員可以使用" }, 403);
      const o = b.owner_id;
      if (o && !(typeof o === "number" || (typeof o === "string" && /^-?\d+$/.test(o.trim()))))
        return c.json({ error: "格式錯誤" }, 400);
      changes.owner_id = o ? Math.trunc(Number(o)) : null; // 同 Python int()
    }
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const sets: string[] = [];
      const vals: unknown[] = [];
      if ("status" in changes) {
        if (changes.status !== "open" && changes.status !== "done") throw new Bad("狀態不正確");
        vals.push(changes.status);
        sets.push(`status = $${vals.length}`);
      }
      if ("alias" in changes) {
        vals.push(cut(String(changes.alias ?? "").trim(), 30));
        sets.push(`alias = $${vals.length}`);
      }
      if ("owner_id" in changes) {
        if (changes.owner_id !== null) {
          const ok = await db.query<{ staff_demo: number; case_demo: number }>(
            "SELECT s.demo AS staff_demo, x.demo AS case_demo FROM app.staff s, app.cases x WHERE s.id = $1 AND s.active AND x.id = $2",
            [changes.owner_id, id],
          );
          const m = ok.rows[0];
          if (!m) throw new Bad("找不到這位負責人員");
          // 真實個案不能交給虛擬人員、虛擬個案不能交給真實人員（避免真實個案被展示帳號看到；2026-12-01 使用者要求）
          if (m.staff_demo > 0 !== (m.case_demo === 1))
            throw new Bad(m.case_demo === 1 ? "虛擬個案只能指派給虛擬人員" : "真實個案不能指派給虛擬人員");
        }
        vals.push(changes.owner_id);
        sets.push(`owner_id = $${vals.length}`);
      }
      if (elder) {
        vals.push(elder.elder_name, elder.elder_birth);
        sets.push(`elder_name = $${vals.length - 1}`, `elder_birth = $${vals.length}::date`);
        changes.elder_name = elder.elder_name;
        changes.elder_birth = elder.elder_birth ? "（已填）" : "";
      }
      if (sets.length) await db.query(`UPDATE app.cases SET ${sets.join(", ")} WHERE id = ${id}`, vals);
      if ("tag_ids" in b) {
        if (!Array.isArray(b.tag_ids)) throw new Bad("格式錯誤");
        const tagIds = b.tag_ids.map((t) => {
          const n = typeof t === "number" ? t : typeof t === "string" && /^\s*-?\d+\s*$/.test(t) ? Number(t) : NaN;
          if (!Number.isInteger(n)) throw new Bad("格式錯誤");
          return n;
        });
        await db.query("DELETE FROM app.case_tags WHERE case_id = $1", [id]);
        await db.query(
          `INSERT INTO app.case_tags (case_id, tag_id)
           SELECT $1, t.id FROM app.tags t WHERE t.id = ANY($2::bigint[]) ON CONFLICT DO NOTHING`,
          [id, tagIds.slice(0, 30)],
        );
        changes.tag_ids = b.tag_ids;
      }
      await audit(db, c, "update", id, pyDumps(changes));
      await db.query("COMMIT");
    } catch (e) {
      await db.query("ROLLBACK");
      if (e instanceof Bad) return c.json({ error: e.message }, 400);
      throw e;
    } finally {
      db.release();
    }
    return c.json({ ok: true });
  });

  // ---------------- 結案、重新開案、同一位長者、併入舊個案（caseClosure.ts） ----------------
  closureRoutes(r, pool, { guard, jsonBody });

  // ---------------- 記事本 ----------------
  r.post("/cases/:id/notes", async (c) => {
    const id = intParam(c.req.param("id"));
    if (!id) return c.json({ error: "格式錯誤" }, 400);
    const denied = await guard(c, id);
    if (denied) return denied;
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const body = cut(String(b.body ?? "").trim(), 3000);
    if (!body) return c.json({ error: "記事本內容是空的" }, 400);
    const nid = (
      await pool.query<{ id: number }>(
        "INSERT INTO app.notes (case_id, staff_id, body) VALUES ($1, $2, $3) RETURNING id::int AS id",
        [id, c.get("staff").id, body],
      )
    ).rows[0]!.id;
    await audit(pool, c, "add_note", id, `#${nid}`);
    return c.json({ id: nid });
  });

  r.post("/notes/:id", async (c) => {
    const nid = intParam(c.req.param("id"));
    if (!nid) return c.json({ error: "格式錯誤" }, 400);
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const n = (
      await pool.query<{ case_id: number; staff_id: number }>(
        "SELECT case_id::int AS case_id, staff_id::int AS staff_id FROM app.notes WHERE id = $1",
        [nid],
      )
    ).rows[0];
    if (!n) return c.json({ error: "找不到記事" }, 404); // 舊系統 bad()：LookupError → 404
    const denied = await guard(c, n.case_id);
    if (denied) return denied;
    const s = c.get("staff");
    if (n.staff_id !== s.id && s.role !== "admin") return c.json({ error: "只能修改自己寫的記事" }, 403); // PermissionError → 403
    const del = !!b.delete;
    if (del) await pool.query("DELETE FROM app.notes WHERE id = $1", [nid]);
    else {
      const body = cut(String(b.body ?? "").trim(), 3000);
      if (!body) return c.json({ error: "記事本內容是空的" }, 400);
      await pool.query("UPDATE app.notes SET body = $1, updated_at = now() WHERE id = $2", [body, nid]);
    }
    await audit(pool, c, del ? "delete_note" : "edit_note", n.case_id, `#${nid}`);
    return c.json({ ok: true });
  });

  // ---------------- 回覆家屬（經 core 送 LINE） ----------------
  r.post("/cases/:id/reply", async (c) => {
    const id = intParam(c.req.param("id"));
    if (!id) return c.json({ error: "格式錯誤" }, 400);
    const denied = await guard(c, id);
    if (denied) return denied;
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    const text = String(b.text ?? "").trim();
    if (!text || [...text].length > 2000) return c.json({ error: "回覆內容 1～2000 字" }, 400);
    let res: { delivery: string };
    try {
      res = await core.call<{ delivery: string }>(`/internal/cases/${id}/reply`, {
        body: { staff_id: c.get("staff").id, text, allow_push: !!b.allow_push },
        timeoutMs: 30_000,
      });
    } catch (e) {
      return coreError(c, e, "傳送失敗，請稍後再試");
    }
    await audit(pool, c, "reply", id, res.delivery);
    return c.json({ ok: true, delivery: res.delivery });
  });

  // ---------------- 檔案（Storage 經 core 讀出；網頁不直接連 Storage） ----------------
  r.get("/files/:id", async (c) => {
    const mid = intParam(c.req.param("id"));
    if (!mid) return c.json({ error: "找不到檔案" }, 404);
    const m = (
      await pool.query<{ case_id: number; file_object: string | null }>(
        "SELECT case_id::int AS case_id, file_object FROM app.messages WHERE id = $1",
        [mid],
      )
    ).rows[0];
    if (!m?.file_object) return c.json({ error: "找不到檔案" }, 404);
    const denied = await guard(c, m.case_id);
    if (denied) return denied;
    const name = m.file_object.split("/").pop() ?? "file";
    let res: Response;
    try {
      res = await core.raw(`/internal/files?name=${encodeURIComponent(m.file_object)}`, 60_000);
    } catch (e) {
      if (e instanceof CoreError && e.status === 404) return c.json({ error: "找不到檔案" }, 404);
      console.error("讀取檔案失敗", e);
      return c.json({ error: "讀取檔案失敗，請稍後再試" }, 502);
    }
    await audit(pool, c, "view_file", m.case_id, name);
    const inline = /\.(jpg|png|gif)$/i.test(name);
    return new Response(res.body, {
      headers: {
        "content-type": res.headers.get("content-type") ?? "application/octet-stream",
        "cache-control": "no-store", // 同舊系統：所有 /api 回應都不快取
        "content-disposition": `${inline ? "inline" : "attachment"}; filename="${name}"`,
        "x-content-type-options": "nosniff",
      },
    });
  });

  // ---------------- 本月 LINE 訊息額度 ----------------
  r.get("/quota", async (c) => {
    try {
      return c.json(await core.call("/internal/line/quota", { timeoutMs: 15_000 }));
    } catch {
      return c.json({ available: false });
    }
  });

  // ---------------- 標籤 ----------------
  r.get("/tags", async (c) => {
    // 展示帳號：只列虛擬個案用到的標籤，數量也只算虛擬個案
    const demo = c.get("staff").demo === 1;
    const rows = await pool.query(
      demo
        ? `SELECT t.id::int AS id, t.name, t.color, COUNT(ct.case_id)::int AS n
             FROM app.tags t JOIN app.case_tags ct ON ct.tag_id = t.id JOIN app.cases x ON x.id = ct.case_id AND x.demo = 1
            GROUP BY t.id ORDER BY t.name COLLATE "C"`
        : `SELECT t.id::int AS id, t.name, t.color, COUNT(ct.case_id)::int AS n
             FROM app.tags t LEFT JOIN app.case_tags ct ON ct.tag_id = t.id GROUP BY t.id ORDER BY t.name COLLATE "C"`,
    );
    return c.json({ tags: rows.rows });
  });

  r.post("/tags", async (c) => {
    if (!isAdmin(c.get("staff"))) return c.json({ error: "只有管理員可以使用" }, 403);
    const b = await jsonBody(c);
    if (!b) return c.json({ error: "格式錯誤" }, 400);
    if (b.delete) {
      const tid = Number(b.delete);
      if (!Number.isInteger(tid)) return c.json({ error: "格式錯誤" }, 400);
      await pool.query("DELETE FROM app.case_tags WHERE tag_id = $1", [tid]);
      await pool.query("DELETE FROM app.tags WHERE id = $1", [tid]);
      await audit(pool, c, "delete_tag", null, String(b.delete));
      return c.json({ ok: true });
    }
    const name = cut(String(b.name ?? "").trim(), 20);
    const color = String(b.color || "#0B7A5C");
    if (!name) return c.json({ error: "請輸入標籤名稱" }, 400);
    if (!/^#[0-9a-fA-F]{6}$/.test(color)) return c.json({ error: "顏色格式不正確" }, 400);
    // 先確認沒有同名再新增：用 ON CONFLICT 的話，重複時也會用掉一個序號，之後的 id 會和舊系統錯開
    const ins = await pool.query<{ id: number }>(
      `INSERT INTO app.tags (name, color) SELECT $1, $2
        WHERE NOT EXISTS (SELECT 1 FROM app.tags WHERE name = $1) RETURNING id::int AS id`,
      [name, color],
    );
    if (!ins.rowCount) return c.json({ error: "標籤已存在" }, 400);
    await audit(pool, c, "create_tag", null, String(b.name ?? "None"));
    return c.json({ id: ins.rows[0]!.id });
  });

  // ---------------- 人員（指派負責人用） ----------------
  r.get("/staff", async (c) => {
    const s = c.get("staff");
    let rows = (
      await pool.query<{ id: number; display_name: string; role: string; active: boolean; demo: number }>(
        "SELECT id::int AS id, display_name, role, active, demo FROM app.staff ORDER BY role, id",
      )
    ).rows;
    if (s.demo === 1) rows = rows.filter((x) => x.demo); // 展示帳號只看得到虛擬人員
    if (s.role !== "admin")
      return c.json({ staff: rows.filter((x) => x.active).map(({ id, display_name, role }) => ({ id, display_name, role })) });
    // 管理員：人員管理要的完整欄位（同舊系統 list_staff；⑦）
    return c.json({ staff: await listStaffAdmin(pool) });
  });

  return r;
}
