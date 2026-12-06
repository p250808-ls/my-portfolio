/** 👥 請假代理（⑦）：設定「誰請假、由誰代理、起訖日、原因」（最長 90 天）；代理人在期間內看得到、處理得到被代理人的個案。
 * 個管師只能設定／取消自己的；管理員可替任何人設定。同舊系統 static/crm.js 的代理段落。 */
import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api";
import type { Me } from "../App";
import { useFeedback } from "../ui/feedback";
import { twToday, type Delegation } from "./logic";

interface StaffLite {
  id: number;
  display_name: string;
  active?: boolean;
}

export default function DelegPage({ me, getToken, staff, onChanged }: { me: Me; getToken: () => Promise<string | null>; staff: StaffLite[]; onChanged: () => void }) {
  const fb = useFeedback();
  const isAdmin = me.role === "admin" && !me.demo;
  const [list, setList] = useState<Delegation[] | null>(null);
  const [err, setErr] = useState("");
  const today = twToday();
  const [from, setFrom] = useState(me.id);
  const [to, setTo] = useState<number | "">("");
  const [start, setStart] = useState(today);
  const [end, setEnd] = useState(today);
  const [reason, setReason] = useState("");
  const call = useCallback(async <T,>(path: string, body?: unknown) => api<T>(path, await getToken(), body), [getToken]);
  const load = useCallback(async () => {
    try {
      setList((await call<{ delegations: Delegation[] }>("/api/delegations")).delegations);
      setErr("");
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "讀取失敗");
    }
  }, [call]);
  useEffect(() => void load(), [load]);

  const active = staff.filter((s) => s.active !== false);
  const toOpts = active.filter((s) => s.id !== me.id || isAdmin);
  const add = async () => {
    if (!to) return fb.toast("請選擇代理人");
    try {
      await call("/api/delegations", { from_staff: from, to_staff: to, starts_on: start, ends_on: end, reason });
      fb.toast("已新增代理");
      setReason("");
      await load();
      onChanged();
    } catch (e) {
      fb.toast(e instanceof ApiError ? e.message : "新增失敗");
    }
  };
  const revoke = async (d: Delegation) => {
    if (!(await fb.confirm(`確定取消這筆代理？\n${d.from_name} → ${d.to_name}（${d.starts_on} ～ ${d.ends_on}）`, "取消代理", true))) return;
    try {
      await call("/api/delegations", { revoke: d.id });
      fb.toast("已取消");
      await load();
      onChanged();
    } catch (e) {
      fb.toast(e instanceof ApiError ? e.message : "取消失敗");
    }
  };

  return (
    <main className="page">
      <section className="card">
        <h2>👥 請假代理</h2>
        <p className="small muted">請假期間，代理人看得到、處理得到請假人員的個案（個案列表的「代理中」）。最長 90 天；個管師只能設定自己的代理人。</p>
        <div className="adm-form">
          <label>
            請假人員
            <select value={from} onChange={(e) => setFrom(Number(e.target.value))} disabled={!isAdmin}>
              {isAdmin ? (
                active.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.display_name}
                  </option>
                ))
              ) : (
                <option value={me.id}>{me.display_name}（自己）</option>
              )}
            </select>
          </label>
          <label>
            代理人
            <select value={to} onChange={(e) => setTo(e.target.value ? Number(e.target.value) : "")}>
              <option value="">（請選擇）</option>
              {toOpts.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.display_name}
                </option>
              ))}
            </select>
          </label>
          <label>
            開始
            <input type="date" value={start} onChange={(e) => setStart(e.target.value)} />
          </label>
          <label>
            結束
            <input type="date" value={end} onChange={(e) => setEnd(e.target.value)} />
          </label>
          <label>
            原因（選填）
            <input value={reason} maxLength={50} onChange={(e) => setReason(e.target.value)} placeholder="例如：特休" />
          </label>
          <button type="button" className="primary" onClick={() => void add()}>
            ＋ 新增代理
          </button>
        </div>
      </section>
      <section className="card">
        <h3>目前與預定的代理</h3>
        {err && <div className="msg err">{err}</div>}
        {list === null ? (
          <div className="muted">載入中…</div>
        ) : !list.length ? (
          <div className="muted">目前沒有代理設定</div>
        ) : (
          <div className="table-wrap">
            <table className="db">
              <thead>
                <tr>
                  <th>請假人員</th>
                  <th>代理人</th>
                  <th>期間</th>
                  <th>原因</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.map((d) => (
                  <tr key={d.id}>
                    <td>{d.from_name}</td>
                    <td>{d.to_name}</td>
                    <td>
                      {d.starts_on} ～ {d.ends_on}
                      {d.starts_on <= today && d.ends_on >= today && <span className="mm-today">代理中</span>}
                    </td>
                    <td>{d.reason}</td>
                    <td>
                      {(isAdmin || d.from_staff === me.id) && (
                        <button type="button" className="danger-text" onClick={() => void revoke(d)}>
                          取消
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}
