/** ⚙️ 管理頁：每日 LINE 推播（docs/15 C3 從 AdminPage 拆出）。 */
import { useState } from "react";
import { ApiError } from "../../api";
import { useFeedback } from "../../ui/feedback";
import { type Settings } from "../logic";
import { Card, type Call, type Save } from "./shared";

export function Push({ s, save, call }: { s: Settings; save: Save; call: Call }) {
  const fb = useFeedback();
  const [on, setOn] = useState(s.push_enabled !== false);
  const [time, setTime] = useState(s.push_time || "08:30");
  const [out, setOut] = useState<{ sent: boolean; messages: { staff_id: number; name: string; text: string }[] } | null>(null);
  const run = async (send: boolean) => {
    try {
      setOut(await call("/api/push/preview", { send: send ? 1 : 0 }));
    } catch (e) {
      fb.toast(e instanceof ApiError ? e.message : "失敗");
    }
  };
  return (
    <Card title="每日 LINE 推播">
      <p className="muted small">
        每個工作日在設定時間，把紅色預警（剩 2 個工作日以內或已逾期）用 LINE 傳給負責的個管師；管理員收到全機構的清單。
        要先在「人員帳號」綁定 LINE。設定時間後 2 小時內才會補送（重新部署不會在下午突然送出）；週末與國定假日不送。虛擬個案不會推播。
      </p>
      <div className="adm-form">
        <label className="chk">
          <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} /> 啟用每日推播
        </label>
        <label>
          推播時間
          <input type="time" step={300} value={time} onChange={(e) => setTime(e.target.value)} />
        </label>
        <button type="button" className="primary" onClick={() => void save({ push_enabled: on, push_time: time || "08:30" }, "已儲存推播設定")}>
          儲存
        </button>
        <button type="button" onClick={() => void run(false)}>
          預覽今天的內容
        </button>
        <button type="button" onClick={() => void run(true)}>
          傳一則測試給我自己
        </button>
      </div>
      {out && (
        <>
          {out.sent && <div className="msg ok">已傳送測試訊息到您的 LINE。</div>}
          {out.messages.length ? (
            out.messages.map((m) => (
              <details key={m.staff_id}>
                <summary>
                  {m.name || `#${m.staff_id}`}（{m.text.split("\n").length} 行）
                </summary>
                <pre className="pu-pre">{m.text}</pre>
              </details>
            ))
          ) : (
            <div className="muted small">今天沒有人會收到推播（沒有紅色預警，或還沒有人綁定 LINE）。</div>
          )}
        </>
      )}
    </Card>
  );
}
