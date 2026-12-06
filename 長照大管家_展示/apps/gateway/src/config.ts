/** 設定：一律從環境變數讀（Railway Variables；本機用 `npm run local:gateway`（railway run 注入 development 環境的變數））。 */
export interface Config {
  port: number;
  databaseUrl: string;
  coreUrl: string;
  internalToken: string;
  webOrigins: string[];
  firebaseProjectId: string;
  /** Firebase Web API 金鑰（公開值，同前端的 VITE_FIREBASE_API_KEY）：建立 Email 密碼帳號、寄設定密碼信用 */
  firebaseApiKey: string;
  lineChannelSecret: string;
  liffId: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 8080),
    databaseUrl: env.DATABASE_URL ?? "",
    coreUrl: (env.CORE_URL ?? "http://127.0.0.1:8000").replace(/\/+$/, ""),
    internalToken: env.INTERNAL_TOKEN ?? "",
    webOrigins: (env.WEB_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    firebaseProjectId: env.FIREBASE_PROJECT_ID ?? "",
    firebaseApiKey: env.FIREBASE_API_KEY ?? "",
    lineChannelSecret: env.LINE_CHANNEL_SECRET ?? "",
    liffId: env.LIFF_ID ?? "",
  };
}
