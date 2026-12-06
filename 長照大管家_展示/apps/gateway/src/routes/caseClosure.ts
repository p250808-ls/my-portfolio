/** 個案結案、重新開案、長者本人比對、併入舊個案（2026-11-28 使用者要求；新系統新增，舊系統沒有）。
 *
 * - 個案（app.cases）＝一個 LINE 帳號。長者本人用「姓名＋出生日期」比對是不是同一位。
 * - 結案：不再列入工作（電訪、家訪、照顧計畫、AA02、預警、今日待辦、推播）；資料一律保留，訊息不受保存期限刪除。
 * - 重新開案：沿用同一筆個案，工作期限從重開日起算（work.ts 只拿重開日之後的電訪、家訪算期限）；上次計畫生效日改成重開日。
 * - 併入舊個案：換了家屬的 LINE 帳號時，把新帳號這筆的資料搬進舊個案，舊個案改用新 LINE 帳號聯絡；
 *   舊的 LINE 帳號留在原本這筆（已結案），之後再傳訊息也收得到。
 * - 舊個案可以是「未加 LINE」的個案（照管名冊匯入）：家屬後來加了 LINE，用同樣的方式接上；這筆就沒有 LINE 帳號了。
 * - 每次開案、結案記在 app.case_episodes；動作都記稽核，對話裡插一則系統訊息。 */
import type { Context, Hono } from "hono";
import type pg from "pg";
import type { AuthEnv } from "../auth.js";
import { nowLocal } from "../appts.js";
import { audit, canAccess, cut, pyDumps } from "./cases.js";

type C = Context<AuthEnv>;
type Db = pg.Pool | pg.PoolClient;

export const CLOSE_REASONS: Record<string, string> = { death: "死亡", hospital: "住院", moved: "遷出", other: "其他" };
const TW = "'Asia/Taipei'";
const ts = (col: string) => `to_char(${col} AT TIME ZONE ${TW}, 'YYYY-MM-DD HH24:MI')`;
/** 併入時要搬到舊個案的資料（稽核紀錄不搬，保留當時的記錄） */
const MOVE_TABLES = ["messages", "notes", "appointments", "calls", "flows", "memos", "plans", "work_snooze", "todos"];

/** 長者姓名、出生日期（YYYY-MM-DD，可以空白）。格式不對回錯誤訊息。 */
export function checkElder(name: unknown, birth: unknown, today: string): { elder_name: string; elder_birth: string | null } | string {
  const elder_name = cut(String(name ?? "").replace(/\s+/g, " ").trim(), 30);
  const b = String(birth ?? "").trim();
  if (!b) return { elder_name, elder_birth: null };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(b);
  const d = m ? new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!)) : null;
  if (!m || !d || d.getUTCMonth() !== +m[2]! - 1 || d.getUTCDate() !== +m[3]!) return "出生日期格式不正確";
  if (b < "1900-01-01" || b > today) return "出生日期不合理";
  return { elder_name, elder_birth: b };
}

/** 這個月份（YYYY-MM）個案是不是開案中（逾期紀錄只算開案期間的月份）。沒有歷程的個案一律算開案中。 */
export function openInMonth(episodes: { opened_at: string; closed_at: string | null }[], month: string): boolean {
  if (!episodes.length) return true;
  return episodes.some((e) => e.opened_at.slice(0, 7) <= month && (!e.closed_at || e.closed_at.slice(0, 7) >= month));
}

/** 每位個案的開結案歷程（台灣時間「YYYY-MM-DD HH:MM」）。 */
export async function episodesOf(db: Db, caseIds: number[]): Promise<Map<number, { opened_at: string; closed_at: string | null }[]>> {
  const out = new Map<number, { opened_at: string; closed_at: string | null }[]>();
  if (!caseIds.length) return out;
  const r = await db.query(
    `SELECT case_id::int AS case_id, ${ts("opened_at")} AS opened_at, ${ts("closed_at")} AS closed_at
       FROM app.case_episodes WHERE case_id = ANY($1::bigint[]) ORDER BY case_id, id`,
    [caseIds],
  );
  for (const x of r.rows) {
    if (!out.has(x.case_id)) out.set(x.case_id, []);
    out.get(x.case_id)!.push({ opened_at: x.opened_at, closed_at: x.closed_at });
  }
  return out;
}

class Bad extends Error {}

