"""產生 apps/gateway/src/plans/entities.ts：Python html.unescape 用的實體表（HTML5 命名實體、無效字元參照）。

gateway 的 HTML 清理要和舊系統（Python html.parser）逐字相同，所以實體表直接從 Python 匯出，不用 npm 套件。
用法：uv run --directory services/core python ../../tools/gen/html_entities.py
"""
import html
import json
import pathlib

out = pathlib.Path(__file__).resolve().parents[2] / "apps/gateway/src/plans/entities.ts"
inv = {str(k): v for k, v in html._invalid_charrefs.items()}
lines = [
    "/* 由 tools/gen/html_entities.py 從 Python html 模組產生，請勿手改。 */",
    "/* eslint-disable */",
    f"export const HTML5: Record<string, string> = {json.dumps(html.entities.html5, ensure_ascii=True, sort_keys=True)};",
    f"export const INVALID_CHARREFS: Record<string, string> = {json.dumps(inv, ensure_ascii=True, sort_keys=True)};",
    f"export const INVALID_CODEPOINTS: ReadonlySet<number> = new Set({json.dumps(sorted(html._invalid_codepoints))});",
    "",
]
out.write_text("\n".join(lines), encoding="utf-8")
print(out, len(html.entities.html5))
