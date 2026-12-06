/** 照管名冊：比對、匯入、匯出（2026-11-29 使用者要求；新系統新增，舊系統沒有；只有管理員）。
 *
 * - 名冊：政府照管系統匯出的 Excel，欄位「姓名、主責個管師、出生日期（民國 057/03/11）、身分證字號」。
 * - 讀檔與資料清理、身分證字號加密在 core（core/roster.py）；這裡做比對、套用、權限、稽核。
 *   gateway 和網頁都拿不到身分證明文：比對用雜湊（id_hash），畫面用遮蔽字（id_mask），只有匯出的 Excel 在 core 解開。
 * - 比對：先用身分證字號找，找不到再用「長者姓名＋出生日期」找；有不同以名冊為準。
 * - 匯入：管理員勾選要套用的列才寫入。名冊有、平台沒有的長者：對應到現有個案（補長者資料），或建成「未加 LINE」的個案。
 *   平台有、名冊沒有的只列出來，不自動結案。
 * - 不比對虛擬個案、個管師綁定的 LINE 帳號。 */
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type pg from "pg";
import type { AuthEnv, Staff } from "../auth.js";
import { CoreError, type CoreClient } from "../core.js";
import { nowLocal } from "../appts.js";
import { audit, pyDumps } from "./cases.js";

type C = Context<AuthEnv>;

export const ROSTER_MAX_BYTES = 10_000_000;
const ADMIN_ONLY = "只有管理員可以使用";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** core 清理後的一列（含雜湊、密文：只在 gateway 內使用，不送到網頁）。 */
export type CleanRow = {
  row: number;
  name: string;
  owner_text: string;
  owner_id: number | null;
  birth: string | null;
  id_hash: string | null;
  id_enc: string | null;
  id_mask: string;
  errors: string[];
  warnings: string[];
};
export type Parsed = { columns: Record<string, string>; missing: string[]; rows: CleanRow[]; summary: Record<string, number> };

export type CaseRow = {
  id: number;
  display_name: string;
  alias: string;
  elder_name: string;
  elder_birth: string | null;
  owner_id: number | null;
  owner_name: string | null;
  id_hash: string | null;
  id_mask: string;
  closed: boolean;
  no_line: boolean;
};

export type Diff = { field: "name" | "birth" | "owner" | "id"; label: string; from: string; to: string };
export type CaseRef = { id: number; label: string; closed: boolean; no_line: boolean; owner_name: string | null };
export type Item = {
  row: number;
  name: string;
  owner_text: string;
  birth: string; // 民國
  id_mask: string;
  errors: string[];
  warnings: string[];
  status: "same" | "diff" | "new" | "ambiguous" | "problem";
  how: "id" | "name_birth" | null; // 用什麼對應到的
  note: string;
  case: CaseRef | null;
  diffs: Diff[];
  suggestions: CaseRef[];
  default_action: "update" | "create" | "link" | null;
  default_case: number | null;
};
export type Compare = {
  items: Item[];
  platform_only: (CaseRef & { elder_name: string; birth: string; id_mask: string })[];
  counts: Record<Item["status"] | "platform_only", number>;
};

/** 比對用的姓名：全形轉半形、去掉所有空白、英文不分大小寫（同 core 的 name_key）。 */
export const nameKey = (s: string | null | undefined) => (s ?? "").normalize("NFKC").replace(/\s/g, "").toLowerCase();

/** YYYY-MM-DD → 民國 057/03/11。 */
export function roc(iso: string | null | undefined): string {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return `${String(y! - 1911).padStart(3, "0")}/${String(m).padStart(2, "0")}/${String(d).padStart(2, "0")}`;
}

const label = (x: Pick<CaseRow, "id" | "alias" | "display_name" | "elder_name">) => x.alias || x.elder_name || x.display_name || `#${x.id}`;
const ref = (x: CaseRow): CaseRef => ({ id: x.id, label: label(x), closed: x.closed, no_line: x.no_line, owner_name: x.owner_name });