export async function sysMsg(db: Db, caseId: number, text: string): Promise<void> {
  await db.query("INSERT INTO app.messages (case_id, direction, kind, text) VALUES ($1, 'system', 'event', $2)", [caseId, text]);
}

/** 結案（在交易裡呼叫；虛擬資料的每日模擬也用，demo_daily.ts）。 */
export async function closeCase(db: Db, caseId: number, staffId: number, reason: string, note: string): Promise<void> {
  await db.query("UPDATE app.cases SET closed_at = now(), close_reason = $2, close_note = $3 WHERE id = $1", [caseId, reason, note]);
  const u = await db.query(
    `UPDATE app.case_episodes SET closed_at = now(), closed_by = $2, close_reason = $3, close_note = $4
      WHERE id = (SELECT max(id) FROM app.case_episodes WHERE case_id = $1 AND closed_at IS NULL)`,
    [caseId, staffId, reason, note],
  );
  if (!u.rowCount)
    // 這個功能上線後才加入的個案沒有第 1 次開案的紀錄：補一筆（開案＝加入日）
    await db.query(
      `INSERT INTO app.case_episodes (case_id, opened_at, closed_at, closed_by, close_reason, close_note)
       SELECT id, COALESCE(reopened_at, created_at), now(), $2, $3, $4 FROM app.cases WHERE id = $1`,
      [caseId, staffId, reason, note],
    );
}

