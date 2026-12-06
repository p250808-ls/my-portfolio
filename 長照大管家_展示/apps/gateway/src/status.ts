/** 管理頁「系統服務狀態」（2026-11-29 使用者要求，取代「重啟服務」）：只檢查各項服務是否正常，不重啟。
 *
 * gateway 自己檢查：本身（能回應就是正常）、業務資料庫；其餘（知識庫、LINE）請 core 檢查（/internal/status）。
 * 每一項：ok＝true 正常、false 異常、null 沒有設定（例如本機的 LINE 測試模式，不算異常）；ms＝回應時間。 */
import type pg from "pg";
import type { CoreClient } from "./core.js";

export interface StatusItem {
  key: "gateway" | "db" | "core" | "kb" | "line";
  name: string;
  ok: boolean | null;
  ms?: number;
  detail?: string;
}

interface CoreCheck {
  ok: boolean | null;
  ms?: number;
  error?: string;
  used?: number;
}
interface CoreStatus {
  uptime_s: number;
  kb_db: CoreCheck;
  line: CoreCheck;
}

/** 「3 天 4 小時」「2 小時 5 分」「12 分」 */
export function uptimeText(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d} 天 ${h} 小時`;
  if (h) return `${h} 小時 ${m} 分`;
  return `${m} 分`;
}

async function timed<T>(fn: () => Promise<T>): Promise<{ ok: true; ms: number; value: T } | { ok: false; ms: number; error: string }> {
  const t0 = performance.now();
  try {
    const value = await fn();
    return { ok: true, ms: Math.round(performance.now() - t0), value };
  } catch (e) {
    return { ok: false, ms: Math.round(performance.now() - t0), error: e instanceof Error ? e.name : "Error" };
  }
}

const fromCore = (key: "kb" | "line", name: string, r: CoreCheck | undefined): StatusItem => {
  if (!r) return { key, name, ok: null, detail: "無法檢查（核心服務沒有回應）" };
  const detail = r.ok === false ? `連線失敗（${r.error ?? "原因不明"}）` : r.ok === null ? r.error : key === "line" && r.used != null ? `本月已推送 ${r.used} 則` : undefined;
  return { key, name, ok: r.ok, ms: r.ms, ...(detail ? { detail } : {}) };
};

export async function serviceStatus(pool: pg.Pool, core: CoreClient): Promise<{ checked_at: string; items: StatusItem[] }> {
  const [db, cs] = await Promise.all([
    timed(() => pool.query("SELECT 1 FROM app.settings LIMIT 1")),
    timed(() => core.call<CoreStatus>("/internal/status", { timeoutMs: 8_000 })),
  ]);
  const coreStatus = cs.ok ? cs.value : undefined;
  const items: StatusItem[] = [
    { key: "gateway", name: "後台服務", ok: true, detail: `已連續運作 ${uptimeText(process.uptime())}` },
    { key: "db", name: "業務資料庫", ok: db.ok, ms: db.ms, ...(db.ok ? {} : { detail: `連線失敗（${db.error}）` }) },
    {
      key: "core",
      name: "核心服務（法規查詢、LINE 機器人）",
      ok: cs.ok,
      ms: cs.ms,
      detail: cs.ok ? `已連續運作 ${uptimeText(cs.value.uptime_s)}` : `沒有回應（${cs.error}）`,
    },
    fromCore("kb", "知識庫", coreStatus?.kb_db),
    fromCore("line", "LINE 機器人", coreStatus?.line),
  ];
  return { checked_at: new Date().toISOString(), items };
}
