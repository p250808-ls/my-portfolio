/** ⚙️ 管理頁：稽核紀錄（docs/15 C3 從 AdminPage 拆出）。
 * 2026-11-29 使用者要求：平常收起來，點開才讀資料（收合由 AdminPage 統一處理，見 shared.tsx 的 Card）。 */
import { useEffect, useState } from "react";

import { ACTIONS, type AuditRow, type StaffRow } from "../logic";
import { Card, useCardOpen, type Call } from "./shared";

export function Audit({ call }: { call: Call }) {
  const open = useCardOpen("audit");
  const [rows, setRows] = useState<AuditRow[] | null>(null);
  const [who, setWho] = useState("");
  const [staff, setStaff] = useState<StaffRow[]>([]);
  // 2026-11-30：卡片開著時改了人員姓名，要能重新讀取（人員欄一律顯示「目前」的姓名，以人員編號對應）
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!open) return;
    void call<{ staff: StaffRow[] }>("/api/staff").then(
      (r) => setStaff(r.staff),
      () => setStaff([]),
    );
  }, [call, open, tick]);
  useEffect(() => {
    if (!open) return;
    void call<{ audit: AuditRow[] }>(`/api/audit${who ? `?staff_id=${who}` : ""}`).then(
      (r) => setRows(r.audit),
      () => setRows([]),
    );
  }, [call, who, open, tick]);
  return (
    <Card id="audit" title="稽核紀錄（最近 300 筆）">
      {rows === null && <div className="muted">載入中…</div>}
      <label className="adm-inline">
        人員
        <select value={who} onChange={(e) => setWho(e.target.value)}>
          <option value="">全部</option>
          {staff.map((s) => (
            <option key={s.id} value={s.id}>
              {s.display_name}
            </option>
          ))}
        </select>
        <button type="button" className="small" onClick={() => setTick((n) => n + 1)}>
          重新整理
        </button>
      </label>
      <p className="muted small">人員欄顯示目前的姓名（以人員編號對應，改名後舊紀錄也會跟著更新）；改名的前後內容記在「修改人員」的說明裡。</p>
      <div className="table-wrap">
        <table className="db">
          <thead>
            <tr>
              <th>時間</th>
              <th>人員</th>
              <th>動作</th>
              <th>個案</th>
              <th>說明</th>
            </tr>
          </thead>
          <tbody>
            {(rows ?? []).map((a) => (
              <tr key={a.id}>
                <td className="nowrap">{a.created_at.replace("T", " ")}</td>
                <td className="nowrap">
                  {a.staff_name || "—"}
                  {a.staff_id ? <span className="muted small"> #{a.staff_id}</span> : null}
                </td>
                <td>{ACTIONS[a.action] ?? a.action}</td>
                <td>{a.case_alias || a.case_name || ""}</td>
                <td className="small muted">{a.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

