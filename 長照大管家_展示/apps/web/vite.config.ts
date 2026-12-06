import react from "@vitejs/plugin-react";
import { execSync } from "node:child_process";
import { defineConfig, loadEnv, type Plugin } from "vite";

/** 這次建置的版本（git commit＋建置時間）。網頁定期讀 /version.json 比對，不一樣就提示重新整理（src/update.tsx，2026-11-29）。 */
function buildVersion(): string {
  let commit = "nogit";
  try {
    commit = execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    /* 沒有 git 時只用時間 */
  }
  return `${commit}-${Date.now().toString(36)}`;
}

/** 建置時多輸出一個 version.json（Hosting 對所有檔案設 no-cache，打開中的網頁讀得到最新版本）。 */
const versionFile = (version: string): Plugin => ({
  name: "version-json",
  apply: "build",
  generateBundle() {
    this.emitFile({ type: "asset", fileName: "version.json", source: JSON.stringify({ version }) });
  },
});

// 環境變數讀行程環境變數（railway run 注入）或專案根目錄的 .env（只有 VITE_ 開頭的會進到網頁，金鑰不會外流）。
// 本機開發時 /api 轉給 gateway（預設 http://127.0.0.1:8080），網頁與 API 同源，不必處理 CORS。
export default defineConfig(({ command }) => {
  if (command === "build") {
    // 正式網站在 Firebase Hosting，/api 會被 rewrite 成 index.html；沒設 API 網址就建置，整站的 API 都會壞掉。
    const env = loadEnv("production", "../..", "VITE_");
    if (!/^https:\/\//.test(env.VITE_API_BASE ?? "")) {
      throw new Error("建置需要 VITE_API_BASE（gateway 的 https 網址），見 docs/07 的 Hosting 部署指令");
    }
    // 沒有 Firebase／LIFF 設定就建置，正式網站會無法登入、手機頁打不開（本機不留 .env，要用 railway run 注入）。
    const missing = ["VITE_FIREBASE_API_KEY", "VITE_FIREBASE_AUTH_DOMAIN", "VITE_FIREBASE_PROJECT_ID", "VITE_LIFF_ID"].filter((k) => !env[k]);
    if (missing.length) {
      throw new Error(`建置缺少 ${missing.join("、")}，請用 docs/07 的指令（railway run 注入 development 環境的變數）建置`);
    }
  }
  const version = command === "build" ? buildVersion() : "dev";
  return {
    plugins: [react(), versionFile(version)],
    define: { __APP_VERSION__: JSON.stringify(version) },
    envDir: "../..",
    server: {
      port: 5173,
      strictPort: true,
      proxy: { "/api": { target: process.env.GATEWAY_URL ?? "http://127.0.0.1:8080", changeOrigin: false } },
    },
    build: { outDir: "dist", sourcemap: true },
  };
});
