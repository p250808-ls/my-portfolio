/** 行程的新增／修改表單（行事曆、週行事曆共用；docs/15 C3 從 SchedulePage 拆出）。 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useFeedback } from "../ui/feedback";
import { apptName, caseLabel, DURATIONS, formError, KIND_UI, remindPreview, type Appt, type CaseOpt, type Meta } from "./logic";

// ---------------- 編輯表單 ----------------
export interface EditorProps {
  appt: Appt | null;
  day: string;
  time?: string;
  /** 新增時預設的類型（週行事曆從「待排入」拖過來：家訪／複評） */
  kind0?: Appt["kind"];
  /** 修改時把日期改成這一天（週行事曆把行程拖到別天） */
  moveTo?: string;
  meta: Meta;
  cases: CaseOpt[];
  caseOnly: number | null;
  readOnly: boolean;
  onClose: () => void;
  onSave: (id: number | null, data: Record<string, unknown>) => Promise<void>;
  onDelete: (a: Appt) => Promise<void>;
}

export function Editor({ appt: a, day, time, kind0, moveTo, meta, cases, caseOnly, readOnly, onClose, onSave, onDelete }: EditorProps) {
  const { toast } = useFeedback();
  const [kind, setKind] = useState<Appt["kind"]>(a?.kind ?? kind0 ?? "review");
  const [caseId, setCaseId] = useState<number | null>(a ? a.case_id : caseOnly);
  const [person, setPerson] = useState(a?.person ?? "");
  const [date, setDate] = useState(a ? (moveTo ?? a.starts_at.slice(0, 10)) : day);
  const [tm, setTm] = useState(a ? a.starts_at.slice(11, 16) : (time ?? "10:00"));
  const [dur, setDur] = useState(String(a?.duration ?? 60));
  const [place, setPlace] = useState(a?.place || meta.places[0] || "");
  const [status, setStatus] = useState<string>(a ? (a.status === "requested" ? "confirmed" : a.status) : "confirmed");
  const [note, setNote] = useState(a?.note ?? "");
  const [staffNote, setStaffNote] = useState(a?.staff_note ?? "");
  const [r1, setR1] = useState(a ? String(a.remind1 ?? "") : "1440"); // 新增時預設前一天提醒一次
  const [r2, setR2] = useState(a ? String(a.remind2 ?? "") : "");
  const [notify, setNotify] = useState(true);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const ui = KIND_UI[kind];
  const lockedCase = !!a?.case_id; // 已連結的行程不能改成別人（避免通知寄錯人）
  const picked = caseId ? cases.find((c) => c.id === caseId) : undefined;
  const demoCase = picked?.demo === 1;
  const noLine = picked?.no_line === true; // 未加 LINE（照管名冊匯入）
  const quiet = demoCase || noLine;
  const canLine = !!caseId && !quiet; // 虛擬個案的 LINE 帳號是假的
  const pickedName = caseId ? (picked ? caseLabel(picked) : a ? apptName(a) : `#${caseId}`) : "";
  const matches = useMemo(() => {
    const s = q.trim().toLowerCase();
    return cases.filter((c) => !s || [c.alias, c.display_name].some((x) => (x || "").toLowerCase().includes(s))).slice(0, 30);
  }, [cases, q]);
  const durations = DURATIONS.map(String);
  if (!durations.includes(dur)) durations.push(dur);
  const places = meta.places.includes(place) || !place ? meta.places : [...meta.places, place];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const preview = canLine
    ? ([
        ["第一次", +r1],
        ["第二次", +r2],
      ] as const)
        .filter((x) => x[1])
        .map(([n, m]) => `${n} ${remindPreview(date, tm, m, meta.remind_window)}`)
    : [];
  const [w0, w1] = meta.remind_window;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const bad = formError(kind, caseId, person);
    if (bad) return toast(bad);
    const data: Record<string, unknown> = {
      kind,
      person: kind === "review" ? "" : person.trim(),
      starts_at: `${date} ${tm}`,
      duration: +dur,
      place,
      status,
      note: note.trim(),
      staff_note: staffNote.trim(),
      remind1: quiet ? null : +r1 || null,
      remind2: quiet ? null : +r2 || null,
      notify: canLine && notify,
    };
    if (caseId && !lockedCase) data.case_id = caseId;
    setBusy(true);
    try {
      await onSave(a?.id ?? null, data);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <form className="dialog sc-editor" onSubmit={(e) => void submit(e)} aria-label={a ? "修改行程" : "新增行程"}>
        <div className="side-head">
          <h3>{a ? `修改行程・${apptName(a)}` : "新增行程"}</h3>
          <button type="button" className="link" onClick={onClose}>
            關閉
          </button>
        </div>
        {readOnly && <div className="msg warn">展示帳號：可以試用各項功能，但不會儲存</div>}
        {a?.status === "requested" && (
          <div className="msg">個案申請的時段：儲存為「已確認」就會通知個案；也可以直接改成其他時間再確認。</div>
        )}
        <span className="lbl">類型</span>
        <div className="cs-seg" role="radiogroup" aria-label="類型">
          {(Object.keys(KIND_UI) as Appt["kind"][]).map((k) => (
            <button key={k} type="button" role="radio" aria-checked={kind === k} className={kind === k ? "on" : ""} onClick={() => setKind(k)}>
              {meta.kinds[k] ?? k}
            </button>
          ))}
        </div>
        {ui.person && (
          <label className="lbl">
            {ui.person}
            <input value={person} maxLength={40} placeholder={ui.personPh} onChange={(e) => setPerson(e.target.value)} />
          </label>
        )}
        <span className="lbl">{ui.caseLbl}</span>
        {caseId ? (
          <div className="sc-picked">
            <b>{pickedName}</b>
            {!lockedCase && (
              <button type="button" className="link" onClick={() => setCaseId(null)}>
                改選
              </button>
            )}
          </div>
        ) : (
          <div className="sc-combo">
            <input value={q} placeholder="輸入名稱篩選個案" onChange={(e) => setQ(e.target.value)} aria-label="篩選個案" />
            <ul className="sc-list" role="listbox">
              {matches.length ? (
                matches.map((c) => (
                  <li key={c.id}>
                    <button type="button" onClick={() => setCaseId(c.id)}>
                      {c.alias || c.display_name || `#${c.id}`}
                      <small>
                        {c.alias ? c.display_name : ""}
                        {c.owner_name ? `・${c.owner_name}` : ""}
                      </small>
                    </button>
                  </li>
                ))
              ) : (
                <li className="none">找不到符合的個案</li>
              )}
            </ul>
          </div>
        )}
        <div className="sc-row">
          <label className="lbl">
            日期
            <input type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <label className="lbl">
            時間
            <input type="time" required step={300} min={meta.hours[0]} max={meta.hours[1]} value={tm} onChange={(e) => setTm(e.target.value)} />
          </label>
          <label className="lbl">
            時長
            <select value={dur} onChange={(e) => setDur(e.target.value)}>
              {durations.map((d) => (
                <option key={d} value={d}>
                  {d} 分鐘
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="sc-row">
          <label className="lbl">
            方式
            <select value={place} onChange={(e) => setPlace(e.target.value)}>
              {places.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </label>
          <label className="lbl">
            狀態
            <select value={status} onChange={(e) => setStatus(e.target.value)}>
              {Object.entries(meta.status).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="lbl">
          備註（個案看得到）
          <textarea rows={2} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        <label className="lbl">
          內部備註（只有個管師看得到）
          <textarea rows={2} maxLength={1000} value={staffNote} onChange={(e) => setStaffNote(e.target.value)} />
        </label>
        <div className="sc-row">
          {(
            [
              ["第一次提醒", r1, setR1],
              ["第二次提醒", r2, setR2],
            ] as const
          ).map(([lbl, v, set]) => (
            <label key={lbl} className="lbl">
              {lbl}
              <select value={v} disabled={!canLine} onChange={(e) => set(e.target.value)}>
                <option value="">不提醒</option>
                {Object.entries(meta.remind_options).map(([k, t]) => (
                  <option key={k} value={k}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
        <p className="small muted">
          {demoCase
            ? "虛擬個案：不會用 LINE 通知或提醒（展示資料的 LINE 帳號是假的）。"
            : noLine
            ? "這位個案未加 LINE：不會用 LINE 通知或提醒，請用電話聯絡。"
            : caseId
            ? (preview.length ? `預計送出：${preview.join("；")}。` : "") +
              `提醒只在 ${w0}～${w1} 送出，落在夜間會提前到前一晚 ${w1}；用推送，計入每月訊息則數。`
            : "沒有連結 LINE 好友，無法通知或提醒。"}
        </p>
        <label className="check">
          <input type="checkbox" checked={notify && canLine} disabled={!canLine} onChange={(e) => setNotify(e.target.checked)} />
          用 LINE 通知個案（安排、確認、改時間、取消時送出卡片）{demoCase ? "・虛擬個案不會通知" : noLine ? "・未加 LINE" : ""}
        </label>
        <div className="btns">
          {a && (
            <button type="button" className="danger" onClick={() => void onDelete(a)}>
              刪除
            </button>
          )}
          <button type="button" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "儲存中…" : "儲存"}
          </button>
        </div>
      </form>
    </div>
  );
}
