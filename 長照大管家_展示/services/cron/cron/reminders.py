"""Railway Cron「reminders」：白天每 5 分鐘執行一次（跑完就結束）：
  1. 呼叫 core 送出到期的訪談提醒（/internal/reminders/run）
  2. 呼叫 gateway 的每日工作預警推播（/internal/daily-push/run，⑤）
  3. 呼叫 gateway 的虛擬資料每日模擬（/internal/demo-daily/run，2026-11-29）：10:00 以後一天跑一次，沒有虛擬資料不做事

排程 `*/5 0-12 * * *`（UTC＝台灣 08:00～20:55）。規則都在服務裡，這裡只負責按時呼叫：
  ・訪談提醒（core）：只在 08:00～20:00 送、停機錯過超過 3 小時不補送、同一筆不重複送；REMINDERS_ENABLED 沒開回 {"enabled": false}。
  ・工作預警（gateway）：工作日、到了設定時間（預設 08:30）起 2 小時內、一天只送一次；不到時間回 {"due": false}。
core 開了休眠，第一個請求會把它叫醒，所以要重試；下一次排程 5 分鐘後就到，重試不拖太久。
先叫 core（順便叫醒），再叫 gateway（gateway 推播時也要經 core 送 LINE）。

    uv run python -m cron.reminders
"""
import json
import logging
import os
import sys
import time
import urllib.error
import urllib.request

log = logging.getLogger("reminders")
RETRY_WAITS = (5, 15, 30)


def _call(url: str, token: str, label: str, sleep, opener) -> dict | None:
    req = urllib.request.Request(url, data=b"", method="POST", headers={"X-Internal-Token": token})
    attempts = len(RETRY_WAITS) + 1
    for i in range(attempts):
        try:
            with opener(req, timeout=150) as r:
                return json.loads(r.read().decode("utf-8"))
        except (urllib.error.URLError, OSError, ValueError) as e:
            log.error("呼叫%s失敗（第 %d/%d 次）：%s: %s", label, i + 1, attempts, type(e).__name__, str(e)[:200])
            if i < len(RETRY_WAITS):
                sleep(RETRY_WAITS[i])
    return None


def reminders(core_url: str, token: str, sleep, opener) -> int:
    result = _call(core_url.rstrip("/") + "/internal/reminders/run", token, "訪談提醒", sleep, opener)
    if result is None:
        return 1
    if not result.get("enabled"):
        log.info("訪談提醒未開啟（core 的 REMINDERS_ENABLED）")
    elif result.get("error"):
        log.error("訪談提醒沒有送出：%s", result["error"])
        return 1
    elif result.get("sent"):
        log.info("訪談提醒：送出 %s 則", result["sent"])
    return 0


def daily_push(gateway_url: str, token: str, sleep, opener) -> int:
    result = _call(gateway_url.rstrip("/") + "/internal/daily-push/run", token, "工作預警推播", sleep, opener)
    if result is None:
        return 1
    if result.get("due") and not result.get("already"):
        log.info("工作預警推播：送出 %s 則，失敗 %s，未綁定 LINE %s", result.get("sent", 0),
                 len(result.get("failed") or []), len(result.get("unbound") or []))
    return 0


def demo_daily(gateway_url: str, token: str, sleep, opener) -> int:
    result = _call(gateway_url.rstrip("/") + "/internal/demo-daily/run", token, "虛擬資料每日模擬", sleep, opener)
    if result is None:
        return 1
    if result.get("error"):
        log.error("虛擬資料每日模擬失敗：%s", result["error"])
        return 1
    if result.get("due") and not result.get("already") and not result.get("skipped"):
        log.info("虛擬資料每日模擬：新個案 %s、結案 %s、出院準備 %s", result.get("new_cases", 0), result.get("closed", 0),
                 result.get("discharge_new", 0))
    return 0


def run(core_url: str, token: str, gateway_url: str = "", sleep=time.sleep, opener=urllib.request.urlopen) -> int:
    if not core_url or not token:
        log.error("沒有設定 CORE_URL／INTERNAL_TOKEN，無法送訪談提醒")
        return 1
    code = reminders(core_url, token, sleep, opener)
    if not gateway_url:
        log.error("沒有設定 GATEWAY_URL，無法送每日工作預警")
        return 1
    code = max(code, daily_push(gateway_url, token, sleep, opener))
    return max(code, demo_daily(gateway_url, token, sleep, opener))


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, stream=sys.stdout, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    return run(os.environ.get("CORE_URL", ""), os.environ.get("INTERNAL_TOKEN", ""), os.environ.get("GATEWAY_URL", ""))


if __name__ == "__main__":
    sys.exit(main())
