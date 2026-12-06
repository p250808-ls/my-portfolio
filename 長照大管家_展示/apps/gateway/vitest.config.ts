import { defineConfig } from "vitest/config";

// 測試檔共用同一個測試資料庫（會清空人員與查詢紀錄），所以一次只跑一個檔
export default defineConfig({ test: { fileParallelism: false } });