/** 名冊和平台個案比對（純函式，有測試）。 */
export function compareRoster(rows: CleanRow[], cases: CaseRow[]): Compare {
  const used = new Map<number, number>(); // 個案 id → 對應到的列號
  const items: Item[] = [];
  /** 多筆時：開案中的只有一筆就用它；沒有開案中的、只有一筆結案的也用它；其他算「無法判斷」。 */
  const pick = (list: CaseRow[]): CaseRow | "many" | null => {
    if (!list.length) return null;
    const open = list.filter((x) => !x.closed);
    if (open.length === 1) return open[0]!;
    if (open.length > 1) return "many";
    return list.length === 1 ? list[0]! : "many";
  };
  for (const r of rows) {
    const it: Item = {
      row: r.row,
      name: r.name,
      owner_text: r.owner_text,
      birth: roc(r.birth),
      id_mask: r.id_mask,
      errors: r.errors,
      warnings: r.warnings,
      status: "problem",
      how: null,
      note: "",
      case: null,
      diffs: [],
      suggestions: [],
      default_action: null,
      default_case: null,
    };
    items.push(it);
    if (r.errors.length) continue;
    let hit: CaseRow | "many" | null = null;
    if (r.id_hash) {
      hit = pick(cases.filter((x) => x.id_hash === r.id_hash));
      if (hit) it.how = "id";
    }
    if (!hit && r.birth) {
      const nk = nameKey(r.name);
      hit = pick(cases.filter((x) => x.elder_birth === r.birth && nameKey(x.elder_name) === nk));
      if (hit) it.how = "name_birth";
    }
    if (hit === "many") {
      it.status = "ambiguous";
      it.note = it.how === "id" ? "平台有多位個案是這個身分證字號" : "平台有多位個案姓名、出生日期相同，請到個案頁確認後合併";
      continue;
    }
    if (hit) {
      const prev = used.get(hit.id);
      if (prev !== undefined) {
        it.status = "ambiguous";
        it.note = `和第 ${prev} 列對應到同一位個案（#${hit.id}）`;
        continue;
      }
      used.set(hit.id, r.row);
      it.case = ref(hit);
      if (nameKey(hit.elder_name) !== nameKey(r.name)) it.diffs.push({ field: "name", label: "姓名", from: hit.elder_name || "（空白）", to: r.name });
      if (r.birth && hit.elder_birth !== r.birth) it.diffs.push({ field: "birth", label: "出生日期", from: roc(hit.elder_birth) || "（空白）", to: roc(r.birth) });
      if (r.owner_id !== null && hit.owner_id !== r.owner_id)
        it.diffs.push({ field: "owner", label: "主責個管師", from: hit.owner_name || "（未指派）", to: r.owner_text });
      if (r.id_hash && hit.id_hash !== r.id_hash) it.diffs.push({ field: "id", label: "身分證字號", from: hit.id_mask || "（空白）", to: r.id_mask });
      it.status = it.diffs.length ? "diff" : "same";
      if (it.diffs.length) it.default_action = "update";
      if (hit.closed) it.note = "平台上這位個案已結案";
      continue;
    }
    it.status = "new";
  }
  // 平台沒有的：找可能是同一位、但還沒填長者資料的個案（備註名稱、LINE 名稱或長者姓名相同）
  const taken = new Set(used.keys());
  for (const it of items) {
    if (it.status !== "new") continue;
    const nk = nameKey(it.name);
    const sug = cases.filter(
      (x) => !taken.has(x.id) && !x.elder_birth && !x.id_hash && [x.alias, x.display_name, x.elder_name].some((v) => nameKey(v) === nk),
    );
    it.suggestions = sug.slice(0, 5).map(ref);
    if (sug.length === 1) {
      it.default_action = "link";
      it.default_case = sug[0]!.id;
      taken.add(sug[0]!.id);
    } else it.default_action = "create";
  }
  const platform_only = cases
    .filter((x) => !x.closed && !taken.has(x.id))
    .map((x) => ({ ...ref(x), elder_name: x.elder_name, birth: roc(x.elder_birth), id_mask: x.id_mask }));
  const counts = { same: 0, diff: 0, new: 0, ambiguous: 0, problem: 0, platform_only: platform_only.length };
  for (const it of items) counts[it.status]++;
  return { items, platform_only, counts };
}

