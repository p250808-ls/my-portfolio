"""後台「系統設定」（⑦）：讀取與儲存 app.settings。

**移植自舊專案 crm_store.py 的 get_settings、save_settings、work_params、KEEP_*_RANGE、WORK_PARAMS**（2026-11-27 版），
驗證規則、錯誤訊息（含 Python 內建的 int()／strptime 訊息）原樣保留；只把 SQLite 換成 Postgres。
gateway 負責權限（管理員才能存）、展示帳號擋寫入與稽核。
"""
import json
from datetime import date, datetime

from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool

from . import jobstate
from .linebot.defaults import DEFAULT_SETTINGS
from .rules import CAPACITY_PARAMS, WORK_PARAMS  # noqa: F401  (admin.WORK_PARAMS 給 demo_data 與測試用)

KEEP_FILES_RANGE = (7, 3650)
KEEP_TEXT_RANGE = (30, 3650)

# 期限參數、容量的定義在 shared/rules.json（docs/15 A1），和 gateway 共用


def capacity_params(pool: ConnectionPool) -> dict:
    stored = get_settings(pool).get("capacity") or {}
    out = {}
    for k, (d, lo, hi, label) in CAPACITY_PARAMS.items():
        v = stored.get(k, d)
        out[k] = {"value": v if isinstance(v, int) and lo <= v <= hi else d, "default": d, "min": lo, "max": hi, "label": label}
    return out


def get_settings(pool: ConnectionPool) -> dict:
    with pool.connection() as c:
        stored = {r["key"]: r["value"] for r in c.execute("SELECT key, value FROM app.settings")}
    return {**DEFAULT_SETTINGS, **stored}


def job_states(pool: ConnectionPool) -> dict:
    """排程工作的執行狀態（app.job_state）：設定頁一起顯示。"""
    with pool.connection() as c:
        return jobstate.get_all(c)


def work_params(pool: ConnectionPool) -> dict:
    stored = get_settings(pool).get("work_params") or {}
    return {k: {"value": int(stored.get(k, d[0])), "default": d[0], "min": d[1], "max": d[2], "label": d[3]}
            for k, d in WORK_PARAMS.items()}


def save_settings(pool: ConnectionPool, values: dict) -> dict:
    clean = {}
    if "bot_mode" in values:
        if values["bot_mode"] not in ("auto", "off_hours", "record_only"):
            raise ValueError("回覆模式不正確")
        clean["bot_mode"] = values["bot_mode"]
    if "work_days" in values:
        days = sorted({int(d) for d in values["work_days"]})
        if any(d < 1 or d > 7 for d in days):
            raise ValueError("上班日不正確")
        clean["work_days"] = days
    for k in ("work_start", "work_end"):
        if k in values:
            v = str(values[k])
            datetime.strptime(v, "%H:%M")
            clean[k] = v
    for k, (lo, hi), label in (("keep_files_days", KEEP_FILES_RANGE, "圖片與檔案"), ("keep_text_days", KEEP_TEXT_RANGE, "文字訊息")):
        if k in values:
            try:
                v = int(values[k])
            except (TypeError, ValueError):
                raise ValueError(f"{label}保存天數要是整數")
            if not lo <= v <= hi:
                raise ValueError(f"{label}保存天數要在 {lo}～{hi} 天之間")
            clean[k] = v
    if "demo_enabled" in values:
        clean["demo_enabled"] = bool(values["demo_enabled"])
    if "work_params" in values:
        wpv = {}
        for k, v in (values["work_params"] or {}).items():
            if k not in WORK_PARAMS:
                continue
            d, lo, hi, label = WORK_PARAMS[k]
            try:
                v = int(v)
            except (TypeError, ValueError):
                raise ValueError(f"「{label}」要是整數")
            if not lo <= v <= hi:
                raise ValueError(f"「{label}」要在 {lo}～{hi} 之間")
            wpv[k] = v
        clean["work_params"] = wpv
    if "capacity" in values:
        cap = {}
        for k, v in (values["capacity"] or {}).items():
            if k not in CAPACITY_PARAMS:
                continue
            d, lo, hi, label = CAPACITY_PARAMS[k]
            try:
                v = int(v)
            except (TypeError, ValueError):
                raise ValueError(f"「{label}」要是整數")
            if not lo <= v <= hi:
                raise ValueError(f"「{label}」要在 {lo}～{hi} 之間")
            cap[k] = v
        clean["capacity"] = cap
    if "push_enabled" in values:
        clean["push_enabled"] = bool(values["push_enabled"])
    if "push_time" in values:
        v = str(values["push_time"])
        datetime.strptime(v, "%H:%M")
        clean["push_time"] = v
    cur = None
    for key, nkey, label in (("holidays", "holiday_names", "國定假日"), ("makeup_days", "makeup_names", "補班日")):
        if key not in values:
            continue
        # 每一筆可以是 "2026-10-10" 或 {"date": "2026-10-10", "name": "國慶日"}；沒給名稱就沿用原本的名稱
        cur = cur or get_settings(pool)
        old_names = cur.get(nkey) or {}
        days, names = set(), {}
        for x in values[key]:
            d, n = (x.get("date"), x.get("name")) if isinstance(x, dict) else (x, None)
            d = str(d or "").strip()
            if not d:
                continue
            try:
                d = date.fromisoformat(d[:10]).isoformat()
            except ValueError:
                raise ValueError(f"{label}的日期格式不正確：{d}（例如 2026-10-10）")
            days.add(d)
            n = str(n).strip()[:20] if n else old_names.get(d, "")
            if n:
                names[d] = n
        if len(days) > 400:
            raise ValueError(f"{label}最多 400 天")
        clean[key], clean[nkey] = sorted(days), names
    if "holidays" in clean or "makeup_days" in clean:
        cur = cur or get_settings(pool)
        both = set(clean.get("holidays", cur.get("holidays") or [])) & set(clean.get("makeup_days", cur.get("makeup_days") or []))
        if both:
            raise ValueError(f"{'、'.join(sorted(both))} 同時是國定假日和補班日，請先從其中一邊刪除")
    # 舊系統存的是 json.dumps(v)：先轉一次 JSON，存進去的值和舊系統讀回來的完全一樣（例如 tuple → list）
    rows = [(k, Jsonb(json.loads(json.dumps(v)))) for k, v in clean.items()]
    with pool.connection() as c:
        with c.cursor() as cur_:
            cur_.executemany("INSERT INTO app.settings (key, value) VALUES (%s, %s) "
                             "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", rows)
    return get_settings(pool)
