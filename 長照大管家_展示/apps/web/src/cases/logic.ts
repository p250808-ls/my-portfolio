/** 個案頁的顯示規則（同舊系統 static/crm.js：caseName、fmtTime、msgHtml、replyHint、renderScopes）。 */

export interface Tag {
  id: number;
  name: string;
  color: string;
  n?: number;
}

export interface CaseRow {
  id: number;
  display_name: string;
  alias: string;
  picture_url: string;
  status: "open" | "done";
  owner_id: number | null;
  owner_name: string | null;
  followed: boolean;
  last_at: string | null;
  last_preview: string;
  unread: number;
  tags: Tag[];
  created_at?: string;
  /** 結案時間（新系統新增，2026-11-28）；null＝開案中 */
  closed_at?: string | null;
  /** 未加 LINE（照管名冊匯入的個案，2026-11-29）：追蹤工作照做，不能傳 LINE */
  no_line?: boolean;
}

/** 結案原因（同 gateway routes/caseClosure.ts） */
export const CLOSE_REASONS: Record<string, string> = { death: "死亡", hospital: "住院", moved: "遷出", other: "其他" };

export interface Message {
  id: number;
  direction: "in" | "bot" | "staff" | "system";
  kind: string;
  text: string;
  has_file: boolean;
  file_expired: boolean;
  delivery: string | null;
  created_at: string;
  read_at: string | null;
  staff_name: string | null;
}

export interface Note {
  id: number;
  body: string;
  created_at: string;
  updated_at: string;
  staff_id: number;
  staff_name: string;
}

export interface CaseDetail {
  case: CaseRow & {
    created_at: string;
    elder_name?: string;
    elder_birth?: string | null;
    id_mask?: string;
    roster_at?: string | null;
    close_reason?: string | null;
    close_note?: string;
    reopened_at?: string | null;
  };
  messages: Message[];
  notes: Note[];
  reply_window: number;
}

export type Scope = "mine" | "delegated" | "all" | "unassigned";

/** 舊系統 renderScopes：代理中只在今天有代理時出現；未指派只給管理員。 */
export function scopesFor(me: { role: string; delegators: number[] }): [Scope, string][] {
  const s: [Scope, string][] = [["mine", "我負責的"]];
  if (me.delegators.length) s.push(["delegated", "代理中"]);
  s.push(["all", me.role === "admin" ? "全部" : "我的＋代理"]);
  if (me.role === "admin") s.push(["unassigned", "未指派"]);
  return s;
}

export const caseName = (c: Pick<CaseRow, "alias" | "display_name">): string =>
  c.alias ? `${c.alias}（${c.display_name || "未知"}）` : c.display_name || "（未取得名稱）";

export const initial = (c: Pick<CaseRow, "alias" | "display_name">): string =>
  [...(c.alias || c.display_name || "?")][0] ?? "?";

/** 今天只顯示時:分，其他日子加上月/日（台灣時間）。 */
export function fmtTime(s: string | null | undefined, now: Date = new Date()): string {
  if (!s) return "";
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return "";
  const part = (x: Date) =>
    new Intl.DateTimeFormat("zh-TW", {
      timeZone: "Asia/Taipei",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(x);
  const get = (p: Intl.DateTimeFormatPart[], t: string) => p.find((x) => x.type === t)?.value ?? "";
  const pd = part(d);
  const pn = part(now);
  const hm = `${get(pd, "hour").replace(/^24$/, "00")}:${get(pd, "minute")}`;
  const sameDay = ["year", "month", "day"].every((t) => get(pd, t) === get(pn, t));
  return sameDay ? hm : `${get(pd, "month")}/${get(pd, "day")} ${hm}`;
}

export type Body =
  | { type: "text"; text: string }
  | { type: "image" }
  | { type: "file"; label: string }
  | { type: "sticker"; url: string }
  | { type: "note"; text: string };

/** 訊息內容的呈現方式（舊 msgHtml）。 */
export function messageBody(m: Pick<Message, "kind" | "text" | "has_file" | "file_expired">): Body {
  if (m.kind === "image") {
    if (m.has_file) return { type: "image" };
    return { type: "note", text: m.file_expired ? "[圖片（已過保存期限刪除）]" : "[圖片（未能下載）]" };
  }
  if (["file", "video", "audio"].includes(m.kind)) {
    if (m.has_file) return { type: "file", label: `📎 ${m.text || m.kind}` };
    return { type: "note", text: m.file_expired ? `[${m.text || m.kind}（已過保存期限刪除）]` : `[${m.kind}（未能下載）]` };
  }
  if (m.kind === "location") return { type: "text", text: "📍 " + m.text };
  if (m.kind === "appt") return { type: "text", text: "📅 " + m.text };
  if (m.kind === "sticker")
    return /^\d{1,12}$/.test(m.text)
      ? { type: "sticker", url: `https://stickershop.line-scdn.net/stickershop/v1/sticker/${m.text}/android/sticker.png` }
      : { type: "note", text: "（貼圖）" };
  return { type: "text", text: m.text };
}

/** 訊息下方的「誰」與「送達方式／已讀」。 */
export function messageMeta(m: Pick<Message, "direction" | "staff_name" | "delivery" | "read_at">): {
  who: string;
  how: string;
  unread: boolean;
} {
  const who = m.direction === "bot" ? "🤖 長照小幫手" : m.direction === "staff" ? `👤 ${m.staff_name ?? ""}` : "";
  if (m.delivery === "push") return { who, how: "・推送（計入則數）", unread: false };
  if (m.delivery === "reply") return { who, how: "・回覆", unread: false };
  if (m.direction === "in") return m.read_at ? { who, how: "・已讀", unread: false } : { who, how: "・", unread: true };
  return { who, how: "", unread: false };
}

export function replyHint(secs: number): { free: boolean; text: string } {
  return secs > 0
    ? { free: true, text: `✓ ${secs} 秒內回覆免費` }
    : { free: false, text: "超過免費回覆時間，傳送會計入每月訊息則數" };
}

/** 真的在看：分頁在前景、視窗作用中（自動更新只有這時才算「看到」）。 */
export function isSeen(doc: Pick<Document, "visibilityState" | "hasFocus"> = document): boolean {
  return doc.visibilityState === "visible" && doc.hasFocus();
}

/** 標籤顏色：只接受 #RRGGBB，其他用預設綠。 */
export const tagColor = (c: string): string => (/^#[0-9a-fA-F]{6}$/.test(c) ? c : "#24566E");
