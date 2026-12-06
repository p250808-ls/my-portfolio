/** ⚙️ 管理頁：展示帳號與測試資料（docs/15 C3 從 AdminPage 拆出）。 */
import { useCallback, useEffect, useState } from "react";
import { ApiError } from "../../api";
import { useFeedback } from "../../ui/feedback";
import { dailyText, type DemoDaily, type Settings } from "../logic";
import { Card, type Call, type Save } from "./shared";

export function Demo({ s, save, call }: { s: Settings; save: Save; call: Call }) {
  const fb = useFeedback();
  const [info, setInfo] = useState("");
  const [daily, setDaily] = useState("");
  const [busy, setBusy] = useState(false);
  const counts = useCallback(async () => {
    try {
      const r = await call<{ cases: number; daily?: DemoDaily | null }>("/api/demo_data");
      setInfo(r.cases ? `目前有虛擬個案 ${r.cases} 位` : "目前沒有虛擬資料");
      setDaily(r.cases ? dailyText(r.daily ?? null) : "");
    } catch {
      setInfo("");
      setDaily("");
    }
  }, [call]);
  useEffect(() => void counts(), [counts]);
  return (
    <Card title="展示帳號與測試資料">
      <label className="chk">
        <input type="checkbox" checked={!!s.demo_enabled} onChange={(e) => void save({ demo_enabled: e.target.checked }, e.target.checked ? "已開放展示帳號" : "已關閉展示帳號")} />{" "}
        開放展示帳號（登入頁會多一個「使用展示帳號體驗」）
      </label>
      <p className="muted small">
        展示帳號只看得到虛擬個案與虛擬個管師，看不到真實個案、真實人員與通訊錄；可以操作各項功能，但所有修改都不會儲存。關閉後，正在使用的展示帳號會立刻無法使用。
      </p>
      <div className="adm-form">
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            if (!(await fb.confirm("產生 100 位虛擬個案與最近 7 個月的對話、電訪、家訪、照顧計畫、備忘錄？已有的虛擬資料會先刪除重建，真實資料不受影響。", "產生"))) return;
            setBusy(true);
            setInfo("產生中…");
            try {
              const r = await call<{ cases: number; appointments: number; calls: number }>("/api/demo_data", { action: "create" });
              fb.toast(`已產生虛擬個案 ${r.cases} 位、行程 ${r.appointments} 筆、電訪 ${r.calls} 通`);
            } catch (e) {
              fb.toast(e instanceof ApiError ? e.message : "產生失敗");
            } finally {
              setBusy(false);
              await counts();
            }
          }}
        >
          產生 100 位虛擬個案（最近 7 個月）
        </button>
        <button
          type="button"
          className="danger"
          disabled={busy}
          onClick={async () => {
            if (!(await fb.confirm("刪除全部虛擬個案、虛擬人員與相關的對話、行程、電訪、計畫、備忘錄？刪除後無法復原，真實資料不受影響。", "確定刪除", true))) return;
            setBusy(true);
            try {
              const r = await call<{ deleted_cases: number }>("/api/demo_data", { action: "delete" });
              fb.toast(`已刪除虛擬個案 ${r.deleted_cases} 位`);
            } catch (e) {
              fb.toast(e instanceof ApiError ? e.message : "刪除失敗");
            } finally {
              setBusy(false);
              await counts();
            }
          }}
        >
          刪除全部虛擬資料
        </button>
        <span className="small muted">{info}</span>
      </div>
      {daily && <p className="small">{daily}</p>}
      <p className="muted small">
        每天 10:00 以後系統會自動模擬一天的工作：完成已過時間的行程與當天的電訪、家訪、送計畫、登打；工作日有新個案（指派給個案最少的個管師並開「新案」流程）、
        結案、出院準備；每週一排好接下來兩週的家訪與會議。總數大約維持在 100 位，只動虛擬資料。
      </p>
      <p className="muted small">虛擬個案平均分給 5 位「示範個管師」（另有 4 位未指派），產生後會自動模擬到今天為止該做的工作（電訪、家訪、送計畫、登打都完成，不留逾期），並排好接下來的家訪與會議；展示帳號看得到全部虛擬個案。重新產生會先刪除舊的虛擬資料，真實資料不受影響。</p>
    </Card>
  );
}
