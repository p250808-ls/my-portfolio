/** 統一的業務錯誤（docs/15 C1）：程式丟 AppError，由共用的錯誤處理轉成 `{ error }` 回應，路由不用各自 try/catch。
 *
 *  ・後台：用 status（400／403／404…）。
 *  ・手機（LIFF）：同舊系統，業務錯誤一律 400；新功能（今日待辦）照 status，用 mobileStatus 指定。
 *  其他沒預期的錯誤：記 log，回 500「系統暫時忙碌」。 */
import type { Context, ErrorHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export class AppError extends Error {
  constructor(
    message: string,
    readonly status: ContentfulStatusCode = 400,
    readonly mobileStatus: ContentfulStatusCode = 400,
  ) {
    super(message);
  }
}

const unexpected = (err: Error, c: Context) => {
  console.error("未處理的錯誤", err);
  return c.json({ error: "系統暫時忙碌，請稍後再試" }, 500);
};

/** 後台（app 層）的錯誤處理。 */
export const onAppError: ErrorHandler = (err, c) => (err instanceof AppError ? c.json({ error: err.message }, err.status) : unexpected(err, c));

/** 手機版（LIFF）的錯誤處理：要在 `parent.route(...)` 掛上去之前設定（Hono 在 route() 時決定用哪個錯誤處理）。 */
export const onMobileError: ErrorHandler = (err, c) =>
  err instanceof AppError ? c.json({ error: err.message }, err.mobileStatus) : unexpected(err, c);
