"""Railway Cron 每日工作（跑完就結束）：

1. 知識庫喚醒（kb_keepalive：真的讀一筆 kb.chunks）
2. 保存期限清理：呼叫 core 的 /internal/retention/run（走 Railway 內網；core 睡著時第一個請求會把它叫醒，所以要重試）
3. 國定假日自動匯入：呼叫 core 的 /internal/holidays/auto（12/10 起匯入明年；重試、通知管理員的規則在 core/holidays.py）
4. 每週六：法規同步（kb_laws_sync：全國法規資料庫 → 知識庫，見 docs/16）

任何一項失敗都寫 log，最後以代碼 1 結束（Railway 會把這次執行標示為失敗）；各項互不影響。
（國定假日的資料來源連不上不算 cron 失敗：core 會記下來、隔天再試、連續 3 次通知管理員。）

    uv run python -m cron.daily
"""
import json
import logging
import os
import sys
import time
import urllib.error
import urllib.request

from . import kb_keepalive, kb_laws_sync

log = logging.getLogger("daily")
CORE_RETRY_WAITS = (10, 30, 60)


def _core(core_url: str, token: str, path: str, label: str, sleep, opener) -> dict | None:
    req = urllib.request.Request(core_url.rstrip("/") + path, data=b"", method="POST", headers={"X-Internal-Token": token})
    attempts = len(CORE_RETRY_WAITS) + 1
    for i in range(attempts):
        try:
            with opener(req, timeout=120) as r:
                return json.loads(r.read().decode("utf-8"))
        except (urllib.error.URLError, OSError, ValueError) as e:
            log.error("%s失敗（第 %d/%d 次）：%s: %s", label, i + 1, attempts, type(e).__name__, str(e)[:200])
            if i < len(CORE_RETRY_WAITS):
                sleep(CORE_RETRY_WAITS[i])
    return None


def retention(core_url: str, token: str, sleep=time.sleep, opener=urllib.request.urlopen) -> int:
    if not core_url or not token:
        log.warning("沒有設定 CORE_URL／INTERNAL_TOKEN：略過保存期限清理")
        return 0
    result = _core(core_url, token, "/internal/retention/run", "保存期限清理", sleep, opener)
    if result is None:
        return 1
    log.info("保存期限清理完成：%s", json.dumps(result, ensure_ascii=False))
    return 0


def holiday_import(core_url: str, token: str, sleep=time.sleep, opener=urllib.request.urlopen) -> int:
    if not core_url or not token:
        log.warning("沒有設定 CORE_URL／INTERNAL_TOKEN：略過國定假日匯入")
        return 0
    result = _core(core_url, token, "/internal/holidays/auto", "國定假日匯入", sleep, opener)
    if result is None:
        return 1
    if result.get("due") and result.get("ok"):
        log.info("國定假日匯入 %s 年：國定假日 %s 天、補班日 %s 天", result.get("year"), result.get("holidays"), result.get("makeup_days"))
    elif result.get("due"):
        log.warning("國定假日匯入 %s 年失敗（第 %s 次）：%s", result.get("year"), result.get("fails"), result.get("error"))
    return 0


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, stream=sys.stdout, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    e = os.environ.get
    codes = [kb_keepalive.run(e("SUPABASE_DB_URL", "")), retention(e("CORE_URL", ""), e("INTERNAL_TOKEN", "")),
             holiday_import(e("CORE_URL", ""), e("INTERNAL_TOKEN", "")), kb_laws_sync.weekly()]
    return max(codes)


if __name__ == "__main__":
    sys.exit(main())
