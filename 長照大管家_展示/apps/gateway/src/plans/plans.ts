/** 個案計畫（文書，自動存檔）：移植自舊專案 crm_store.py 的 list_plans、get_plan、create_plan、_snapshot、save_plan、
 * list_revisions、get_revision、restore_revision、delete_plan，常數與規則不變。
 *
 * 時間一律用 appts.ts 的 clock（正式環境就是現在；新舊比對時可固定），存到秒（同舊系統 isoformat(timespec="seconds")）。 */
import { AppError } from "../errors.js";
import type pg from "pg";
import { clock } from "../appts.js";
import type { Staff } from "../auth.js";
import { cut, visibleOwnerIds } from "../routes/cases.js";
import { cleanHtml, pyStrip, pyText } from "./clean.js";

type Db = pg.Pool | pg.PoolClient;
export type Row = Record<string, unknown>;

export const PLAN_MAX = 300_000; // 一份計畫最多 30 萬字元（HTML）
export const PLAN_SNAPSHOT_EVERY_MS = 10 * 60_000;
export const PLAN_KEEP_REVISIONS = 200;
export const PLAN_AUDIT_EVERY_MS = 30 * 60_000; // 查看／編輯的稽核：同一人同一份 30 分鐘內只記一次

const TW = "'Asia/Taipei'";
const iso = (col: string) => `to_char(${col} AT TIME ZONE ${TW}, 'YYYY-MM-DD"T"HH24:MI:SS')`;
/** 現在（毫秒，去掉不足一秒的部分）。 */
export const nowSec = () => Math.floor(clock.now() / 1000) * 1000;
const TS = (n: number) => `to_timestamp($${n}::double precision / 1000)`;

/** 字元數（code point，同 Python len）。 */
export const pyLen = (s: string) => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

export class PlanError extends AppError {
  constructor(msg: string, status: 400 | 404) {
    super(msg, status);
  }
}
export class PlanConflict extends Error {
  constructor(readonly current: Row) {
    super("這份計畫已被其他人修改");
  }
}

const PLAN_COLS = `p.id::int AS id, p.case_id::int AS case_id, p.title, p.body, p.version, p.deleted::int AS deleted,
  p.created_by::int AS created_by, p.updated_by::int AS updated_by, ${iso("p.created_at")} AS created_at, ${iso("p.updated_at")} AS updated_at`;

export async function listPlans(db: Db, s: Staff, caseId: number | null, q: string): Promise<Row[]> {
  const ids = await visibleOwnerIds(db, s);
  const where = ["NOT p.deleted"];
  const args: unknown[] = [];
  if (ids !== null) {
    args.push(ids);
    where.push(`x.owner_id = ANY($${args.length}::bigint[])`);
  }
  if (s.demo === 1) where.push("x.demo = 1"); // 展示帳號只看虛擬個案
  if (caseId) {
    args.push(caseId);
    where.push(`p.case_id = $${args.length}`);
  }
  if (q) {
    // 同舊系統 SQLite LIKE：英文不分大小寫、% 與 _ 照萬用字元
    args.push(`%${q}%`);
    const l = `$${args.length}`;
    where.push(`(p.title ILIKE ${l} ESCAPE '' OR x.display_name ILIKE ${l} ESCAPE '' OR x.alias ILIKE ${l} ESCAPE '')`);
  }
  const r = await db.query(
    `SELECT p.id::int AS id, p.case_id::int AS case_id, p.title, p.version, ${iso("p.updated_at")} AS updated_at,
            ${iso("p.created_at")} AS created_at, length(p.body) AS size,
            x.display_name AS case_name, x.alias AS case_alias, s.display_name AS updated_by_name
       FROM app.plans p JOIN app.cases x ON x.id = p.case_id LEFT JOIN app.staff s ON s.id = p.updated_by
      WHERE ${where.join(" AND ")} ORDER BY p.updated_at DESC, p.id LIMIT 500`,
    args,
  );
  return r.rows;
}

export async function getPlan(db: Db, id: number): Promise<Row | null> {
  const r = await db.query(
    `SELECT ${PLAN_COLS}, x.display_name AS case_name, x.alias AS case_alias, s.display_name AS updated_by_name
       FROM app.plans p JOIN app.cases x ON x.id = p.case_id LEFT JOIN app.staff s ON s.id = p.updated_by
      WHERE p.id = $1 AND NOT p.deleted`,
    [id],
  );
  return r.rows[0] ?? null;
}

export async function createPlan(db: Db, caseId: number, staffId: number, title: unknown): Promise<number> {
  const now = nowSec();
  const today = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
  const t = cut(pyStrip(pyText(title)), 80) || `個案計畫 ${today}`;
  if (!(await db.query("SELECT 1 FROM app.cases WHERE id = $1", [caseId])).rowCount) throw new PlanError("找不到個案", 404);
  const r = await db.query<{ id: number }>(
    `INSERT INTO app.plans (case_id, title, created_by, updated_by, created_at, updated_at)
     VALUES ($1, $2, $3, $3, ${TS(4)}, ${TS(4)}) RETURNING id::int AS id`,
    [caseId, t, staffId, now],
  );
  return r.rows[0]!.id;
}

interface Locked {
  id: number;
  title: string;
  body: string;
  version: number;
  updated_by: number | null;
  updated_at: string;
}

