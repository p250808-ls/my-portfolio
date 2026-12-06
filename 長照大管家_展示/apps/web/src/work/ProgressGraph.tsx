/** 個案流程進度圖（docs/18，2026-12-02）：像 GitHub Actions 的流程圖，一眼看出走到哪一步。
 * 每一格標日期（完成日、約定日、期限與剩幾天、已等天數）；點一格看說明、連到行事曆／個案計畫／流程頁，
 * 有日期的可以用月曆選日期修改（不用手打）。電腦版橫向排，手機版直向排（styles.css 的 .pg-*）。 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useFeedback } from "../ui/feedback";
import { editRequest, md, progressCount, splitItems, stepActions, stepClass, stepHref, stepLine, type ProgressPayload, type Step, type Track } from "./progress";

type Call = <T>(path: string, body?: unknown) => Promise<T>;

interface Props {
  caseId: number;
  call: Call;
  /** 展示帳號：只能看 */
  readOnly?: boolean;
  /** 只畫這筆流程（流程頁用）；沒有對應的流程（例如派案 B單位）就畫全部 */
  flowId?: number;
  /** 日期改了以後（例如通知外層重新整理） */
  onChanged?: () => void;
  /** 有流程時才顯示的標題 */
  title?: string;
}

const ICON: Record<string, string> = { done: "✓", current: "●", booked: "◷", wait: "", nodate: "!", todo: "" };

export default function ProgressGraph({ caseId, call, readOnly, flowId, onChanged, title }: Props) {
  const { toast } = useFeedback();
  const [p, setP] = useState<ProgressPayload | null>(null);
  const [open, setOpen] = useState<string | null>(null); // 「流程|步驟」
  const load = useCallback(async () => {
    try {
      setP(await call<ProgressPayload>(`/api/cases/${caseId}/progress`));
    } catch (e) {
      toast(e instanceof Error ? e.message : "讀取進度失敗");
    }
  }, [call, caseId, toast]);
  useEffect(() => {
    setOpen(null);
    void load();
  }, [load]);

  if (!p || !p.tracks.length) return null;
  const mine = flowId ? p.tracks.filter((t) => t.flow_id === flowId) : [];
  const tracks = mine.length ? mine : p.tracks;

  const find = (id: string): [Track, Step] | null => {
    const [tk, sk] = id.split("|");
    const t = tracks.find((x) => x.key === tk);
    const all = t ? t.steps.flatMap((s) => [s, ...(s.children ?? [])]) : [];
    const s = all.find((x) => x.key === sk);
    return t && s ? [t, s] : null;
  };
  const sel = open ? find(open) : null;

  const node = (t: Track, s: Step) => {
    const id = `${t.key}|${s.key}`;
    const line = stepLine(s);
    return (
      <button
        type="button"
        key={s.key}
        className={`pg-node ${stepClass(s)}${open === id ? " on" : ""}`}
        aria-expanded={open === id}
        onClick={() => setOpen((o) => (o === id ? null : id))}
      >
        <span className="pg-t">
          <span className="pg-dot" aria-hidden="true">
            {ICON[s.state]}
          </span>
          {s.label}
        </span>
        {line && <span className="pg-s">{line}</span>}
      </button>
    );
  };

  return (
    <div className="pg">
      {title && <h3>{title}</h3>}
      {tracks.map((t) => {
        const [n, all] = progressCount(t);
        return (
          <section key={t.key} className="pg-track" aria-label={`${t.label}進度`}>
            <div className="pg-head">
              <b>{t.label}</b>
              <span className="muted small">{t.done ? "已完成" : `${n}／${all}`}</span>
            </div>
            <div className="pg-row">
              {t.steps.map((s, i) => (
                <div key={s.key} className={`pg-cell${i ? "" : " first"}${t.steps[i - 1]?.state === "done" ? " ok" : ""}`}>
                  {s.children?.length ? (
                    <div className="pg-fork">
                      {node(t, s)}
                      <div className="pg-branches">{s.children.map((c) => node(t, c))}</div>
                    </div>
                  ) : (
                    node(t, s)
                  )}
                </div>
              ))}
            </div>
          </section>
        );
      })}
      {sel && (
        <StepDetail
          key={open}
          t={sel[0]}
          s={sel[1]}
          caseId={caseId}
          today={p.today}
          readOnly={!!readOnly}
          call={call}
          onClose={() => setOpen(null)}
          onSaved={async () => {
            await load();
            onChanged?.();
          }}
        />
      )}
    </div>
  );
}

