/** LINE LIFF：初始化、取得 ID token、在 LINE 裡關閉視窗。 */
import liff from "@line/liff";

export const LIFF_ID = (import.meta.env.VITE_LIFF_ID as string | undefined) ?? "";

let ready: Promise<void> | null = null;

/** 只初始化一次。從 liff.line.me/{LIFF_ID}/ask 開啟時，LINE 先開 Endpoint（帶 liff.state），liff.init 會自己轉到 /liff/ask。 */
export function initLiff(): Promise<void> {
  if (!LIFF_ID) return Promise.reject(new Error("尚未設定 LIFF"));
  ready ??= liff.init({ liffId: LIFF_ID });
  return ready;
}

/** LIFF 的 ID token（gateway 交給 LINE 驗證）；不在 LINE 裡又沒登入時，先導去 LINE 登入。 */
export async function liffToken(): Promise<string | null> {
  await initLiff();
  if (!liff.isLoggedIn()) {
    liff.login({ redirectUri: location.href });
    return null;
  }
  return liff.getIDToken();
}

export function inLineClient(): boolean {
  try {
    return liff.isInClient();
  } catch {
    return false;
  }
}

/** 在聊天室裡開啟（不是群組外或瀏覽器）才能把試算結果傳回聊天室。 */
export function canSendToChat(): boolean {
  try {
    const ctx = liff.getContext();
    return liff.isInClient() && !!ctx && ["utou", "group", "room"].includes(ctx.type);
  } catch {
    return false;
  }
}

export async function sendToChat(text: string): Promise<void> {
  await liff.sendMessages([{ type: "text", text: text.slice(0, 4900) }]);
}

export function closeWindow(): void {
  if (inLineClient()) liff.closeWindow();
}

/** 返回鍵：在頁面最前面按返回時，不要退回 LINE 登入頁（在 LINE 裡直接關閉視窗）。同舊系統 backGuard。 */
export function backGuard(): void {
  const w = window as unknown as { __backGuard?: boolean };
  if (window.top !== window || w.__backGuard) return;
  w.__backGuard = true;
  try {
    history.replaceState({ lg: "root" }, "");
    history.pushState({ lg: "page" }, "");
  } catch {
    return;
  }
  window.addEventListener("popstate", (e) => {
    const s = (e.state ?? {}) as { lg?: string };
    if (s.lg === "root") {
      if (inLineClient()) liff.closeWindow();
      else history.pushState({ lg: "page" }, "");
    }
  });
}
