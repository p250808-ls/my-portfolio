/** 「← 返回」（2026-11-28 使用者要求）：從頁面裡的連結跳到別的分頁（例如個案頁的「查看／安排這位個案的訪談」），
 *  目標頁上方出現返回鍵；原本那頁先藏起來不卸掉，按返回就回到原來的狀態（選的個案、篩選、捲動位置、打到一半的字）。
 *  用頂端導覽列切換分頁、在網址列輸入、瀏覽器上一頁／下一頁都不算（App.tsx 只把「緊接著在頁面內容裡點擊」的換頁當成連結）。 */
export interface Spot {
  tab: string;
  hash: string;
}

/** 網址改變後的返回目標。
 *  - 不是從頁面裡的連結（導覽列、網址列、瀏覽器上一頁）→ 沒有返回
 *  - 回到返回目標那一頁（按了返回鍵，或瀏覽器的上一頁）→ 沒有返回
 *  - 同一頁裡換網址（例如行事曆「看全部」）→ 返回目標不變
 *  - 從頁面裡的連結跳到別的分頁 → 返回原本那頁 */
export function nextBack(prev: Spot | null, from: Spot, to: Spot, notLink: boolean): Spot | null {
  if (notLink) return null;
  if (prev && to.tab === prev.tab && to.hash === prev.hash) return null;
  if (to.tab === from.tab) return prev;
  return { tab: from.tab, hash: from.hash };
}
