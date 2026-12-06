/** 法規查詢的資料型別與純函式（分串、標準問題標示、複製文字）。規則同舊專案 law.html。 */
export interface Source {
  source: string;
  score: number;
}

export interface LawQuery {
  id: number;
  thread_id: number | null;
  question: string;
  std_question: string | null;
  answer: string;
  sources: Source[];
  via: "crm" | "line";
  reused_from: number | null;
  flagged: boolean;
  created_at: string;
}

export interface LawMatch {
  id: number;
  std_question: string;
  answer: string;
  sources: Source[];
  created_at: string;
  score: number;
}

export interface LawListResponse {
  queries: LawQuery[];
  left: number;
}

export interface LawAskResponse {
  query?: LawQuery;
  match?: LawMatch;
  std?: string;
  flagged?: boolean;
  left?: number;
}

export interface Thread {
  id: number;
  items: LawQuery[];
  last: LawQuery;
}

/** 依串分組：串內舊的在前；串之間以最後一題新的在前。 */
export function toThreads(list: LawQuery[]): Thread[] {
  const m = new Map<number, LawQuery[]>();
  for (const x of [...list].sort((a, b) => a.id - b.id)) {
    const k = x.thread_id ?? x.id;
    const arr = m.get(k);
    if (arr) arr.push(x);
    else m.set(k, [x]);
  }
  return [...m]
    .map(([id, items]) => ({ id, items, last: items[items.length - 1]! }))
    .sort((a, b) => b.last.id - a.last.id);
}

/** 比較原問題與標準問題時忽略開頭的客套話與標點（兩者只差這些就不顯示「系統理解為」）。 */
export function normQuestion(t: string | null | undefined): string {
  return String(t ?? "")
    .replace(/^(請問|想請問|問一下)/, "")
    .replace(/[\s，。、？?！!：:；;「」（）()]/g, "");
}

export type StdTag =
  | { kind: "flagged" }
  | { kind: "reused"; std: string | null }
  | { kind: "understood"; std: string }
  | null;

export function stdTag(q: { question: string; std_question: string | null; reused_from?: number | null; flagged?: boolean }): StdTag {
  if (q.flagged) return { kind: "flagged" };
  if (q.reused_from) return { kind: "reused", std: q.std_question };
  if (q.std_question && normQuestion(q.std_question) !== normQuestion(q.question))
    return { kind: "understood", std: q.std_question };
  return null;
}

/** 複製用的純文字：問題、答案、出處。 */
export function plainText(q: Pick<LawQuery, "question" | "answer" | "sources">): string {
  const src = q.sources.length ? "\n\n參考資料：\n" + q.sources.map((x, i) => `${i + 1}. ${x.source}`).join("\n") : "";
  return `Q：${q.question}\n\n${q.answer}${src}`;
}

export function threadText(t: Thread): string {
  return t.items.map(plainText).join("\n\n――――――――\n\n");
}

/** 「11/25 14:03」 */
export function shortTime(iso: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  return m ? `${Number(m[1])}/${Number(m[2])} ${m[3]}:${m[4]}` : iso;
}

/** 紀錄搜尋：串裡任何一題的問題、標準問題或答案含有關鍵字（不分大小寫、台／臺視為相同）。 */
export function matchThread(t: Thread, keyword: string): boolean {
  const k = keyword.trim().replace(/台/g, "臺").toLowerCase();
  if (!k) return true;
  return t.items.some((x) =>
    [x.question, x.std_question ?? "", x.answer].some((s) => s.replace(/台/g, "臺").toLowerCase().includes(k)),
  );
}

export const MAX_LEN = 500;

/** 答案裡法規依據的標記（core/law/prompts.py 的 LAW_BASIS_MARK，2026-11-29 起：白話說明在前、法規依據在下）。 */
export const BASIS_MARK = "【法規依據】";

/** 把答案分成白話說明與法規依據兩段；沒有標記（2026-11-29 以前的答案）時整段當成白話說明。 */
export function splitBasis(answer: string): { plain: string; basis: string } {
  const i = answer.indexOf(BASIS_MARK);
  if (i < 0) return { plain: answer.trim(), basis: "" };
  return { plain: answer.slice(0, i).trim(), basis: answer.slice(i + BASIS_MARK.length).trim() };
}
