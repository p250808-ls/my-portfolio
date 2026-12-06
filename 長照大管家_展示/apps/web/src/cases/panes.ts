/** 個案頁三欄（個案列表｜對話｜右側工作區）可以拖拉調整寬度：純計算＋記在瀏覽器。 */
export interface PaneWidths {
  list: number;
  side: number;
}
export const PANE_DEFAULT: PaneWidths = { list: 330, side: 300 };
/** 每欄最窄；中間對話欄至少留 CHAT_MIN。 */
export const PANE_MIN = 220;
export const CHAT_MIN = 360;
const KEY = "cs-pane-widths";
/** 兩欄之間的間距（同 .cs 的 gap）。 */
const GAP = 16;

/** 把寬度限制在合理範圍：每欄至少 PANE_MIN，且三欄加起來放得下（對話欄至少 CHAT_MIN）。total＝整個三欄區的寬度；沒有右欄時 hasSide＝false。 */
export function clampPanes(w: PaneWidths, total: number, hasSide = true): PaneWidths {
  const round = (n: number) => Math.round(Number.isFinite(n) ? n : PANE_MIN);
  const room = total - CHAT_MIN - GAP * (hasSide ? 2 : 1);
  let list = Math.max(PANE_MIN, round(w.list));
  let side = Math.max(PANE_MIN, round(w.side));
  if (hasSide) {
    if (list + side > room) {
      // 放不下：先縮較寬的那欄，兩欄都不小於 PANE_MIN
      const over = list + side - room;
      const cutSide = Math.min(over, side - PANE_MIN);
      side -= cutSide;
      list = Math.max(PANE_MIN, list - (over - cutSide));
    }
  } else list = Math.max(PANE_MIN, Math.min(list, room));
  return { list, side };
}

export function loadPanes(): PaneWidths {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<PaneWidths> | null;
    if (v && typeof v.list === "number" && typeof v.side === "number") return { list: v.list, side: v.side };
  } catch {
    /* 存不了或格式錯就用預設 */
  }
  return { ...PANE_DEFAULT };
}
export function savePanes(w: PaneWidths | null) {
  try {
    if (w) localStorage.setItem(KEY, JSON.stringify(w));
    else localStorage.removeItem(KEY);
  } catch {
    /* 無痕視窗存不了就只在這次有效 */
  }
}
export const isDefaultPanes = (w: PaneWidths) => w.list === PANE_DEFAULT.list && w.side === PANE_DEFAULT.side;