/** 把「修改前」的內容存成一個版本：距離上一個版本超過 10 分鐘才存（force 一定存）；空白內容不存（force 例外）。 */
async function snapshot(c: pg.PoolClient, plan: Locked, staffId: number, force = false): Promise<void> {
  const now = nowSec();
  const last = await c.query<{ at: number }>(
    "SELECT (extract(epoch FROM created_at) * 1000)::float8 AS at FROM app.plan_revisions WHERE plan_id = $1 ORDER BY id DESC LIMIT 1",
    [plan.id],
  );
  if (!force && last.rows[0] && clock.now() - last.rows[0].at < PLAN_SNAPSHOT_EVERY_MS) return;
  if (!plan.body && !force) return;
  await c.query(`INSERT INTO app.plan_revisions (plan_id, title, body, staff_id, created_at) VALUES ($1, $2, $3, $4, ${TS(5)})`, [
    plan.id,
    plan.title,
    plan.body,
    staffId,
    now,
  ]);
  await c.query(
    `DELETE FROM app.plan_revisions WHERE plan_id = $1
        AND id NOT IN (SELECT id FROM app.plan_revisions WHERE plan_id = $1 ORDER BY id DESC LIMIT $2)`,
    [plan.id, PLAN_KEEP_REVISIONS],
  );
}

async function lockPlan(c: pg.PoolClient, id: number): Promise<Locked | null> {
  const r = await c.query<Locked>(
    `SELECT id::int AS id, title, body, version, updated_by::int AS updated_by, ${iso("updated_at")} AS updated_at
       FROM app.plans WHERE id = $1 AND NOT deleted FOR UPDATE`,
    [id],
  );
  return r.rows[0] ?? null;
}

async function tx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const v = await fn(c);
    await c.query("COMMIT");
    return v;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/** 存檔。baseVersion 是編輯者打開時的版本；伺服器已經是更新的版本（別人改過）就丟 PlanConflict。 */
export async function savePlan(
  pool: pg.Pool,
  id: number,
  staffId: number,
  title: unknown,
  rawBody: unknown,
  baseVersion: number,
  snapshotFirst: boolean,
): Promise<{ version: number; updated_at: string }> {
  const body = cleanHtml(rawBody);
  if (pyLen(body) > PLAN_MAX) throw new PlanError("內容太長，請拆成兩份計畫", 400);
  const t = cut(pyStrip(pyText(title)), 80) || "個案計畫";
  return tx(pool, async (c) => {
    const r = await lockPlan(c, id);
    if (!r) throw new PlanError("找不到這份計畫", 404);
    if (baseVersion !== r.version) {
      // 同一個人剛剛自己存過、內容也一樣（例如關頁籤時補送）→ 不算衝突
      if (r.updated_by === staffId && r.body === body && r.title === t) return { version: r.version, updated_at: r.updated_at };
      throw new PlanConflict(r as unknown as Row);
    }
    if (r.body === body && r.title === t) return { version: r.version, updated_at: r.updated_at };
    await snapshot(c, r, staffId, snapshotFirst); // 衝突後選「用我的覆蓋」：對方的內容一定先留成版本
    const now = nowSec();
    const u = await c.query<{ updated_at: string }>(
      `UPDATE app.plans SET title = $1, body = $2, version = version + 1, updated_by = $3, updated_at = ${TS(4)}
        WHERE id = $5 RETURNING ${iso("updated_at")} AS updated_at`,
      [t, body, staffId, now, id],
    );
    return { version: r.version + 1, updated_at: u.rows[0]!.updated_at };
  });
}

export async function listRevisions(db: Db, planId: number): Promise<Row[]> {
  const r = await db.query(
    `SELECT v.id::int AS id, v.title, ${iso("v.created_at")} AS created_at, length(v.body) AS size, s.display_name AS staff_name
       FROM app.plan_revisions v LEFT JOIN app.staff s ON s.id = v.staff_id WHERE v.plan_id = $1 ORDER BY v.id DESC`,
    [planId],
  );
  return r.rows;
}

export async function getRevision(db: Db, planId: number, revId: number): Promise<Row | null> {
  const r = await db.query(
    `SELECT id::int AS id, plan_id::int AS plan_id, title, body, staff_id::int AS staff_id, ${iso("created_at")} AS created_at
       FROM app.plan_revisions WHERE id = $1 AND plan_id = $2`,
    [revId, planId],
  );
  return r.rows[0] ?? null;
}

/** 還原到某個版本；還原前的內容也先存成一個版本，還原錯了可以再還原回來。 */
export async function restoreRevision(pool: pg.Pool, planId: number, revId: number, staffId: number): Promise<Row | null> {
  const rev = await getRevision(pool, planId, revId);
  if (!rev) throw new PlanError("找不到這個版本", 404);
  await tx(pool, async (c) => {
    const r = await lockPlan(c, planId);
    if (!r) throw new PlanError("找不到這份計畫", 404);
    await snapshot(c, r, staffId, true);
    await c.query(
      `UPDATE app.plans SET title = $1, body = $2, version = version + 1, updated_by = $3, updated_at = ${TS(4)} WHERE id = $5`,
      [rev.title, rev.body, staffId, nowSec(), planId],
    );
  });
  return getPlan(pool, planId);
}

/** 刪除＝隱藏（資料仍保留在資料庫，必要時可由管理員救回）。 */
export async function deletePlan(pool: pg.Pool, planId: number, staffId: number): Promise<void> {
  await tx(pool, async (c) => {
    const r = await lockPlan(c, planId);
    if (!r) throw new PlanError("找不到這份計畫", 404);
    await snapshot(c, r, staffId, true);
    await c.query(`UPDATE app.plans SET deleted = true, updated_by = $1, updated_at = ${TS(2)} WHERE id = $3`, [staffId, nowSec(), planId]);
  });
}
