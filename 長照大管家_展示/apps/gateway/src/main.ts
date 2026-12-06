import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { clock } from "./appts.js";
import { devVerifier, firebaseVerifier } from "./auth.js";
import { lineLiffVerifier } from "./liff.js";
import { loadConfig } from "./config.js";
import { CoreClient } from "./core.js";
import { continueUrlOf, firebaseAccounts } from "./firebase.js";
import { createPool } from "./db.js";

const config = loadConfig();
if (!config.internalToken) console.warn("沒有設定 INTERNAL_TOKEN：呼叫 core 會被拒絕");
const devAuth = process.env.AUTH_MODE === "dev";
if (devAuth) console.warn("⚠ AUTH_MODE=dev：本機開發登入（token 為 dev:<email>），不要在正式環境使用");
else if (!config.firebaseProjectId) console.warn("沒有設定 FIREBASE_PROJECT_ID：後台登入會全部失敗");
// 新舊比對用：固定「現在」（台灣時間「YYYY-MM-DD HH:MM」）。只在本機開發登入時有效，正式環境不會讀
const fake = devAuth ? /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(process.env.FAKE_NOW ?? "") : null;
if (fake) {
  const t = Date.UTC(+fake[1]!, +fake[2]! - 1, +fake[3]!, +fake[4]!, +fake[5]!) - 8 * 3600_000;
  clock.now = () => t;
  console.warn(`⚠ FAKE_NOW：現在固定為 ${process.env.FAKE_NOW}（台灣時間）`);
}
const pool = config.databaseUrl ? createPool(config.databaseUrl) : null;
const app = createApp({
  config,
  pool,
  core: new CoreClient(config.coreUrl, config.internalToken),
  verify: devAuth ? devVerifier() : firebaseVerifier(config.firebaseProjectId || "unset"),
  verifyLiff: config.liffId ? lineLiffVerifier(config.liffId) : undefined,
  accounts: config.firebaseApiKey ? firebaseAccounts(config.firebaseApiKey, fetch, continueUrlOf(config.webOrigins)) : null,
});

const server = serve({ fetch: app.fetch, port: config.port, hostname: "::" }, (info) => {
  console.log(`gateway 啟動：port ${info.port}`);
});

const shutdown = () => {
  server.close();
  void pool?.end();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
