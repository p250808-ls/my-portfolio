"""共用規則與常數（docs/15 A1）：唯一來源是專案根目錄的 `shared/rules.json`，gateway（TS）讀同一份。

開發時在 repo 裡往上找；部署時 Dockerfile 把 shared/ 複製到 /app/shared（core 在 /app/core）。
"""
import json
from pathlib import Path


def _find() -> Path:
    for d in Path(__file__).resolve().parents:
        p = d / "shared" / "rules.json"
        if p.is_file():
            return p
    raise FileNotFoundError("找不到 shared/rules.json")


RULES: dict = json.loads(_find().read_text(encoding="utf-8"))

# key: (預設, 最小, 最大, 說明)——和舊系統 crm_store.WORK_PARAMS 相同的格式
WORK_PARAMS = {k: (v["default"], v["min"], v["max"], v["label"]) for k, v in RULES["work_params"].items()}
CAPACITY_PARAMS = {k: (v["default"], v["min"], v["max"], v["label"]) for k, v in RULES["capacity_params"].items()}
APPT_STATUS: dict[str, str] = dict(RULES["appt_status"])
FAMILY_MENU_NAME: str = RULES["line_menu"]["family"]
STAFF_MENU_NAME: str = RULES["line_menu"]["staff"]