const STATE_TEXT: Record<string, string> = {
  done: "已完成",
  current: "進行中",
  booked: "已約",
  wait: "等待中",
  nodate: "沒有日期",
  todo: "還沒到",
};
const LINK_TEXT: Record<string, string> = { schedule: "到行事曆", plans: "到個案計畫", flows: "到流程頁" };

/** 日期：只能從月曆選，不用手打（2026-12-02 使用者要求）。 */
function DatePick({ label, value, max, onChange }: { label: string; value: string; max?: string; onChange: (v: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <label>
      {label}
      <input
        ref={input}
        type="date"
        value={value}
        max={max}
        onChange={(e) => onChange(e.target.value)}
        onClick={() => input.current?.showPicker?.()}
        onKeyDown={(e) => {
          if (e.key !== "Tab" && e.key !== "Escape") e.preventDefault();
          if (e.key === "Enter" || e.key === " ") input.current?.showPicker?.();
        }}
      />
    </label>
  );
}

function StepDetail(o: { t: Track; s: Step; caseId: number; today: string; readOnly: boolean; call: Call; onClose: () => void; onSaved: () => Promise<void> }) {
  const { t, s, caseId, today, readOnly, call } = o;
  const { toast } = useFeedback();
  const prev = t.steps[t.steps.indexOf(s) - 1];
  const [value, setValue] = useState(s.date ?? "");
  const [sendOn, setSendOn] = useState(today);
  const [effective, setEffective] = useState("");
  const [approvedOn, setApprovedOn] = useState(prev?.date ?? today);
  const [items, setItems] = useState("");
  const [who, setWho] = useState("");
  const [planned, setPlanned] = useState("");
  const [text, setText] = useState("");
  const [reason, setReason] = useState("");
  const [needReason, setNeedReason] = useState(false);
  const [busy, setBusy] = useState(false);
  const href = stepHref(s, caseId);
  const acts = readOnly ? [] : stepActions(t, s, today);
  // 送出計畫有自己的表單（送出日＋生效日），不再顯示一般的改日期
  const canEdit = !!s.edit && !readOnly && !acts.includes("send");

  /** 送出請求、提示、重新整理；逾期要說明時顯示說明欄。 */
  const run = async (path: string, body: Record<string, unknown>, ok: string) => {
    setBusy(true);
    try {
      await call(path, body);
      toast(ok);
      await o.onSaved();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "儲存失敗";
      if (msg.includes("逾期說明")) setNeedReason(true);
      toast(msg);
    } finally {
      setBusy(false);
    }
  };
  const save = (v: string) => {
    const req = s.edit ? editRequest(s.edit, caseId, v, reason) : null;
    if (req) void run(req[0], req[1], v ? "已更新日期" : "已清除日期");
  };
  const reasonBox = needReason && <input placeholder="逾期說明（評鑑會看）" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />;
  const plan = s.edit?.via === "plan" ? s.edit : null;

  return (
    <div className="pg-detail" role="region" aria-label={`${t.label}：${s.label}`}>
      <div className="pg-detail-head">
        <b>
          {t.label}・{s.label}
        </b>
        <span className="muted small">
          {STATE_TEXT[s.state]}
          {s.manual ? "（手動填的日期）" : ""}
        </span>
        <button type="button" className="pg-x" aria-label="關閉" onClick={o.onClose}>
          ×
        </button>
      </div>
      <div className="small">
        {s.date && <div>日期：{md(s.date)}</div>}
        {s.deadline && <div>期限：{md(s.deadline)}</div>}
        {s.sub && <div>{s.sub}</div>}
      </div>

      {/* 第二階段：直接做這一步 */}
      {acts.includes("book") && (
        <div className="pg-edit">
          <button type="button" className="primary" onClick={() => (location.hash = `#schedule:${caseId}:new-home`)}>
            📅 排家訪
          </button>
          <span className="muted small">打開行事曆的新增表單，個案已帶好</span>
        </div>
      )}
      {acts.includes("visit_done") && (
        <div className="pg-edit">
          <button type="button" className="primary" disabled={busy} onClick={() => void run(`/api/appointments/${s.appt_id}`, { status: "done", allow_overlap: true }, "已標記家訪完成")}>
            ✓ 家訪完成
          </button>
        </div>
      )}
      {acts.includes("send") && plan && (
        <div className="pg-edit">
          <DatePick label="送出日" value={sendOn} max={today} onChange={setSendOn} />
          <DatePick label="生效日（選填）" value={effective} onChange={setEffective} />
          {reasonBox}
          <button
            type="button"
            className="primary"
            disabled={busy || !sendOn}
            onClick={() =>
              void run(`/api/appointments/${plan.appt_id}/plan`, { plan_sent_on: sendOn, plan_effective: effective || null, late_reason: reason }, "已記錄送出計畫")
            }
          >
            送出計畫
          </button>
        </div>
      )}
      {acts.includes("create_refer") && (
        <div className="pg-edit">
          <DatePick label="照專核定日" value={approvedOn} max={today} onChange={setApprovedOn} />
          <input placeholder="要派案的服務，例如：居家服務、交通接送" value={items} maxLength={300} onChange={(e) => setItems(e.target.value)} />
          <button
            type="button"
            className="primary"
            disabled={busy || !approvedOn || !splitItems(items).length}
            onClick={() => void run("/api/flows", { kind: "refer_b", case_id: caseId, start_on: approvedOn, items: splitItems(items) }, "已建立派案 B單位流程")}
          >
            建立派案流程
          </button>
        </div>
      )}
      {acts.includes("refer_today") && (
        <div className="pg-edit">
          <button type="button" className="primary" disabled={busy} onClick={() => save(today)}>
            ✓ 今天已派案
          </button>
        </div>
      )}
      {acts.includes("log_call") && (
        <div className="pg-edit">
          <input placeholder="聯繫對象，例如：醫院社工" value={who} maxLength={40} onChange={(e) => setWho(e.target.value)} />
          <DatePick label="預定出院日（選填）" value={planned} onChange={setPlanned} />
          <input placeholder="內容" value={text} maxLength={300} onChange={(e) => setText(e.target.value)} />
          <button
            type="button"
            className="primary"
            disabled={busy || (!planned && !text.trim())}
            onClick={() => void run(`/api/flows/${t.flow_id}`, { action: "log", who, planned_on: planned || null, text }, "已記錄電話聯繫")}
          >
            記錄電話聯繫
          </button>
        </div>
      )}

      {canEdit && (
        <div className="pg-edit">
          <DatePick label={s.date ? "改日期" : "填日期"} value={value} max={today} onChange={setValue} />
          {reasonBox}
          <button type="button" disabled={busy || !value || value === s.date} onClick={() => save(value)}>
            儲存日期
          </button>
          {s.edit?.via === "manual" && s.manual && (
            <button type="button" disabled={busy} onClick={() => save("")}>
              清除
            </button>
          )}
        </div>
      )}
      {href && (
        <a className="pg-link" href={href}>
          {LINK_TEXT[s.link!]} →
        </a>
      )}
    </div>
  );
}
