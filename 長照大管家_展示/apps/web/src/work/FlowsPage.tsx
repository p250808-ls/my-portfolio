/** ⏱ 流程（後台頁籤）：新案、出院準備、派案 B單位、計畫異動通知、事件。同舊系統 crm.html 的「流程」。
 * 原則：一開始就倒數，剩 2 個工作日起紅色預警（出院準備是 3 個日曆日）；逾期只是紀錄。
 * 版面：每筆流程平常只顯示一行（種類、姓名、剩幾天、負責人），點一下才展開細節，一次只開一筆；新增表單平常收起。 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useFeedback } from "../ui/feedback";
import { FlowCard, FlowForm } from "./components";
import ProgressGraph from "./ProgressGraph";
import type { FlowsPayload } from "./logic";
import type { WorkSource } from "./sources";

interface Props {
  source: WorkSource;
  isAdmin: boolean;
  staff: { id: number; display_name: string; active?: boolean }[];
  presetCase?: number | null;
  /** 呼叫 API（流程展開時畫個案的進度圖）；沒有就不畫 */
  call?: <T>(path: string, body?: unknown) => Promise<T>;
  readOnly?: boolean;
}

export default function FlowsPage({ source, isAdmin, staff, presetCase, call, readOnly }: Props) {
  const { toast } = useFeedback();
  const [done, setDone] = useState(false);
  const [owner, setOwner] = useState(0);
  const [p, setP] = useState<FlowsPayload | null>(null);
  const [openId, setOpenId] = useState<number | null>(null); // 展開中的流程（打開頁面時全部收起）
  const [adding, setAdding] = useState(Boolean(presetCase)); // 從個案頁帶個案過來時直接打開新增表單
  const load = useCallback(async () => {
    try {
      setP(await source.flows({ done, owner }));
    } catch (e) {
      toast(e instanceof Error ? e.message : "讀取失敗");
    }
  }, [source, done, owner, toast]);
  useEffect(() => void load(), [load]);
  useEffect(() => {
    if (presetCase) setAdding(true);
  }, [presetCase]);
  const act = useCallback(
    async (id: number, b: Record<string, unknown>, ok = "已更新") => {
      try {
        await source.updateFlow(id, b);
        toast(ok);
        await load();
        return true;
      } catch (e) {
        toast(e instanceof Error ? e.message : "儲存失敗");
        return false;
      }
    },
    [source, load, toast],
  );
  const owners = useMemo(() => staff.filter((s) => s.active !== false), [staff]);

  return (
    <main className="page fl-page">
      {adding && (
        <section className="card">
          <div className="fl-head">
            <h2>＋ 新增流程</h2>
            <button type="button" className="small" onClick={() => setAdding(false)}>
              收起
            </button>
          </div>
          {p ? (
            <FlowForm
              key={presetCase ?? 0}
              p={p}
              presetCase={presetCase}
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
          ) : (
            <div className="empty">讀取中…</div>
          )}
          <p className="small muted">
            新案：收到派案日隔天起 3 個工作日內完成家訪並送出照顧計畫（同一位個案之後有家訪且送出計畫會自動完成）。出院準備：實際出院日隔天起 3 天內（不分假日）。
            派案 B單位／計畫異動：照專核定（簽核）日隔天起 5 個工作日內，每一項各自勾選。
          </p>
        </section>
      )}
      <section className="card">
        <div className="fl-head">
          <h2>{done ? "全部流程（含已完成）" : `進行中的流程（${p?.flows.length ?? "…"}）`}</h2>
          <label className="small">
            <input type="checkbox" checked={done} onChange={(e) => setDone(e.target.checked)} /> 含已完成
          </label>
          {isAdmin && (
            <select aria-label="個管師" value={owner} onChange={(e) => setOwner(Number(e.target.value))}>
              <option value={0}>全部個管師</option>
              {owners.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.display_name}
                </option>
              ))}
            </select>
          )}
          {!adding && (
            <button type="button" className="primary fl-add" onClick={() => setAdding(true)}>
              ＋ 新增流程
            </button>
          )}
        </div>
        {p && p.flows.length === 0 && <div className="empty">目前沒有進行中的流程</div>}
        {p?.flows.map((f) => (
          <div key={f.id}>
            <FlowCard
              f={f}
              cases={p.cases}
              showOwner={isAdmin}
              expanded={openId === f.id}
              onToggle={() => setOpenId((o) => (o === f.id ? null : f.id))}
              onAction={(b, ok) => act(f.id, b, ok)}
            />
            {openId === f.id && call && f.case_id && (
              <ProgressGraph caseId={f.case_id} flowId={f.id} call={call} readOnly={readOnly} onChanged={() => void load()} />
            )}
          </div>
        ))}
      </section>
    </main>
  );
}
