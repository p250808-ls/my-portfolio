/** ⚙️ 管理（⑦，管理員）：機器人回覆時間、資料保存期限、國定假日、補班日、期限與預警、每日 LINE 推播、
 * 展示帳號與測試資料、人員帳號、照管名冊（新系統新增）、標籤、稽核紀錄。內容與說明文字同舊系統 crm.html／static/crm.js 的管理頁；
 * 人員改用 Firebase 登入（Google 或 Email 密碼，見 docs/12 第 6 節）。 */
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, type GetToken } from "../api";
import { useFeedback } from "../ui/feedback";
import { Audit } from "./cards/Audit";
import { BotHours } from "./cards/BotHours";
import { Capacity } from "./cards/Capacity";
import { Demo } from "./cards/Demo";
import { Holidays } from "./cards/Holidays";
import { Makeup } from "./cards/Makeup";
import { Push } from "./cards/Push";
import { SystemStatus } from "./cards/SystemStatus";
import { Retention } from "./cards/Retention";
import { Roster } from "./cards/Roster";
import { StaffAdmin } from "./cards/StaffAdmin";
import { Tags } from "./cards/Tags";
import { WorkParams } from "./cards/WorkParams";
import { FoldAll, FoldCtx, useFoldState } from "./cards/shared";
import { holidayWarning, twToday, type Settings } from "./logic";

type Get = GetToken;

export default function AdminPage({ getToken, onStaffChanged }: { getToken: Get; onStaffChanged: () => void }) {
  const fb = useFeedback();
  const fold = useFoldState();
  const [s, setS] = useState<Settings | null>(null);
  const [err, setErr] = useState("");
  const call = useCallback(async <T,>(path: string, body?: unknown) => api<T>(path, await getToken(), body), [getToken]);
  const loadSettings = useCallback(async () => {
    try {
      setS(await call<Settings>("/api/settings"));
      setErr("");
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "讀取失敗");
    }
  }, [call]);
  useEffect(() => void loadSettings(), [loadSettings]);
  /** 存設定（部分欄位）；成功回傳新設定。 */
  const saveSettings = async (values: Record<string, unknown>, msg: string): Promise<Settings | null> => {
    try {
      const r = await call<Settings>("/api/settings", values);
      setS((old) => (old ? { ...old, ...r } : r));
      fb.toast(msg);
      return r;
    } catch (e) {
      fb.toast(e instanceof ApiError ? e.message : "儲存失敗");
      return null;
    }
  };

  if (err) return <main className="page"><div className="msg err">{err}</div></main>;
  if (!s) return <main className="page"><div className="muted">載入中…</div></main>;
  const warn = holidayWarning(twToday(), s.holidays);
  return (
    <main className="page adm">
      {warn && <div className="msg warn">⚠ {warn}</div>}
      <FoldAll fold={fold} />
      <FoldCtx.Provider value={fold}>
      <BotHours s={s} save={saveSettings} call={call} />
      <Retention s={s} save={saveSettings} />
      <Holidays s={s} save={saveSettings} call={call} reload={loadSettings} />
      <WorkParams s={s} save={saveSettings} reload={loadSettings} />
      {s.capacity_def && <Capacity s={s} save={saveSettings} reload={loadSettings} />}
      <Push s={s} save={saveSettings} call={call} />
      <Makeup s={s} save={saveSettings} />
      <Demo s={s} save={saveSettings} call={call} />
      <StaffAdmin call={call} onChanged={onStaffChanged} />
      <Roster call={call} getToken={getToken} />
      <Tags call={call} />
      <SystemStatus call={call} />
      <Audit call={call} />
      </FoldCtx.Provider>
    </main>
  );
}
