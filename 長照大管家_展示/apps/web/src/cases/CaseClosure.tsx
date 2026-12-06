/** 個案結案、重新開案、長者本人（姓名＋出生日期）比對、併入舊個案（2026-11-28 使用者要求；API 在 gateway routes/caseClosure.ts）。 */
import { useCallback, useEffect, useState } from "react";
import { useFeedback } from "../ui/feedback";
import { CLOSE_REASONS, type CaseDetail } from "./logic";

type Case = CaseDetail["case"];
type Call = <T>(path: string, body?: unknown) => Promise<T>;

interface Episode {
  opened_at: string;
  closed_at: string | null;
  close_reason: string | null;
  close_note: string;
  opened_by: string | null;
  closed_by: string | null;
}
interface Match {
  id: number;
  alias?: string;
  display_name?: string;
  closed_at: string | null;
  close_reason?: string | null;
  owner_name: string | null;
  access: boolean;
}
export interface Profile {
  episodes: Episode[];
  matches: Match[];
  future_appts: number;
}

/** 「2026-03-01 10:00」或 ISO 時間 → 2026/3/1 */
export function ymd(s: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s ?? "");
  if (!m) return "";
  if ((s ?? "").includes("T")) {
    const d = new Date(s!);
    const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(d).split("-");
    return `${p[0]}/${+p[1]!}/${+p[2]!}`;
  }
  return `${m[1]}/${+m[2]!}/${+m[3]!}`;
}

export function useProfile(c: Case, call: Call): [Profile | null, () => Promise<void>] {
  const [p, setP] = useState<Profile | null>(null);
  const load = useCallback(async () => {
    try {
      setP(await call<Profile>(`/api/cases/${c.id}/profile`));
    } catch {
      setP(null);
    }
  }, [c.id, call]);
  useEffect(() => {
    void load();
  }, [load, c.closed_at, c.elder_name, c.elder_birth]);
  return [p, load];
}

/** 右側欄最上面：已結案的提示＋重新開案 */
export function ClosedBanner({ c, call, onChanged }: { c: Case; call: Call; onChanged: () => Promise<void> }) {
  const { confirm, toast } = useFeedback();
  if (!c.closed_at) return null;
  const reopen = async () => {
    if (!(await confirm("重新開案？會沿用這位個案原本的資料，電訪、家訪等工作期限從今天重新起算。", "重新開案"))) return;
    try {
      await call(`/api/cases/${c.id}/reopen`, {});
      toast("已重新開案");
      await onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : "重新開案失敗");
    }
  };
  return (
    <div className="cs-closed" role="status">
      <div>
        <b>已結案</b>・{CLOSE_REASONS[c.close_reason ?? ""] ?? ""}・{ymd(c.closed_at)}
        {c.close_note && <div className="small">{c.close_note}</div>}
        <div className="small muted">不列入電訪、家訪等工作；資料都保留。</div>
      </div>
      <button type="button" className="primary" onClick={() => void reopen()}>
        重新開案
      </button>
    </div>
  );
}

