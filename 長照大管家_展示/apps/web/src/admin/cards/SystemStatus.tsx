/** ⚙️ 管理頁：系統服務狀態（2026-11-29 使用者要求，取代「重啟服務」）。只檢查各項服務是否正常，不重啟。
 * 打開管理頁時檢查一次，按「重新檢查」再查一次（gateway /api/settings/status）。 */
import { useCallback, useEffect, useState } from "react";
import { statusSummary, type StatusItem } from "../logic";
import { Card, type Call } from "./shared";

const LABEL = { ok: "正常", bad: "異常", none: "未設定" } as const;

export function SystemStatus({ call }: { call: Call }) {
  const [items, setItems] = useState<StatusItem[] | null>(null);
  const [at, setAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const check = useCallback(async () => {
    setBusy(true);
    setErr("");
    try {
      const r = await call<{ checked_at: string; items: StatusItem[] }>("/api/settings/status");
      setItems(r.items);
      setAt(new Date(r.checked_at).toLocaleTimeString("zh-TW", { hour12: false, timeZone: "Asia/Taipei" }));
    } catch (e) {
      // 連後台服務本身都沒有回應
      setItems(null);
      setErr(`無法檢查：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, [call]);

  useEffect(() => {
    void check();
  }, [check]);

  const sum = items ? statusSummary(items) : null;
  return (
    <Card
      title="系統服務狀態"
      summary={busy && !sum ? "檢查中…" : sum ? <span className={sum.bad ? "fold-bad" : "fold-ok"}>{sum.bad ? `${sum.bad} 項異常` : "正常"}</span> : err ? <span className="fold-bad">無法檢查</span> : null}
    >
      {sum && <div className={sum.bad ? "msg-inline bad" : "msg-inline"}>{sum.text}</div>}
      {err && <div className="msg-inline bad">{err}</div>}
      <div className="btns svc-head">
        <button type="button" onClick={() => void check()} disabled={busy}>
          {busy ? "檢查中…" : "重新檢查"}
        </button>
        {at && <span className="muted small">檢查時間 {at}</span>}
      </div>
      {items && (
        <ul className="svc-list">
          {items.map((x) => {
            const k = x.ok === true ? "ok" : x.ok === false ? "bad" : "none";
            return (
              <li key={x.key}>
                <span className={`wk ${k === "ok" ? "ok" : k === "bad" ? "bad" : "gray"}`}>{LABEL[k]}</span>
                <span className="svc-name">{x.name}</span>
                {x.ms !== undefined && <span className="svc-ms">{x.ms} ms</span>}
                {x.detail && <span className="muted small">{x.detail}</span>}
              </li>
            );
          })}
        </ul>
      )}
      <p className="muted small">網頁能開就表示網頁本身正常。有異常時先等 1～2 分鐘再重新檢查；一直異常再到 Railway 看服務紀錄。</p>
    </Card>
  );
}
