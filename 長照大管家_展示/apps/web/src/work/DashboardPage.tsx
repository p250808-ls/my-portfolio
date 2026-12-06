/** 📊 儀表板（管理員）：每位個管師的工作進度、全機構紅色預警、逾期紀錄（本月／近 3 個月，可匯出 CSV）、每日推播預覽。
 * 同舊系統 crm.html 的「儀表板」與管理頁的「推播預覽／傳給自己測試」。
 * 版面：四個頁籤，一次只看一塊；期間與重新整理放最上面共用；記住上次看的頁籤。 */
import { useCallback, useEffect, useState } from "react";
import { api, type GetToken } from "../api";
import { useFeedback } from "../ui/feedback";
import { mmdd, overdueCsv } from "./logic";

interface StaffRow {
  id: number;
  name: string;
  demo: number;
  cases: number;
  alert_urgent: number;
  alert_overdue: number;
  phone_done: number;
  phone_rate: number;
  home_done: number;
  home_due: number;
  home_rate: number | null;
  plan_pending: number;
  keyin_pending: number;
  review_wait: number;
  flows_open: number;
  flows_urgent: number;
  overdue: Record<string, number>;
  overdue_total: number;
}
interface Dash {
  range: string;
  start: string;
  end: string;
  staff: StaffRow[];
  alerts: { case_id: number | null; case_name: string; owner_name: string; label: string; text: string; deadline: string | null; left: number | null; level: string }[];
  overdue: { owner_name: string; case_name: string; kind: string; label: string; deadline: string; done_on: string | null; late_days: number; reason: string }[];
  overdue_kinds: Record<string, string>;
}
interface Preview {
  messages: { staff_id: number; name: string; text: string }[];
  sent: boolean;
}
type DbTab = "progress" | "alerts" | "overdue" | "push";
const TAB_KEY = "db-tab";
const readTab = (): DbTab => {
  try {
    const t = localStorage.getItem(TAB_KEY);
    return t === "alerts" || t === "overdue" || t === "push" ? t : "progress";
  } catch {
    return "progress";
  }
};
const pct = (v: number | null) => (v === null || v === undefined ? "—" : `${v}%`);

