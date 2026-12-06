"""每週法規同步（docs/16）：cron.daily 在每週六（台灣時間）依序執行
  1. tools/kb_laws.py --download：全國法規資料庫（每週五更新）衛福部主管的社福、長照、醫療法規；
  2. tools/kb_tycg_laws.py：桃園市法規查詢系統的社會類、衛生類法規（2026-11-29 加入；逐頁讀網站，約 5～6 分鐘）。
把新增、修正、廢止同步到知識庫（只替有變動的條文算 embedding）。

- 需要：SUPABASE_DB_URL（可寫入知識庫）、OPENAI_API_KEY（embedding）。缺少時寫 log、回傳 1（這次 cron 標成失敗）。
- 每一項各自執行：其中一項失敗（下載失敗、網站改版、資料庫或 OpenAI 錯誤）寫 log，另一項照跑；有任何一項失敗就回傳 1。
- 桃園長照網的函釋、會議紀錄（tools/kb_tycg_pdf.py）要用舊專案的清理程式，不在這裡跑（見 docs/07）。
- 映像裡的工具在 /app/tools（services/cron/Dockerfile 複製進來）；本機執行時用專案根目錄的 tools/。

    uv run python -m cron.kb_laws_sync          # 不管星期幾，直接同步一次（手動用）
"""
import logging
import os
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

log = logging.getLogger("kb_laws_sync")
TZ = timezone(timedelta(hours=8))   # 台灣時間（沒有日光節約；不用 zoneinfo，Windows 本機沒有時區資料）
WEEKDAY = 5                       # 星期六（Monday=0）
TIMEOUT = 1800                    # 秒（每一項）：全國法規正常幾十秒；桃園市法規逐頁讀約 5～6 分鐘
JOBS = [("法規同步", "kb_laws.py", ["--download"]),
        ("桃園市法規同步", "kb_tycg_laws.py", [])]


def script_path(name: str = "kb_laws.py") -> Path:
    here = Path(__file__).resolve().parent.parent           # 映像：/app；本機：services/cron
    for p in (Path(os.environ.get("KB_LAWS_SCRIPT", "")) if name == "kb_laws.py" else Path(""),
              here / "tools" / name, here.parent.parent / "tools" / name):
        if str(p) not in ("", ".") and p.is_file():
            return p
    return here / "tools" / name


def run_job(label: str, name: str, args: list[str], runner) -> int:
    script = script_path(name)
    if not script.is_file():
        log.error("%s：找不到 %s", label, script)
        return 1
    try:
        r = runner([sys.executable, str(script), *args], cwd=str(script.parent), timeout=TIMEOUT,
                   capture_output=True, text=True, encoding="utf-8", errors="replace")
    except subprocess.TimeoutExpired:
        log.error("%s：超過 %d 秒沒有完成", label, TIMEOUT)
        return 1
    # 進度列（已匯入 N／M 段）不記；其餘照原樣寫進 log（不含任何個資或金鑰）
    for line in (r.stdout or "").replace("\r", "\n").splitlines():
        if line.strip() and "已匯入" not in line:
            log.info("%s：%s", label, line.strip())
    if r.returncode != 0:
        log.error("%s失敗（代碼 %s）：%s", label, r.returncode, (r.stderr or "").strip()[-500:])
        return 1
    return 0


def sync(env=os.environ, runner=subprocess.run) -> int:
    missing = [k for k in ("SUPABASE_DB_URL", "OPENAI_API_KEY") if not env.get(k)]
    if missing:
        log.error("法規同步：沒有設定 %s，無法同步", "、".join(missing))
        return 1
    return 1 if any([run_job(label, name, args, runner) for label, name, args in JOBS]) else 0


def weekly(now: datetime | None = None, env=os.environ, runner=subprocess.run) -> int:
    """cron.daily 每天呼叫：只有星期六真的同步。"""
    now = now or datetime.now(TZ)
    if now.astimezone(TZ).weekday() != WEEKDAY:
        return 0
    return sync(env, runner)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, stream=sys.stdout, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    sys.exit(sync())