export type Decision = { row: number; action: "update" | "create" | "link"; case_id?: number };

/** 檢查管理員送來的決定，回傳要做的事；不合理丟錯誤訊息（字串）。 */
export function planImport(
  cmp: Compare,
  rows: CleanRow[],
  cases: CaseRow[],
  decisions: Decision[],
): { row: CleanRow; item: Item; action: Decision["action"]; caseId: number | null }[] | string {
  const byRow = new Map(cmp.items.map((x) => [x.row, x]));
  const raw = new Map(rows.map((x) => [x.row, x]));
  const matched = new Set(cmp.items.filter((x) => x.case).map((x) => x.case!.id));
  const usable = new Map(cases.map((x) => [x.id, x]));
  const seenRow = new Set<number>();
  const seenCase = new Set<number>();
  const out = [];
  for (const d of decisions) {
    const it = byRow.get(d.row);
    const r = raw.get(d.row);
    if (!it || !r) return `名冊沒有第 ${d.row} 列（檔案可能換過，請重新比對）`;
    if (seenRow.has(d.row)) return `第 ${d.row} 列重複`;
    seenRow.add(d.row);
    if (d.action === "update") {
      if (it.status !== "diff" || !it.case) return `第 ${d.row} 列沒有要更新的內容（請重新比對）`;
      out.push({ row: r, item: it, action: d.action, caseId: it.case.id });
    } else if (d.action === "create") {
      if (it.status !== "new") return `第 ${d.row} 列不是「平台沒有」的長者`;
      out.push({ row: r, item: it, action: d.action, caseId: null });
    } else if (d.action === "link") {
      if (it.status !== "new") return `第 ${d.row} 列不是「平台沒有」的長者`;
      const x = d.case_id ? usable.get(d.case_id) : undefined;
      if (!x) return `第 ${d.row} 列：找不到個案 #${d.case_id ?? ""}（虛擬個案、個管師的 LINE 帳號不能對應）`;
      if (matched.has(x.id)) return `第 ${d.row} 列：個案 #${x.id} 已經對應到名冊的另一列`;
      if (x.id_hash && r.id_hash && x.id_hash !== r.id_hash) return `第 ${d.row} 列：個案 #${x.id} 已經有不同的身分證字號`;
      out.push({ row: r, item: it, action: d.action, caseId: x.id });
    } else return "格式錯誤";
    if (out.at(-1)!.caseId !== null) {
      const cid = out.at(-1)!.caseId!;
      if (seenCase.has(cid)) return `個案 #${cid} 被兩列對應到`;
      seenCase.add(cid);
    }
  }
  return out;
}

const isAdmin = (s: Staff) => s.role === "admin" && s.demo !== 1;

