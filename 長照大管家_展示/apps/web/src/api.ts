/** 呼叫 gateway。正式環境的 API 網址由 VITE_API_BASE 指定；本機開發走 Vite 的 /api 轉發（同源）。 */
export const BASE = ((import.meta.env.VITE_API_BASE as string | undefined) ?? "").replace(/\/+$/, "");

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** 錯誤回應的內容（例如行程重疊時的 conflicts） */
    readonly data: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** 展示帳號選看的虛擬個管師（存在這個分頁；gateway 只對展示帳號採用，其他帳號帶了也不理）。 */
const DEMO_AS_KEY = "demo-as";
export function demoAs(): string {
  try {
    return sessionStorage.getItem(DEMO_AS_KEY) ?? "";
  } catch {
    return "";
  }
}
export function setDemoAs(id: string): void {
  try {
    if (id) sessionStorage.setItem(DEMO_AS_KEY, id);
    else sessionStorage.removeItem(DEMO_AS_KEY);
  } catch {
    /* 無痕模式等存不進去時就不切換 */
  }
}

/** 呼叫 gateway 的標頭：登入憑證＋展示帳號選看的個管師（有的話）。 */
export function authHeaders(token: string | null): Record<string, string> {
  if (!token) return {};
  const as = demoAs();
  return { authorization: `Bearer ${token}`, ...(as ? { "x-demo-as": as } : {}) };
}

export async function api<T>(path: string, token: string | null, body?: unknown): Promise<T> {
  let res: Response;
  // FormData（上傳附件）原樣送出，content-type 由瀏覽器帶 multipart 邊界
  const form = body instanceof FormData;
  try {
    res = await fetch(BASE + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...authHeaders(token),
        ...(body === undefined || form ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("連不上伺服器，請確認網路後再試", 0);
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(data.error ?? `錯誤 ${res.status}`, res.status, data);
  return data as T;
}

/** 取登入憑證（後台＝Firebase ID token；手機＝LIFF access token）。 */
export type GetToken = () => Promise<string | null>;
/** 各領域資料來源（sources.ts）共用：後台和手機只差網址前綴（docs/15 C3）。 */
export const caller =
  (getToken: GetToken, base = "") =>
  async <T,>(path: string, body?: unknown): Promise<T> =>
    api<T>(base + path, await getToken(), body);
