/** App 內建瀏覽器（LINE、Facebook、Instagram 等）：Google 不允許在這類瀏覽器登入，登入視窗會變成白畫面（2026-12-01 使用者回報）。
 * 登入頁偵測到時，請使用者改用手機的瀏覽器開；LINE 可以在網址加 openExternalBrowser=1 直接跳到預設瀏覽器。 */
export type InApp = "line" | "other" | null;

export function inAppBrowser(ua: string): InApp {
  if (/\bLine\//i.test(ua)) return "line";
  if (/FBAN|FBAV|FB_IAB|Instagram|Messenger|MicroMessenger|KAKAOTALK|Threads/i.test(ua)) return "other";
  // Android 的 WebView 會帶「; wv)」
  if (/Android/i.test(ua) && /; wv\)/.test(ua)) return "other";
  return null;
}

/** 同一頁加上 openExternalBrowser=1（保留其他參數與 # 後面的頁面位置）。 */
export function externalUrl(href: string): string {
  const u = new URL(href);
  u.searchParams.set("openExternalBrowser", "1");
  return u.toString();
}
