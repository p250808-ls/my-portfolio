/** ⚙️ 管理頁：國定假日（含每年自動匯入的狀態與手動匯入）（docs/15 C3 從 AdminPage 拆出）。 */
import { useState } from "react";
import { ApiError } from "../../api";
import { useFeedback } from "../../ui/feedback";
import { byYear, holidayImportStatus, mergeDays, parseHolidayLines, twToday, weekdayOf, type Settings } from "../logic";
import { Card, DayChip, type Call, type Save } from "./shared";

export function Holidays({ s, save, call, reload }: { s: Settings; save: Save; call: Call; reload: () => Promise<void> }) {
  const fb = useFeedback();
  const [date, setDate] = useState("");
  const [name, setName] = useState("");
  const [bulk, setBulk] = useState("");
  const today = twToday();
  const cur = () => s.holidays.map((d) => ({ date: d, name: s.holiday_names[d] ?? "" }));
  const add = async () => {
    if (!date) return fb.toast("請先選日期");
    if (s.holidays.includes(date)) return fb.toast("這天已經在清單裡");
    const wd = weekdayOf(date);
    if (await save({ holidays: [...cur(), { date, name: name.trim() }] }, wd === "日" || wd === "六" ? "已新增（這天是週末，本來就不算工作日）" : "已新增國定假日")) {
      setDate("");
      setName("");
    }
  };
  const importBulk = async () => {
    const r = parseHolidayLines(bulk);
    if ("bad" in r) return fb.toast(`看不懂這一行：${r.bad}`);
    if (!r.ok.length) return fb.toast("請先貼上日期");
    if (await save({ holidays: mergeDays(cur(), r.ok) }, `已匯入 ${r.ok.length} 天`)) setBulk("");
  };
  const auto = holidayImportStatus(s.holiday_import, today);
  const [year, setYear] = useState(auto.year);
  const [busy, setBusy] = useState(false);
  const importNow = async () => {
    setBusy(true);
    try {
      const r = await call<{ year: number; holidays: number; makeup_days: number }>("/api/settings/holidays_import", { year });
      fb.toast(`已匯入 ${r.year} 年：國定假日 ${r.holidays} 天、補班日 ${r.makeup_days} 天`);
      await reload();
    } catch (e) {
      fb.toast(e instanceof ApiError ? e.message : "匯入失敗");
    } finally {
      setBusy(false);
    }
  };
  const del = async (d: string) => {
    if (!(await fb.confirm(`把 ${d} 從國定假日刪除？刪除後這天會算工作日。`, "確定刪除", true))) return;
    await save({ holidays: cur().filter((x) => x.date !== d) }, "已刪除");
  };
  return (
    <Card title="國定假日">
      <p className="muted small">
        平日放假的日子（含補假）。用在照顧計畫「家訪後 3 個工作日內送出」的期限（跳過週六、週日與這裡的日期），以及上面的回覆模式（國定假日整天視為下班時間）。
        週六要上班的日子請加在下面的「補班日」。
      </p>
      {auto.alert && (
        <div className="msg err" role="alert">
          ⚠️ {auto.alert}
        </div>
      )}
      <p className="small muted">
        每年 12/10 起自動從臺北市資料開放平臺（政府行政機關辦公日曆表）匯入明年的國定假日與補班日；失敗會每天再試，連續 3 天失敗會用 LINE 通知管理員。
        {auto.note && (
          <>
            <br />
            {auto.note}
          </>
        )}
      </p>
      <div className="adm-form">
        <label>
          匯入年份
          <select value={year} onChange={(e) => setYear(Number(e.target.value))}>
            {[+today.slice(0, 4), +today.slice(0, 4) + 1, ...(auto.year > +today.slice(0, 4) + 1 ? [auto.year] : [])].map((y) => (
              <option key={y} value={y}>
                {y} 年
              </option>
            ))}
          </select>
        </label>
        <button type="button" className={auto.alert ? "primary" : ""} disabled={busy} onClick={() => void importNow()}>
          {busy ? "匯入中…" : "立即匯入"}
        </button>
        <span className="small muted">只換掉那一年的日期，其他年份不動</span>
      </div>
      <div className="adm-form">
        <label>
          新增日期
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label>
          名稱
          <input value={name} maxLength={20} placeholder="例如：國慶日補假" onChange={(e) => setName(e.target.value)} />
        </label>
        <button type="button" className="primary" onClick={() => void add()}>
          新增
        </button>
        <span className="small muted">共 {s.holidays.length} 天</span>
      </div>
      <details>
        <summary className="small muted">批次匯入一整年（從人事總處辦公日曆表整理後貼上）</summary>
        <p className="muted small">每行一天：日期、空格、名稱，例如「2028-01-03 開國紀念日補假」。只要列平日放假的日子（含補假），週六日不用列。已經在清單裡的日期會更新名稱。</p>
        <textarea rows={6} value={bulk} onChange={(e) => setBulk(e.target.value)} placeholder={"2028-01-03 開國紀念日補假\n2028-01-25 春節"} aria-label="批次匯入國定假日" />
        <button type="button" onClick={() => void importBulk()}>
          匯入
        </button>
      </details>
      {byYear(s.holidays).map(([y, ds]) => (
        <div key={y} className="h-year">
          <b>
            {y} 年（{ds.length} 天）
          </b>
          {ds.map((d) => (
            <DayChip key={d} d={d} name={s.holiday_names[d] ?? ""} past={d < today} onDel={() => void del(d)} />
          ))}
        </div>
      ))}
      {!s.holidays.length && <div className="muted">還沒有國定假日</div>}
    </Card>
  );
}