function attachment(name: string): string {
  return `attachment; filename="roster.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export function rosterRoutes(core: CoreClient, pool: pg.Pool): Hono<AuthEnv> {
  const r = new Hono<AuthEnv>();
  r.use("/roster/*", async (c, next) => {
    if (!isAdmin(c.get("staff"))) return c.json({ error: ADMIN_ONLY }, 403);
    await next();
  });
  const limit = bodyLimit({ maxSize: ROSTER_MAX_BYTES + 1_000_000, onError: (c) => c.json({ error: "檔案超過 10 MB" }, 413) });

  function coreError(c: C, e: unknown, fallback: string) {
    if (e instanceof CoreError && [400, 503].includes(e.status)) {
      let msg = fallback;
      try {
        msg = (JSON.parse(e.body) as { detail?: string }).detail ?? msg;
      } catch {
        /* 保留預設訊息 */
      }
      return c.json({ error: msg }, e.status as 400 | 503);
    }
    console.error(fallback, e instanceof CoreError ? e.status : e);
    return c.json({ error: fallback }, 502);
  }

  async function loadCases(db: pg.Pool | pg.PoolClient, lock = false): Promise<CaseRow[]> {
    return (
      await db.query<CaseRow>(
        `SELECT x.id::int AS id, x.display_name, x.alias, x.elder_name, x.elder_birth::text AS elder_birth,
                x.owner_id::int AS owner_id, s.display_name AS owner_name, x.id_hash, x.id_mask,
                x.closed_at IS NOT NULL AS closed, x.line_user_id IS NULL AS no_line
           FROM app.cases x LEFT JOIN app.staff s ON s.id = x.owner_id
          WHERE x.demo = 0 AND NOT EXISTS (SELECT 1 FROM app.staff t WHERE t.line_case_id = x.id)
          ORDER BY x.id ${lock ? "FOR UPDATE OF x" : ""}`,
      )
    ).rows;
  }

  /** 讀上傳的名冊 → core 清理。錯誤回傳 Response。 */
  async function parse(c: C): Promise<{ parsed: Parsed; form: FormData } | Response> {
    const form = await c.req.formData().catch(() => null);
    const f = form?.get("file");
    if (!form || !f || typeof f === "string") return c.json({ error: "請選擇照管名冊的 Excel 檔" }, 400);
    if (f.size > ROSTER_MAX_BYTES) return c.json({ error: "檔案超過 10 MB" }, 413);
    const staff = (
      await pool.query("SELECT id::int AS id, display_name, active FROM app.staff WHERE demo = 0 ORDER BY id")
    ).rows;
    try {
      const parsed = await core.call<Parsed>("/internal/roster/parse", {
        body: { file_b64: Buffer.from(await f.arrayBuffer()).toString("base64"), staff, today: nowLocal().slice(0, 10) },
        timeoutMs: 60_000,
      });
      return { parsed, form };
    } catch (e) {
      return coreError(c, e, "讀取名冊失敗，請稍後再試");
    }
  }

  // ---------------- 比對（不改資料） ----------------
  r.post("/roster/compare", limit, async (c) => {
    const p = await parse(c);
    if (p instanceof Response) return p;
    const cmp = compareRoster(p.parsed.rows, await loadCases(pool));
    await audit(pool, c, "roster_compare", null, pyDumps(cmp.counts));
    return c.json({ columns: p.parsed.columns, missing: p.parsed.missing, summary: p.parsed.summary, ...cmp });
  });

  // 比對結果下載成 Excel（身分證只有遮蔽字）
  r.post("/roster/compare.xlsx", limit, async (c) => {
    const p = await parse(c);
    if (p instanceof Response) return p;
    const cmp = compareRoster(p.parsed.rows, await loadCases(pool));
    const STATUS: Record<Item["status"], string> = { same: "相同", diff: "有不同", new: "平台沒有", ambiguous: "無法判斷", problem: "資料有問題" };
    const sheets = [
      {
        name: "比對結果",
        header: ["名冊列號", "姓名", "主責個管師", "出生日期", "身分證字號", "結果", "差異（平台 → 名冊）", "問題／提醒", "平台個案編號"],
        widths: [9, 12, 12, 11, 13, 10, 40, 40, 12],
        rows: cmp.items.map((x) => [
          x.row,
          x.name,
          x.owner_text,
          x.birth,
          x.id_mask,
          STATUS[x.status],
          x.diffs.map((d) => `${d.label}：${d.from} → ${d.to}`).join("；"),
          [...x.errors, ...x.warnings, x.note].filter(Boolean).join("；"),
          x.case ? `#${x.case.id}` : "",
        ]),
      },
      {
        name: "平台有、名冊沒有",
        header: ["平台個案編號", "名稱", "長者姓名", "出生日期", "身分證字號", "主責個管師", "LINE"],
        widths: [12, 14, 12, 11, 13, 12, 8],
        rows: cmp.platform_only.map((x) => [`#${x.id}`, x.label, x.elder_name, x.birth, x.id_mask, x.owner_name ?? "", x.no_line ? "未加" : "已加"]),
      },
    ];
    try {
      const res = await core.rawPost("/internal/roster/xlsx", { sheets });
      await audit(pool, c, "roster_compare", null, pyDumps({ ...cmp.counts, download: true }));
      return new Response(res.body, {
        headers: { "content-type": XLSX, "cache-control": "no-store", "content-disposition": attachment(`照管名冊比對_${nowLocal().slice(0, 10)}.xlsx`) },
      });
    } catch (e) {
      return coreError(c, e, "產生 Excel 失敗，請稍後再試");
    }
  });

  // ---------------- 匯入（以名冊為準寫入） ----------------
  r.post("/roster/import", limit, async (c) => {
    const p = await parse(c);
    if (p instanceof Response) return p;
    let decisions: Decision[];
    try {
      const d = JSON.parse(String(p.form.get("decisions") ?? "")) as unknown;
      if (!Array.isArray(d)) throw new Error();
      decisions = d.map((x: Record<string, unknown>) => {
        const row = Number(x.row);
        const action = String(x.action) as Decision["action"];
        const case_id = x.case_id === undefined || x.case_id === null || x.case_id === "" ? undefined : Number(x.case_id);
        if (!Number.isInteger(row) || !["update", "create", "link"].includes(action) || (case_id !== undefined && !Number.isInteger(case_id)))
          throw new Error();
        return { row, action, case_id };
      });
    } catch {
      return c.json({ error: "格式錯誤" }, 400);
    }
    if (!decisions.length) return c.json({ error: "沒有勾選要匯入的列" }, 400);
    const s = c.get("staff");
    const db = await pool.connect();
    const done = { updated: 0, linked: 0, created: 0 };
    try {
      await db.query("BEGIN");
      const cases = await loadCases(db, true);
      const cmp = compareRoster(p.parsed.rows, cases);
      const plan = planImport(cmp, p.parsed.rows, cases, decisions);
      if (typeof plan === "string") {
        await db.query("ROLLBACK");
        return c.json({ error: plan }, 400);
      }
      const byId = new Map(cases.map((x) => [x.id, x]));
      for (const { row, action, caseId } of plan) {
        if (action === "create") {
          const id = (
            await db.query<{ id: number }>(
              `INSERT INTO app.cases (line_user_id, display_name, followed, owner_id, elder_name, elder_birth, id_enc, id_hash, id_mask, roster_at)
               VALUES (NULL, $1, false, $2, $1, $3::date, $4, $5, $6, now()) RETURNING id::int AS id`,
              [row.name, row.owner_id, row.birth, row.id_enc, row.id_hash, row.id_mask],
            )
          ).rows[0]!.id;
          await db.query("INSERT INTO app.case_episodes (case_id, opened_at, opened_by) VALUES ($1, now(), $2)", [id, s.id]);
          await db.query("INSERT INTO app.messages (case_id, direction, kind, text) VALUES ($1, 'system', 'event', $2)", [
            id,
            `由照管名冊建立（未加 LINE；家屬加入 LINE 後，在新的個案用「可能是同一位長者」併入這位個案）・${s.display_name}`,
          ]);
          await audit(db, c, "roster_create", id, pyDumps({ row: row.row }));
          done.created++;
          continue;
        }
        const x = byId.get(caseId!)!;
        const sets = ["elder_name = $2", "roster_at = now()"];
        const vals: unknown[] = [caseId, row.name];
        const fields: string[] = [];
        if (nameKey(x.elder_name) !== nameKey(row.name)) fields.push("姓名");
        if (row.birth) {
          vals.push(row.birth);
          sets.push(`elder_birth = $${vals.length}::date`);
          if (x.elder_birth !== row.birth) fields.push("出生日期");
        }
        if (row.owner_id !== null) {
          vals.push(row.owner_id);
          sets.push(`owner_id = $${vals.length}`);
          if (x.owner_id !== row.owner_id) fields.push("主責個管師");
        }
        if (row.id_hash) {
          vals.push(row.id_enc, row.id_hash, row.id_mask);
          sets.push(`id_enc = $${vals.length - 2}`, `id_hash = $${vals.length - 1}`, `id_mask = $${vals.length}`);
          if (x.id_hash !== row.id_hash) fields.push("身分證字號");
        }
        await db.query(`UPDATE app.cases SET ${sets.join(", ")} WHERE id = $1`, vals);
        const what = fields.length ? fields.join("、") : "長者資料";
        await db.query("INSERT INTO app.messages (case_id, direction, kind, text) VALUES ($1, 'system', 'event', $2)", [
          caseId,
          `${action === "link" ? "對應照管名冊，補上" : "依照管名冊更新"}${what}${fields.includes("主責個管師") ? `（主責：${row.owner_text}）` : ""}・${s.display_name}`,
        ]);
        // 稽核只記改了哪些欄位，不記生日、身分證內容
        await audit(db, c, action === "link" ? "roster_link" : "roster_update", caseId, pyDumps({ row: row.row, fields }));
        if (action === "link") done.linked++;
        else done.updated++;
      }
      await audit(db, c, "roster_import", null, pyDumps(done));
      await db.query("COMMIT");
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    } finally {
      db.release();
    }
    return c.json({ ok: true, ...done });
  });

  // ---------------- 匯出（給外部比對；身分證在 core 解開） ----------------
  r.get("/roster/export", async (c) => {
    const all = c.req.query("scope") === "all";
    const rows = (
      await pool.query(
        `SELECT x.id::int AS id, x.display_name, x.alias, x.elder_name, x.elder_birth::text AS elder_birth, x.id_enc,
                s.display_name AS owner_name, x.closed_at IS NOT NULL AS closed, x.line_user_id IS NULL AS no_line
           FROM app.cases x LEFT JOIN app.staff s ON s.id = x.owner_id
          WHERE x.demo = 0 AND NOT EXISTS (SELECT 1 FROM app.staff t WHERE t.line_case_id = x.id)
            ${all ? "" : "AND x.closed_at IS NULL"}
          ORDER BY s.display_name NULLS LAST, x.id`,
      )
    ).rows;
    const sheets = [
      {
        name: "管理平台個案",
        header: ["姓名", "主責個管師", "出生日期", "身分證字號", "平台個案編號", "狀態", "LINE"],
        widths: [12, 12, 11, 13, 12, 8, 8],
        rows: rows.map((x) => [
          x.elder_name || x.alias || x.display_name,
          x.owner_name ?? "",
          roc(x.elder_birth),
          { id_enc: x.id_enc },
          `#${x.id}`,
          x.closed ? "已結案" : "開案中",
          x.no_line ? "未加" : "已加",
        ]),
      },
    ];
    try {
      const res = await core.rawPost("/internal/roster/xlsx", { sheets });
      await audit(pool, c, "roster_export", null, pyDumps({ n: rows.length, scope: all ? "all" : "open" }));
      return new Response(res.body, {
        headers: { "content-type": XLSX, "cache-control": "no-store", "content-disposition": attachment(`管理平台個案_${nowLocal().slice(0, 10)}.xlsx`) },
      });
    } catch (e) {
      return coreError(c, e, "產生 Excel 失敗，請稍後再試");
    }
  });

  return r;
}
