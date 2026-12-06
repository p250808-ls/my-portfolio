/** 個案計畫頁共用的型別、小函式與工具列按鈕（docs/15 C3 從 PlansPage 拆出）。 */
import { fmtTime } from "../cases/logic";
import { twTime } from "./logic";

export interface CaseChoice {
  id: number;
  display_name: string;
  alias: string;
}
export const hms = () => new Date().toLocaleTimeString("zh-TW", { hour12: false });
export const ft = (s: string) => fmtTime(twTime(s));
export const friend = (c: CaseChoice) => (c.alias ? `${c.alias}（${c.display_name}）` : c.display_name || `個案 #${c.id}`);
export const CMDS = [
  ["bold", "粗體（Ctrl+B）", <b key="b">B</b>],
  ["italic", "斜體（Ctrl+I）", <i key="i">I</i>],
  ["underline", "底線（Ctrl+U）", <u key="u">U</u>],
] as const;
export const BLOCKS = [
  ["H2", "大標題"],
  ["H3", "小標題"],
  ["P", "內文"],
] as const;
export const FONTS = [
  ["", "—"],
  ["fs-s", "小"],
  ["normal", "標準"],
  ["fs-l", "大"],
  ["fs-xl", "特大"],
  ["fs-xxl", "超大"],
] as const;

