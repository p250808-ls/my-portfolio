/** 給 eval/compare_plans.py 用：讀 JSON 陣列（HTML 字串），用 gateway 的 cleanHtml 清理後輸出 JSON 陣列。
 *    npx tsx eval/clean_html_runner.ts <輸入.json> <輸出.json> */
import { readFileSync, writeFileSync } from "node:fs";
import { cleanHtml } from "../apps/gateway/src/plans/clean.js";

const [inp, out] = process.argv.slice(2);
const items = JSON.parse(readFileSync(inp!, "utf8")) as unknown[];
writeFileSync(out!, JSON.stringify(items.map((x) => cleanHtml(x))), "utf8");