export default function DashboardPage({ getToken, onOpenCase }: { getToken: GetToken; onOpenCase: (id: number) => void }) {
  const { toast } = useFeedback();
  const [range, setRange] = useState<"month" | "3m">("month");
  const [d, setD] = useState<Dash | null>(null);
  const [pv, setPv] = useState<Preview | null>(null);
  const [tab, setTabState] = useState<DbTab>(readTab);
  const setTab = (t: DbTab) => {
    setTabState(t);
    try {
      localStorage.setItem(TAB_KEY, t);
    } catch {
      /* 無痕視窗等存不了就算了 */
    }
  };
  const call = useCallback(async <T,>(path: string, body?: unknown) => api<T>(path, await getToken(), body), [getToken]);
  const load = useCallback(async () => {
    try {
      setD(await call<Dash>(`/api/dashboard?range=${range}`));
    } catch (e) {
      toast(e instanceof Error ? e.message : "讀取失敗");
    }
  }, [call, range, toast]);
  useEffect(() => void load(), [load]);
  const push = async (send: boolean) => {
    try {
      setPv(await call<Preview>("/api/push/preview", { send: send ? 1 : 0 }));
      if (send) toast("已傳送測試訊息到您的 LINE");
    } catch (e) {
      toast(e instanceof Error ? e.message : "讀取失敗");
    }
  };
  const csv = () => {
    if (!d) return;
    const rows = [["個管師", "個案", "類別", "項目", "期限", "完成日", "逾期天數", "逾期說明"]].concat(
      d.overdue.map((r) => [r.owner_name, r.case_name, d.overdue_kinds[r.kind] ?? r.kind, r.label, r.deadline, r.done_on ?? "未完成", String(r.late_days), r.reason]),
    );
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([overdueCsv(rows)], { type: "text/csv;charset=utf-8" }));
    a.download = `逾期紀錄_${d.start}_${d.end}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const high = (s: StaffRow) => s.overdue_total >= Math.max(3, s.cases * 0.1);
  // 頁籤上的件數和總數方塊都從 d.alerts 算，數字一定對得起來
  const alertN = d?.alerts.length ?? 0;
  const lateN = d?.alerts.filter((x) => x.level === "overdue").length ?? 0;
  const tabs: [DbTab, string, number | null, boolean][] = [
    ["progress", "工作進度", null, false],
    ["alerts", "紅色預警", d ? alertN : null, alertN > 0],
    ["overdue", "逾期紀錄", d ? d.overdue.length : null, false],
    ["push", "每日推播", null, false],
  ];

  return (
    <main className="page db-page">
      <section className="card">
        <div className="fl-head">
          <h2>📊 儀表板</h2>
          <select aria-label="逾期統計期間" value={range} onChange={(e) => setRange(e.target.value as "month" | "3m")}>
            <option value="month">本月</option>
            <option value="3m">近 3 個月</option>
          </select>
          <button type="button" className="small" onClick={() => void load()}>
            重新整理
          </button>
        </div>
        <div className="db-tabs" role="tablist" aria-label="儀表板分類">
          {tabs.map(([k, label, n, bad]) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
              {label}
              {n !== null && <span className={`db-n${bad ? " bad" : ""}`}>{n}</span>}
            </button>
          ))}
        </div>
        {tab === "push" ? null : !d ? (
          <div className="empty">讀取中…</div>
        ) : tab === "progress" ? (
          <>
            <div className="db-sum">
              <div>
                <span className="small muted">個案</span>
                <b>{d.staff.reduce((a, s) => a + s.cases, 0)}</b>
              </div>
              <div className={alertN ? "bad" : ""}>
                <span className="small muted">紅色預警</span>
                <b>{alertN}</b>
              </div>
              <div className={lateN ? "bad" : ""}>
                <span className="small muted">已逾期</span>
                <b>{lateN}</b>
              </div>
              <div>
                <span className="small muted">流程進行中</span>
                <b>{d.staff.reduce((a, s) => a + s.flows_open, 0)}</b>
              </div>
            </div>
            <div className="db-wrap">
              <table className="db">
                <thead>
                  <tr>
                    <th>個管師</th>
                    <th>個案</th>
                    <th>⚠ 紅色預警</th>
                    <th>已逾期</th>
                    <th>電訪完成</th>
                    <th>家訪完成</th>
                    <th>計畫待送出</th>
                    <th>AA02 待登打</th>
                    <th>等待複評</th>
                    <th>流程進行中</th>
                    <th>
                      逾期次數
                      <br />
                      <span className="small">{d.range === "3m" ? "近 3 個月" : "本月"}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {d.staff.map((s) => (
                    <tr key={s.id} className={s.demo ? "demo" : ""}>
                      <td>{s.name}</td>
                      <td>{s.cases}</td>
                      <td className={s.alert_urgent ? "bad" : "muted"}>{s.alert_urgent}</td>
                      <td className={s.alert_overdue ? "bad" : "muted"}>{s.alert_overdue}</td>
                      <td>
                        {pct(s.phone_rate)}{" "}
                        <span className="small muted">
                          {s.phone_done}/{s.cases}
                        </span>
                      </td>
                      <td>
                        {pct(s.home_rate)}{" "}
                        <span className="small muted">
                          {s.home_done}/{s.home_due}
                        </span>
                      </td>
                      <td>{s.plan_pending}</td>
                      <td>{s.keyin_pending}</td>
                      <td>{s.review_wait}</td>
                      <td>
                        {/* 數字和「N 紅」同一列、垂直置中（2026-11-29 使用者回報上下錯開） */}
                        <span className="db-flow">
                          {s.flows_open}
                          {s.flows_urgent > 0 && <span className="wk bad">{s.flows_urgent} 紅</span>}
                        </span>
                      </td>
                      <td
                        className={high(s) ? "db-high" : ""}
                        title={Object.entries(s.overdue)
                          .filter(([, n]) => n)
                          .map(([k, n]) => `${d.overdue_kinds[k]} ${n}`)
                          .join("、")}
                      >
                        {s.overdue_total}
                        {high(s) ? " ⚠ 偏高" : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : tab === "alerts" ? (
          d.alerts.length ? (
            <div className="db-wrap">
              <table className="db">
                <thead>
                  <tr>
                    <th>急迫</th>
                    <th>個管師</th>
                    <th>個案</th>
                    <th>工作</th>
                    <th>期限</th>
                  </tr>
                </thead>
                <tbody>
                  {d.alerts.slice(0, 300).map((x, i) => (
                    <tr key={i}>
                      <td>
                        <span className="wk bad">{x.level === "overdue" ? "已逾期" : x.left ? `剩 ${x.left} 天` : "⚠"}</span>
                      </td>
                      <td>{x.owner_name}</td>
                      <td>
                        {x.case_id ? (
                          <button type="button" className="link" onClick={() => onOpenCase(x.case_id!)}>
                            {x.case_name}
                          </button>
                        ) : (
                          x.case_name
                        )}
                      </td>
                      <td>
                        {x.label}
                        {x.text && <div className="small muted">{x.text}</div>}
                      </td>
                      <td>{mmdd(x.deadline)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="muted">目前沒有紅色預警 👍</div>
          )
        ) : (
          <>
            <div className="fl-head">
              <span className="small muted">
                {d.start.replaceAll("-", "/")}～{d.end.replaceAll("-", "/")}，共 {d.overdue.length} 件
              </span>
              <button type="button" className="small" disabled={!d.overdue.length} onClick={csv}>
                匯出 CSV
              </button>
            </div>
            {d.overdue.length ? (
              <div className="db-wrap">
                <table className="db">
                  <thead>
                    <tr>
                      <th>個管師</th>
                      <th>個案</th>
                      <th>項目</th>
                      <th>期限</th>
                      <th>完成日</th>
                      <th>逾期天數</th>
                      <th>逾期說明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.overdue.slice(0, 500).map((r, i) => (
                      <tr key={i}>
                        <td>{r.owner_name}</td>
                        <td>{r.case_name}</td>
                        <td>{r.label}</td>
                        <td>{mmdd(r.deadline)}</td>
                        <td>{r.done_on ? mmdd(r.done_on) : <span className="cs-err">未完成</span>}</td>
                        <td>{r.late_days}</td>
                        <td className="small">{r.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="muted">這段期間沒有逾期紀錄</div>
            )}
          </>
        )}
        {tab === "push" && (
          <>
            <div className="fl-head">
              <button type="button" className="small" onClick={() => void push(false)}>
                預覽今天的推播
              </button>
              <button type="button" className="small" onClick={() => void push(true)}>
                傳一則測試給自己
              </button>
            </div>
            <p className="small muted">
              每個工作日早上（預設 08:30，2 小時內補送）用 LINE 推播紅色預警：個管師收自己的個案、管理員收全機構（每人最多 8 件）。不含虛擬個案；要先綁定 LINE 才收得到。
            </p>
            {pv &&
              (pv.messages.length ? (
                pv.messages.map((m) => (
                  <details key={m.staff_id} className="mt">
                    <summary>
                      {m.name || `#${m.staff_id}`}（{m.text.split("\n").length} 行）
                    </summary>
                    <pre className="pu-pre">{m.text}</pre>
                  </details>
                ))
              ) : (
                <div className="muted small">今天沒有人會收到推播（沒有紅色預警，或還沒有人綁定 LINE）。</div>
              ))}
          </>
        )}
      </section>
    </main>
  );
}
