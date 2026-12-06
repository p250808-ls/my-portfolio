/** 新版提示（2026-11-29）：部署新版後，已經開著的網頁還在跑舊版程式（登入不會整頁重新載入），
 * 新功能要重新整理才會生效。網頁每 5 分鐘、以及切回這個分頁時讀一次 /version.json，版本和自己不同就在畫面下方提示。
 * 本機開發（版本 "dev"）不檢查。 */
import { useEffect, useState } from "react";

declare const __APP_VERSION__: string;
/** 這份網頁程式的版本（建置時寫入，見 vite.config.ts）。 */
export const APP_VERSION: string = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";

const CHECK_EVERY_MS = 5 * 60_000;

/** 讀伺服器上的版本；讀不到或格式不對回 null（不提示）。 */
export async function remoteVersion(fetcher: typeof fetch = fetch): Promise<string | null> {
  try {
    const r = await fetcher(`/version.json?t=${Date.now()}`, { cache: "no-store" });
    if (!r.ok) return null;
    const v = ((await r.json()) as { version?: unknown }).version;
    return typeof v === "string" && v ? v : null;
  } catch {
    return null;
  }
}

/** 有沒有新版：伺服器版本讀得到、而且和自己不同。 */
export const isNewVersion = (remote: string | null, mine: string) => mine !== "dev" && remote !== null && remote !== mine;

export function UpdateNotice() {
  const [newer, setNewer] = useState<string | null>(null);
  const [later, setLater] = useState<string | null>(null);
  useEffect(() => {
    if (APP_VERSION === "dev") return;
    let alive = true;
    const check = async () => {
      const v = await remoteVersion();
      if (alive && isNewVersion(v, APP_VERSION)) setNewer(v);
    };
    const onVisible = () => document.visibilityState === "visible" && void check();
    const timer = window.setInterval(() => void check(), CHECK_EVERY_MS);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  if (!newer || later === newer) return null;
  return (
    <div className="update-notice" role="status">
      <span>系統已更新，請重新整理以使用新版。</span>
      <button type="button" className="primary small" onClick={() => location.reload()}>
        重新整理
      </button>
      <button type="button" className="small" onClick={() => setLater(newer)}>
        稍後
      </button>
    </div>
  );
}
