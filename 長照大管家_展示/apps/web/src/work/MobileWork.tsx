/** 手機行事曆的「📋 本月工作」分頁（綁定 LINE 的個管師）。同舊系統 schedule_staff.js：
 * 工作統計（點數字篩選）、流程待辦、自己負責的個案（點一下展開：電訪紀錄、記錄電訪、AA02 登打、照顧計畫送出）。 */
import { useCallback, useEffect, useState } from "react";
import { useFeedback } from "../ui/feedback";
import { CaseWorkDetail, FlowCard, FlowForm, WorkBadges, WorkSummary } from "./components";
import { WORK_FILTERS, type FlowsPayload, type Overview } from "./logic";
import type { WorkSource } from "./sources";

export default function MobileWork({ source, onSchedule }: { source: WorkSource; onSchedule: (caseId: number, kind: "home" | "review") => void }) {
  const { toast } = useFeedback();
  const [ov, setOv] = useState<Overview | null>(null);
  const [fl, setFl] = useState<FlowsPayload | null>(null);
  const [filter, setFilter] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    try {
      const [o, f] = await Promise.all([source.overview(), source.flows()]);
      setOv(o);
      setFl(f);
      setErr("");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "讀取失敗");
    }
  }, [source]);
  useEffect(() => void load(), [load]);
  const flowAct = async (id: number, b: Record<string, unknown>, ok = "已更新") => {
    try {
      await source.updateFlow(id, b);
      toast(ok);
      await load();
      return true;
    } catch (e) {
      toast(e instanceof Error ? e.message : "儲存失敗");
      return false;
    }
  };

  if (err) return <div className="card"><div className="msg err">{err}</div></div>;
  if (!ov || !fl) return <div className="empty">讀取中…</div>;
  const rows = ov.cases.filter((c) => !filter || WORK_FILTERS[filter]!(c.work, !!c.next_home));
  return (
    <div className="mw">
      <section className="card">
        <WorkSummary ov={ov} filter={filter} onFilter={setFilter} />
        {ov.summary.nodata > 0 && <p className="small muted">無前期資料 {ov.summary.nodata} 位：請在電腦後台填「上次計畫生效日」</p>}
      </section>
      <section className="card">
        <h2>⏱ 流程待辦（{fl.flows.length}）</h2>
        <p className="small muted">新案、出院準備、派案 B單位、計畫異動、事件；剩 2 個工作日起紅色預警</p>
        {fl.flows.length ? (
          fl.flows.map((f) => <FlowCard key={f.id} f={f} cases={fl.cases} onAction={(b, ok) => flowAct(f.id, b, ok)} />)
        ) : (
          <div className="empty">目前沒有進行中的流程</div>
        )}
        <details className="mt">
          <summary className="small">＋ 新增流程</summary>
          <FlowForm
            p={fl}
            onCreate={async (b) => {
              try {
                await source.createFlow(b);
                toast("已新增");
                await load();
                return true;
              } catch (e) {
                toast(e instanceof Error ? e.message : "新增失敗");
                return false;
              }
            }}
          />
        </details>
      </section>
      <section className="card">
        {rows.length ? (
          rows.map((c) => (
            <div key={c.id} className={`mw-case ${open === c.id ? "on" : ""}`}>
              <button type="button" className="mw-head" aria-expanded={open === c.id} onClick={() => setOpen(open === c.id ? null : c.id)}>
                <b>{c.alias || c.display_name || `個案 #${c.id}`}</b>
                <WorkBadges w={c.work} next={c.next_home} />
              </button>
              {open === c.id && (
                <CaseWorkDetail
                  caseId={c.id}
                  w={c.work}
                  results={ov.call_results}
                  params={ov.params}
                  source={source}
                  onChanged={load}
                  onSchedule={(k) => onSchedule(c.id, k)}
                />
              )}
            </div>
          ))
        ) : (
          <div className="empty">沒有符合的個案</div>
        )}
      </section>
    </div>
  );
}
