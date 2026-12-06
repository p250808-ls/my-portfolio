/** 共用規則與常數（docs/15 A1）：唯一來源是專案根目錄的 `shared/rules.json`，core（Python）讀同一份。
 *  開發時在 repo 裡（src/ → ../../../shared），部署時 Dockerfile 把 shared/ 複製到同樣的相對位置（dist/ → ../../../shared）。 */
import { readFileSync } from "node:fs";

export interface ParamDef {
  default: number;
  min: number;
  max: number;
  label: string;
}
interface Rules {
  work_params: Record<string, ParamDef>;
  capacity_params: Record<string, ParamDef>;
  appt_status: Record<string, string>;
  line_menu: { family: string; staff: string };
}

export const RULES: Rules = JSON.parse(readFileSync(new URL("../../../shared/rules.json", import.meta.url), "utf-8"));

/** {預設, 最小, 最大, 說明} → [預設, 最小, 最大, 說明]（既有程式用的格式）。 */
export const toTuples = (defs: Record<string, ParamDef>): Record<string, [number, number, number, string]> =>
  Object.fromEntries(Object.entries(defs).map(([k, d]) => [k, [d.default, d.min, d.max, d.label]]));