/** 長者本人（姓名＋出生日期）、可能是同一位、開結案歷程、結案 */
export function CaseLifecycle({ c, call, profile, onChanged }: { c: Case; call: Call; profile: Profile | null; onChanged: () => Promise<void> }) {
  const { confirm, toast } = useFeedback();
  const [name, setName] = useState(c.elder_name ?? "");
  const [birth, setBirth] = useState(c.elder_birth ?? "");
  const [closing, setClosing] = useState(false);
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  useEffect(() => {
    setName(c.elder_name ?? "");
    setBirth(c.elder_birth ?? "");
    setClosing(false);
  }, [c.id, c.elder_name, c.elder_birth]);

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      toast(ok);
      await onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : "儲存失敗");
    }
  };
  const saveElder = () => act(() => call(`/api/cases/${c.id}`, { elder_name: name, elder_birth: birth }), "已儲存長者資料");
  const close = async () => {
    if (!reason) return toast("請選擇結案原因");
    const fut = profile?.future_appts ?? 0;
    const msg =
      `確定結案（${CLOSE_REASONS[reason]}）？之後不列入電訪、家訪等工作，資料都會保留，可以再重新開案。` +
      (fut ? `\n\n還有 ${fut} 筆未來的行程沒有取消，請到行事曆確認要不要取消。` : "");
    if (!(await confirm(msg, "結案", true))) return;
    await act(() => call(`/api/cases/${c.id}/close`, { reason, note }), "已結案");
    setReason("");
    setNote("");
  };
  const merge = async (m: Match) => {
    const target = m.alias || m.display_name || `#${m.id}`;
    const ok = await confirm(
      `把這筆（${c.alias || c.display_name}）併入「${target}」？\n\n` +
        "這筆的對話、記事、行程、電訪等資料會搬到舊個案，舊個案改用這個 LINE 帳號聯絡" +
        (m.closed_at ? "，並重新開案" : "") +
        "。這筆會結案，留著舊個案原本的 LINE 帳號。",
      "併入舊個案",
      true,
    );
    if (!ok) return;
    try {
      await call(`/api/cases/${c.id}/merge`, { target_id: m.id });
      toast("已併入舊個案");
      location.hash = `#cases:${m.id}`;
    } catch (e) {
      toast(e instanceof Error ? e.message : "合併失敗");
    }
  };
  const dirty = name !== (c.elder_name ?? "") || birth !== (c.elder_birth ?? "");

  return (
    <section className="cs-life" aria-label="長者本人與開結案">
      <h3>長者本人（比對是不是同一位）</h3>
      <div className="cs-elder">
        <input aria-label="長者姓名" placeholder="長者姓名" maxLength={30} value={name} onChange={(e) => setName(e.target.value)} />
        <input aria-label="出生日期" type="date" min="1900-01-01" value={birth} onChange={(e) => setBirth(e.target.value)} />
        <button type="button" disabled={!dirty} onClick={() => void saveElder()}>
          儲存
        </button>
      </div>
      {(c.id_mask || c.roster_at) && (
        <div className="small muted">
          {c.id_mask && <>身分證字號：{c.id_mask}</>}
          {c.roster_at && <>{c.id_mask ? "・" : ""}照管名冊確認：{c.roster_at.slice(0, 10)}</>}
        </div>
      )}
      {profile?.matches.length ? (
        <div className="cs-match" role="note">
          <b>可能是同一位長者：</b>
          <ul>
            {profile.matches.map((m) => (
              <li key={m.id}>
                {m.access ? <a href={`#cases:${m.id}`}>{m.alias || m.display_name || `#${m.id}`}</a> : <span>其他個管師的個案</span>}
                <span className="small muted">
                  {m.closed_at ? `・${ymd(m.closed_at)} 結案${m.close_reason ? `（${CLOSE_REASONS[m.close_reason]}）` : ""}` : "・開案中"}
                  {m.owner_name ? `・負責：${m.owner_name}` : ""}
                </span>
                {m.access && !c.closed_at && (
                  <button type="button" className="link" onClick={() => void merge(m)}>
                    併入這位舊個案
                  </button>
                )}
                {!m.access && <span className="small muted">（要合併請洽管理員）</span>}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {profile && (profile.episodes.length > 1 || profile.episodes[0]?.closed_at) && (
        <>
          <h3>開結案歷程</h3>
          <ol className="cs-eps">
            {profile.episodes.map((e, i) => (
              <li key={i}>
                第 {i + 1} 次：{ymd(e.opened_at)}～{e.closed_at ? ymd(e.closed_at) : "開案中"}
                {e.closed_at && (
                  <span className="small muted">
                    （{CLOSE_REASONS[e.close_reason ?? ""] ?? ""}
                    {e.close_note ? `：${e.close_note}` : ""}
                    {e.closed_by ? `・${e.closed_by}` : ""}）
                  </span>
                )}
              </li>
            ))}
          </ol>
        </>
      )}

      {!c.closed_at &&
        (closing ? (
          <div className="cs-closeform">
            <h3>結案</h3>
            <select aria-label="結案原因" value={reason} onChange={(e) => setReason(e.target.value)}>
              <option value="">選擇結案原因</option>
              {Object.entries(CLOSE_REASONS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <input aria-label="結案說明" placeholder="說明（選填）：例如 轉住長照機構" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
            <div className="btns">
              <button type="button" onClick={() => setClosing(false)}>
                取消
              </button>
              <button type="button" className="danger" onClick={() => void close()}>
                結案
              </button>
            </div>
          </div>
        ) : (
          <button type="button" className="cs-closebtn" onClick={() => setClosing(true)}>
            結案…
          </button>
        ))}
    </section>
  );
}
