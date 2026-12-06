/** ⚙️ 管理頁：機器人回覆時間（docs/15 C3 從 AdminPage 拆出）。 */
import { useEffect, useState } from "react";

import { type Settings } from "../logic";
import { Card, DAYS, type Call, type Save } from "./shared";

export function BotHours({ s, save, call }: { s: Settings; save: Save; call: Call }) {
  const [mode, setMode] = useState(s.bot_mode);
  const [start, setStart] = useState(s.work_start);
  const [end, setEnd] = useState(s.work_end);
  const [days, setDays] = useState<number[]>(s.work_days);
  const [quota, setQuota] = useState("");
  useEffect(() => {
    void call<{ available: boolean; used?: number; type?: string; value?: number }>("/api/quota").then(
      (q) => setQuota(q.available ? `本月訊息則數：已用 ${q.used ?? "?"}${q.type === "limited" ? ` ／ 上限 ${q.value}` : "（無上限方案）"}。回覆（reply）不計入，推送（push）才計入。` : ""),
      () => setQuota(""),
    );
  }, [call]);
  return (
    <Card title="機器人回覆時間">
      <div className="adm-form">
        <label>
          回覆模式
          <select value={mode} onChange={(e) => setMode(e.target.value as Settings["bot_mode"])}>
            <option value="off_hours">下班時間自動回覆，上班時間只記錄</option>
            <option value="auto">一律自動回覆</option>
            <option value="record_only">只記錄，不自動回覆</option>
          </select>
        </label>
        <label>
          上班時間
          <span>
            <input type="time" value={start} onChange={(e) => setStart(e.target.value)} /> ～ <input type="time" value={end} onChange={(e) => setEnd(e.target.value)} />
          </span>
        </label>
        <fieldset className="days">
          <legend>上班日</legend>
          {DAYS.map((d, i) => (
            <label key={d} className="chk">
              <input
                type="checkbox"
                checked={days.includes(i + 1)}
                onChange={(e) => setDays((v) => (e.target.checked ? [...v, i + 1] : v.filter((x) => x !== i + 1)))}
              />
              {d}
            </label>
          ))}
        </fieldset>
        <button type="button" className="primary" onClick={() => void save({ bot_mode: mode, work_start: start, work_end: end, work_days: days }, "已儲存")}>
          儲存
        </button>
      </div>
      <p className="muted small">
        民眾在聊天室打字、或從選單「問題詢問」留言，一律轉給個管師，機器人不查法規回答（只在每天第一則回一段提示）。
        這裡的回覆模式只影響民眾的「說明、我的資料、試算結果、傳送位置」等指令；綁定 LINE 的個管師在聊天室打字，機器人會請他改用圖文選單或後台的「法規查詢」。
      </p>
      {quota && <p className="muted small">{quota}</p>}
    </Card>
  );
}
