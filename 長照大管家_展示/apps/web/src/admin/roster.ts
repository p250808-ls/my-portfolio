/** 照管名冊（比對、匯入、匯出）的型別與規則（同 gateway routes/roster.ts）。 */

export interface CaseRef {
  id: number;
  label: string;
  closed: boolean;
  no_line: boolean;
  owner_name: string | null;
}
export interface Diff {
  field: string;
  label: string;
  from: string;
  to: string;
}
export type Status = "same" | "diff" | "new" | "ambiguous" | "problem";
export interface Item {
  row: number;
  name: string;
  owner_text: string;
  birth: string;
  id_mask: string;
  errors: string[];
  warnings: string[];
  status: Status;
  how: "id" | "name_birth" | null;
  note: string;
  case: CaseRef | null;
  diffs: Diff[];
  suggestions: CaseRef[];
  default_action: "update" | "create" | "link" | null;
  default_case: number | null;
}
export interface CompareResult {
  columns: Record<string, string>;
  missing: string[];
  summary: {
    rows: number;
    ok: number;
    warning: number;
    error: number;
    skipped_blank: number;
    skipped_header: number;
    skipped_duplicate: number;
  };
  items: Item[];
  platform_only: (CaseRef & { elder_name: string; birth: string; id_mask: string })[];
  counts: Record<Status | "platform_only", number>;
}

/** 每一列要怎麼做：有不同＝勾不勾；平台沒有＝"create"（建成未加 LINE）、"skip"、"case:<id>"（對應現有個案）、"other"（自己輸入編號）。 */
export type Choice = boolean | string;

export function initialChoices(items: Item[]): Record<number, Choice> {
  const out: Record<number, Choice> = {};
  for (const it of items) {
    if (it.status === "diff") out[it.row] = true;
    else if (it.status === "new") out[it.row] = it.default_action === "link" && it.default_case ? `case:${it.default_case}` : "create";
  }
  return out;
}

export type Decision = { row: number; action: "update" | "create" | "link"; case_id?: number };

/** 依畫面上的選擇產生要送出的決定。other：自己輸入的個案編號（#12 或 12）。格式不對回傳錯誤訊息。 */
export function buildDecisions(items: Item[], choices: Record<number, Choice>, other: Record<number, string>): Decision[] | string {
  const out: Decision[] = [];
  for (const it of items) {
    const ch = choices[it.row];
    if (it.status === "diff" && ch === true) out.push({ row: it.row, action: "update" });
    if (it.status !== "new" || typeof ch !== "string" || ch === "skip") continue;
    if (ch === "create") out.push({ row: it.row, action: "create" });
    else if (ch.startsWith("case:")) out.push({ row: it.row, action: "link", case_id: Number(ch.slice(5)) });
    else if (ch === "other") {
      const m = /^#?\s*(\d+)$/.exec((other[it.row] ?? "").trim());
      if (!m) return `第 ${it.row} 列：請輸入要對應的個案編號（例：#12）`;
      out.push({ row: it.row, action: "link", case_id: Number(m[1]) });
    }
  }
  return out;
}

export const STATUS_LABEL: Record<Status, string> = {
  same: "相同",
  diff: "有不同",
  new: "平台沒有",
  ambiguous: "無法判斷",
  problem: "資料有問題",
};