/** 重新開案（在交易裡呼叫）。回傳這是第幾次開案。 */
async function reopenCase(db: pg.PoolClient, caseId: number, staffId: number, today: string): Promise<number> {
  await db.query(
    `UPDATE app.cases SET closed_at = NULL, close_reason = NULL, close_note = '', reopened_at = now(), plan_base = $2::date
      WHERE id = $1`,
    [caseId, today],
  );
  await db.query("INSERT INTO app.case_episodes (case_id, opened_at, opened_by) VALUES ($1, now(), $2)", [caseId, staffId]);
  return (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM app.case_episodes WHERE case_id = $1", [caseId])).rows[0]!.n;
}

export function closureRoutes(
  r: Hono<AuthEnv>,
  pool: pg.Pool,
  h: { guard: (c: C, caseId: number) => Promise<Response | null>; jsonBody: (c: C) => Promise<Record<string, unknown> | null> },
): void {
  const idOf = (c: C) => (/^\d+$/.test(c.req.param("id") ?? "") ? Number(c.req.param("id")) : 0);

  async function tx<T>(fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const out = await fn(db);
      await db.query("COMMIT");
      return out;
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    } finally {
      db.release();
    }
  }
  const fail = (c: C, e: unknown) => {
    if (e instanceof Bad) return c.json({ error: e.message }, 400);
    throw e;
  };

  // 開結案歷程、同一位長者的其他個案、未來的行程筆數（結案前提醒）
  r.get("/cases/:id/profile", async (c) => {
    const id = idOf(c);
    if (!id) return c.json({ error: "格式錯誤" }, 400);
    const denied = await h.guard(c, id);
    if (denied) return denied;
    const x = (
      await pool.query(
        `SELECT elder_name, elder_birth::text AS elder_birth, ${ts("created_at")} AS created_at FROM app.cases WHERE id = $1`,
        [id],
      )
    ).rows[0];
    const eps = (
      await pool.query(
        `SELECT ${ts("e.opened_at")} AS opened_at, ${ts("e.closed_at")} AS closed_at, e.close_reason, e.close_note,
                so.display_name AS opened_by, sc.display_name AS closed_by
           FROM app.case_episodes e LEFT JOIN app.staff so ON so.id = e.opened_by LEFT JOIN app.staff sc ON sc.id = e.closed_by
          WHERE e.case_id = $1 ORDER BY e.id`,
        [id],
      )
    ).rows;
    const episodes = eps.length ? eps : [{ opened_at: x.created_at, closed_at: null, close_reason: null, close_note: "", opened_by: null, closed_by: null }];
    let matches: Record<string, unknown>[] = [];
    if (x.elder_name && x.elder_birth) {
      const rows = (
        await pool.query(
          `SELECT x.id::int AS id, x.alias, x.display_name, ${ts("x.closed_at")} AS closed_at, x.close_reason,
                  s.display_name AS owner_name
             FROM app.cases x LEFT JOIN app.staff s ON s.id = x.owner_id
            WHERE x.id <> $1 AND lower(x.elder_name) = lower($2) AND x.elder_birth = $3::date
              AND NOT EXISTS (SELECT 1 FROM app.staff t WHERE t.line_case_id = x.id)
            ORDER BY x.id`,
          [id, x.elder_name, x.elder_birth],
        )
      ).rows;
      const s = c.get("staff");
      matches = [];
      for (const m of rows) {
        const ok = await canAccess(pool, s, m.id);
        // 沒有權限的只告訴有這筆、誰負責，不給名稱與連結
        matches.push(ok ? { ...m, access: true } : { id: m.id, closed_at: m.closed_at, owner_name: m.owner_name, access: false });
      }
    }
    const fut = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.appointments WHERE case_id = $1 AND status IN ('requested', 'confirmed') AND starts_at >= now()`,
      [id],
    );
    return c.json({ episodes, matches, future_appts: fut.rows[0]!.n });
  });

  r.post("/cases/:id/close", async (c) => {
    const id = idOf(c);
    if (!id) return c.json({ error: "格式錯誤" }, 400);
    const denied = await h.guard(c, id);
    if (denied) return denied;
    const b = await h.jsonBody(c);
    const reason = String(b?.reason ?? "");
    if (!CLOSE_REASONS[reason]) return c.json({ error: "請選擇結案原因" }, 400);
    const note = cut(String(b?.note ?? "").trim(), 200);
    const s = c.get("staff");
    try {
      await tx(async (db) => {
        const cur = (await db.query("SELECT closed_at FROM app.cases WHERE id = $1 FOR UPDATE", [id])).rows[0];
        if (cur?.closed_at) throw new Bad("這位個案已經結案");
        if ((await db.query("SELECT 1 FROM app.staff WHERE line_case_id = $1", [id])).rowCount) throw new Bad("這是個管師綁定的 LINE 帳號，不能結案");
        await closeCase(db, id, s.id, reason, note);
        await sysMsg(db, id, `結案：${CLOSE_REASONS[reason]}${note ? `（${note}）` : ""}・${s.display_name}`);
        await audit(db, c, "close_case", id, pyDumps({ reason, note }));
      });
    } catch (e) {
      return fail(c, e);
    }
    return c.json({ ok: true });
  });

  r.post("/cases/:id/reopen", async (c) => {
    const id = idOf(c);
    if (!id) return c.json({ error: "格式錯誤" }, 400);
    const denied = await h.guard(c, id);
    if (denied) return denied;
    const s = c.get("staff");
    try {
      await tx(async (db) => {
        const cur = (await db.query("SELECT closed_at, plan_base::text AS plan_base FROM app.cases WHERE id = $1 FOR UPDATE", [id])).rows[0];
        if (!cur?.closed_at) throw new Bad("這位個案沒有結案");
        const n = await reopenCase(db, id, s.id, nowLocal().slice(0, 10));
        await sysMsg(db, id, `重新開案（第 ${n} 次）・${s.display_name}`);
        await audit(db, c, "reopen_case", id, pyDumps({ n, old_plan_base: cur.plan_base }));
      });
    } catch (e) {
      return fail(c, e);
    }
    return c.json({ ok: true });
  });

  // 併入舊個案：這筆（新 LINE 帳號）的資料搬進 target（同一位長者的舊個案），target 改用這個 LINE 帳號
  r.post("/cases/:id/merge", async (c) => {
    const id = idOf(c);
    const b = await h.jsonBody(c);
    const target = typeof b?.target_id === "number" ? b.target_id : /^\d+$/.test(String(b?.target_id ?? "")) ? Number(b!.target_id) : 0;
    if (!id || !target) return c.json({ error: "格式錯誤" }, 400);
    if (id === target) return c.json({ error: "不能併入自己" }, 400);
    for (const cid of [id, target]) {
      const denied = await h.guard(c, cid);
      if (denied) return denied;
    }
    const s = c.get("staff");
    let result = {};
    try {
      result = await tx(async (db) => {
        const rows = (
          await db.query(
            `SELECT id::int AS id, line_user_id, display_name, picture_url, followed, alias, owner_id::int AS owner_id, demo,
                    closed_at, elder_name, elder_birth::text AS elder_birth, unread, last_at, last_preview,
                    id_enc, id_hash, id_mask
               FROM app.cases WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE`,
            [[id, target]],
          )
        ).rows;
        const src = rows.find((x) => x.id === id);
        const dst = rows.find((x) => x.id === target);
        if (!src || !dst) throw new Bad("找不到個案");
        if (src.closed_at) throw new Bad("這位個案已經結案，請從舊個案那邊處理");
        if (src.demo !== dst.demo) throw new Bad("虛擬個案不能和真實個案合併");
        if ((await db.query("SELECT 1 FROM app.staff WHERE line_case_id = ANY($1::bigint[])", [[id, target]])).rowCount)
          throw new Bad("個管師綁定的 LINE 帳號不能合併");
        if (!src.elder_birth || src.elder_name.toLowerCase() !== dst.elder_name.toLowerCase() || src.elder_birth !== dst.elder_birth)
          throw new Bad("長者姓名或出生日期不一致，不能合併");
        // 1. 資料搬到舊個案
        const moved: Record<string, number> = {};
        for (const t of MOVE_TABLES) {
          const u = await db.query(`UPDATE app.${t} SET case_id = $2 WHERE case_id = $1`, [id, target]);
          if (u.rowCount) moved[t] = u.rowCount;
        }
        await db.query(
          `INSERT INTO app.case_tags (case_id, tag_id) SELECT $2, tag_id FROM app.case_tags WHERE case_id = $1 ON CONFLICT DO NOTHING`,
          [id, target],
        );
        await db.query("DELETE FROM app.case_tags WHERE case_id = $1", [id]);
        // 2. 兩筆交換 LINE 帳號：舊個案改用新帳號；舊帳號留在這筆
        await db.query("UPDATE app.cases SET line_user_id = $2 WHERE id = $1", [id, `merging:${id}`]);
        await db.query(
          `UPDATE app.cases SET line_user_id = $2, display_name = $3, picture_url = $4, followed = $5,
                  owner_id = COALESCE(owner_id, $6), unread = unread + $7,
                  last_at = GREATEST(last_at, $8), last_preview = CASE WHEN $8::timestamptz > last_at OR last_at IS NULL THEN $9 ELSE last_preview END
            WHERE id = $1`,
          [target, src.line_user_id, src.display_name, src.picture_url, src.followed, src.owner_id, src.unread, src.last_at, src.last_preview],
        );
        await db.query(
          `UPDATE app.cases SET line_user_id = $2, display_name = $3, picture_url = $4, followed = $5, unread = 0, last_preview = '',
                  owner_id = COALESCE($6, owner_id)
            WHERE id = $1`,
          [id, dst.line_user_id, dst.display_name, dst.picture_url, dst.followed, dst.owner_id],
        );
        // 身分證（照管名冊）：舊個案沒有、這筆有的話移過去（同一位長者只留一份）
        if (!dst.id_hash && src.id_hash) {
          await db.query("UPDATE app.cases SET id_enc = $2, id_hash = $3, id_mask = $4 WHERE id = $1", [target, src.id_enc, src.id_hash, src.id_mask]);
          await db.query("UPDATE app.cases SET id_enc = NULL, id_hash = NULL, id_mask = '' WHERE id = $1", [id]);
        }
        // 3. 舊個案若已結案就重新開案；這筆（留著舊 LINE 帳號）結案
        let reopened = 0;
        if (dst.closed_at) {
          reopened = await reopenCase(db, target, s.id, nowLocal().slice(0, 10));
          await sysMsg(db, target, `重新開案（第 ${reopened} 次）・${s.display_name}`);
        }
        const srcName = src.alias || src.display_name || `#${id}`;
        await sysMsg(db, target, `合併：「${srcName}」的 LINE 帳號與對話併入這位個案，之後用這個 LINE 帳號聯絡・${s.display_name}`);
        if (dst.line_user_id) {
          await closeCase(db, id, s.id, "other", `已併入個案 #${target}（這筆留著原本的 LINE 帳號）`);
          await sysMsg(db, id, `已併入個案 #${target}；這筆留著原本的 LINE 帳號，之後若再傳訊息會出現在這裡・${s.display_name}`);
        } else {
          // 舊個案原本未加 LINE：LINE 帳號整個移過去，這筆不再有 LINE 帳號
          await closeCase(db, id, s.id, "other", `已併入個案 #${target}（LINE 帳號一併移過去）`);
          await sysMsg(db, id, `已併入個案 #${target}，LINE 帳號一併移過去・${s.display_name}`);
        }
        await audit(db, c, "merge_case", target, pyDumps({ from: id, moved, reopened }));
        await audit(db, c, "merge_case", id, pyDumps({ into: target }));
        return { target_id: target, moved, reopened };
      });
    } catch (e) {
      return fail(c, e);
    }
    return c.json({ ok: true, ...result });
  });
}
