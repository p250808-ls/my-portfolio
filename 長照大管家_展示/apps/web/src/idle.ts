/** 後台閒置自動登出（2026-11-28 使用者要求）：登入後 1 小時沒有任何操作就登出。
 *
 * 「最後操作時間」存在 localStorage，同一個瀏覽器的分頁共用（任何一個分頁有在用就不會登出）；
 * 關掉瀏覽器隔天再開，打開時就會發現已閒置而登出。登入的當下會重設，不會一登入就被登出。
 * LINE 手機版（LIFF）是 LINE 登入，不套用。 */
import { useEffect } from "react";

export const IDLE_LIMIT_MS = 60 * 60 * 1000;
const KEY = "daguanjia.lastActive";
const FLAG = "daguanjia.idleLogout";
const WRITE_EVERY_MS = 15_000;
const CHECK_EVERY_MS = 30_000;
const EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "scroll"] as const;

export const isIdle = (last: number | null, now: number, limit = IDLE_LIMIT_MS) => last !== null && now - last >= limit;

function readLast(): number | null {
  try {
    const v = Number(localStorage.getItem(KEY));
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}
/** 記下「現在有在用」（登入時也呼叫一次）。 */
export function markActive(t = Date.now()): void {
  try {
    localStorage.setItem(KEY, String(t));
    sessionStorage.removeItem(FLAG); // 重新登入後不再顯示「已自動登出」
  } catch {
    /* 無痕模式等存不了：只靠這個分頁自己計時 */
  }
}

/** 登入頁顯示的提示（重新登入時由 markActive 清掉；這裡只讀，React 開發模式會呼叫兩次）。 */
export function takeIdleNotice(): string {
  try {
    return sessionStorage.getItem(FLAG) ? "閒置超過 1 小時，已自動登出，請重新登入。" : "";
  } catch {
    return "";
  }
}

export function useIdleLogout(signedIn: boolean, logout: (why?: "idle") => Promise<void>): void {
  useEffect(() => {
    if (!signedIn) return;
    let mine = Date.now(); // localStorage 不能用時，只看這個分頁
    const last = () => readLast() ?? mine;
    const check = () => {
      if (!isIdle(last(), Date.now())) return false;
      try {
        sessionStorage.setItem(FLAG, "1");
      } catch {
        /* 略過 */
      }
      void logout("idle");
      return true;
    };
    if (readLast() === null) markActive();
    if (check()) return;
    let written = 0;
    const onActive = () => {
      const t = Date.now();
      mine = t;
      if (t - written >= WRITE_EVERY_MS) {
        written = t;
        markActive(t);
      }
    };
    const onVisible = () => document.visibilityState === "visible" && check();
    for (const e of EVENTS) window.addEventListener(e, onActive, { passive: true });
    document.addEventListener("visibilitychange", onVisible);
    const timer = window.setInterval(check, CHECK_EVERY_MS);
    return () => {
      for (const e of EVENTS) window.removeEventListener(e, onActive);
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
  }, [signedIn, logout]);
}
