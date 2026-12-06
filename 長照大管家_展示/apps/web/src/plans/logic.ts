/** 個案計畫（⑥）的前端規則：同舊系統 static/crm.js 的個案計畫段落（本機草稿、縮放、複製成純文字）。 */

export interface PlanItem {
  id: number;
  case_id: number;
  title: string;
  version: number;
  updated_at: string;
  created_at: string;
  size: number;
  case_name: string;
  case_alias: string;
  updated_by_name: string | null;
}
export interface Plan {
  id: number;
  case_id: number;
  title: string;
  body: string;
  version: number;
  updated_at: string;
  case_name: string;
  case_alias: string;
  updated_by_name: string | null;
}
export interface Revision {
  id: number;
  title: string;
  created_at: string;
  size: number;
  staff_name: string | null;
}
export interface ConflictCurrent {
  version: number;
  title: string;
  body: string;
  updated_at: string;
  updated_by_name: string;
}
export interface Draft {
  title: string;
  body: string;
  /** 打開時的伺服器版本 */
  base: number;
  /** 存的時間（毫秒） */
  at: number;
}

export const caseNameOf = (x: { case_alias?: string | null; case_name?: string | null; case_id: number }) =>
  x.case_alias || x.case_name || `個案 #${x.case_id}`;

/** 伺服器的時間是台灣時間、不帶時區。 */
export const twTime = (s: string) => (s && !/[Zz]|[+-]\d\d:\d\d$/.test(s) ? `${s.replace(" ", "T")}+08:00` : s);

// ---------------- 本機草稿（輸入時立刻存在這台電腦） ----------------
export const DRAFT_KEY = (id: number) => `crm_plan_draft_${id}`;
export function draftGet(id: number): Draft | null {
  try {
    return JSON.parse(localStorage.getItem(DRAFT_KEY(id)) || "null") as Draft | null;
  } catch {
    return null;
  }
}
export function draftSave(id: number, d: Draft): void {
  try {
    localStorage.setItem(DRAFT_KEY(id), JSON.stringify(d));
  } catch {
    /* 私密視窗等存不了：只是少一層保護 */
  }
}
export function draftClear(id: number): void {
  try {
    localStorage.removeItem(DRAFT_KEY(id));
  } catch {
    /* 同上 */
  }
}
/** 打開計畫時，這台電腦的草稿怎麼處理：
 *  none：沒有草稿；clear：草稿和伺服器一樣（丟掉）；restore：伺服器之後沒人改過 → 直接接回並上傳；ask：之後又被改過 → 讓使用者選。 */
export function draftAction(d: Draft | null, p: { title: string; body: string; version: number }): "none" | "clear" | "restore" | "ask" {
  if (!d) return "none";
  if (d.body === p.body && d.title === p.title) return "clear";
  return d.base === p.version ? "restore" : "ask";
}

// ---------------- 畫面縮放（只影響顯示，記在這台電腦） ----------------
export const PL_ZOOMS = [70, 80, 90, 100, 110, 125, 150, 175, 200];
export function zoomStep(cur: number, d: number): number {
  const i = PL_ZOOMS.indexOf(cur);
  return PL_ZOOMS[Math.max(0, Math.min(PL_ZOOMS.length - 1, (i < 0 ? 3 : i) + d))]!;
}
export function zoomLoad(): number {
  try {
    const v = Number(localStorage.getItem("crm_plan_zoom"));
    return PL_ZOOMS.includes(v) ? v : 100;
  } catch {
    return 100;
  }
}
export function zoomSave(v: number): void {
  try {
    localStorage.setItem("crm_plan_zoom", String(v));
  } catch {
    /* 不影響使用 */
  }
}

// ---------------- 複製內文：轉成純文字 ----------------
/** 只用到的 DOM 介面（方便測試）。 */
export interface PNode {
  nodeType: number;
  nodeName: string;
  nodeValue: string | null;
  childNodes: ArrayLike<PNode>;
  children?: ArrayLike<PNode>;
}
const kids = (n: PNode) => Array.from(n.childNodes);
const elems = (n: PNode) => (n.children ? Array.from(n.children) : kids(n).filter((x) => x.nodeType === 1));
const hasList = (n: PNode): boolean => elems(n).some((x) => x.nodeName === "OL" || x.nodeName === "UL" || hasList(x));

/** 同舊系統 plPlainText：標題、段落換行；編號清單保留 1. 2. 3.、條列用・，巢狀縮兩格；貼到政府照管系統的文字框。 */
export function plainText(root: PNode): string {
  const out: string[] = [];
  const inline = (n: PNode): string =>
    n.nodeType === 3
      ? (n.nodeValue ?? "").replace(/\s+/g, " ")
      : n.nodeName === "BR"
        ? "\n"
        : n.nodeName === "OL" || n.nodeName === "UL"
          ? ""
          : kids(n).map(inline).join("");
  const walk = (n: PNode, depth: number) => {
    for (const el of elems(n)) {
      const tag = el.nodeName;
      if (tag === "OL" || tag === "UL") {
        let i = 0;
        for (const li of elems(el)) {
          if (li.nodeName !== "LI") continue;
          i += 1;
          out.push("  ".repeat(depth) + (tag === "OL" ? `${i}. ` : "・") + inline(li).trim());
          walk(li, depth + 1);
        }
      } else if (/^(H[1-6]|P|DIV|BLOCKQUOTE)$/.test(tag)) {
        const t = inline(el).replace(/ *\n */g, "\n").trim();
        if (t || tag === "P") out.push(t);
        if (hasList(el)) walk(el, depth);
      }
    }
  };
  walk(root, 0);
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
