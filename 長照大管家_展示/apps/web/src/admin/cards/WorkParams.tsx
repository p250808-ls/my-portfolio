/** ⚙️ 管理頁：期限與預警參數（docs/15 C3 從 AdminPage 拆出）。 */
import { useState } from "react";
import { useFeedback } from "../../ui/feedback";
import { type Settings } from "../logic";
import { Card, type Save } from "./shared";

export function WorkParams({ s, save, reload }: { s: Settings; save: Save; reload: () => Promise<void> }) {
  const fb = useFeedback();
  const [v, setV] = useState<Record<string, string>>(() => Object.fromEntries(Object.entries(s.work_params_def).map(([k, d]) => [k, String(d.value)])));
  return (
    <Card title="期限與預警">
      <p className="muted small">各項工作的期限天數與紅色預警的時間點。改了立刻生效（已經完成的不受影響）。</p>
      <div className="wp-form">
        {Object.entries(s.work_params_def).map(([k, d]) => (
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
            if (await save({ work_params: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, Number(x)])) }, "已儲存期限與預警設定")) await reload();
          }}
        >
          儲存
        </button>
        <button
          type="button"
          onClick={async () => {
            if (!(await fb.confirm("全部恢復預設值？", "恢復預設", true))) return;
            if (await save({ work_params: {} }, "已恢復預設值")) {
              await reload();
              setV(Object.fromEntries(Object.entries(s.work_params_def).map(([k, d]) => [k, String(d.default)])));
            }
          }}
        >
          全部恢復預設值
        </button>
      </div>
    </Card>
  );
}

/** 週行事曆的容量（新系統新增，docs/14）：每天可用時間、每通電訪幾分鐘。 */
