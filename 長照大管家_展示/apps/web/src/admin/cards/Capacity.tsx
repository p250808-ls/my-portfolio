/** ⚙️ 管理頁：週行事曆的容量（docs/15 C3 從 AdminPage 拆出）。 */
import { useState } from "react";
import { type Settings } from "../logic";
import { Card, type Save } from "./shared";

export function Capacity({ s, save, reload }: { s: Settings; save: Save; reload: () => Promise<void> }) {
  const def = s.capacity_def!;
  const [v, setV] = useState<Record<string, string>>(() => Object.fromEntries(Object.entries(def).map(([k, d]) => [k, String(d.value)])));
  return (
    <Card title="週行事曆的容量">
      <p className="muted small">「📋 今日待辦 → 週行事曆」的容量條：當天行程的預計時間＋電訪通數 × 每通分鐘，占每天可用時間的比例（不含車程）。</p>
      <div className="wp-form">
        {Object.entries(def).map(([k, d]) => (
          <label key={k} className="wp">
            {d.label}
            <span>
              <input type="number" min={d.min} max={d.max} value={v[k] ?? ""} onChange={(e) => setV((x) => ({ ...x, [k]: e.target.value }))} />{" "}
              <span className="small muted">預設 {d.default}</span>
            </span>
          </label>
        ))}
      </div>
      <div className="btns">
        <button
          type="button"
          className="primary"
          onClick={async () => {
            if (await save({ capacity: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, Number(x)])) }, "已儲存容量設定")) await reload();
          }}
        >
          儲存
        </button>
      </div>
    </Card>
  );
}
