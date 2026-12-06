/** 💬 個案（後台頁籤）。功能同舊系統 crm.html 的「個案」：
 * 左：範圍／狀態／標籤／搜尋 → 個案列表（每 10 秒更新）；中：對話（每 5 秒更新、往前載入、圖片與檔案）＋回覆（免費回覆倒數、超時確認推送）；
 * 右：狀態、備註名稱、負責人員（管理員）、標籤、記事本。手機寬度改成「列表 ↔ 對話」切換。 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, type GetToken } from "../api";
import { useFeedback } from "../ui/feedback";
import { WorkBadges, WorkSummary } from "../work/components";
import { WORK_FILTERS, type Overview } from "../work/logic";
import { backofficeWork } from "../work/sources";
import { caseName, fmtTime, isSeen, scopesFor, type CaseDetail, type CaseRow, type Message, type Scope, type Tag } from "./logic";
import { Avatar, CHAT_EVERY, type CasesMe, LIST_EVERY, type StaffItem, StatusChip, TagChip } from "./CaseParts";
import { Chat } from "./CaseChat";
import { Side } from "./CaseSide";
import { PaneGrips, usePanes } from "./PaneGrips";
export { type CasesMe } from "./CaseParts";

export default function CasesPage({ me, getToken, openId = null }: { me: CasesMe; getToken: GetToken; openId?: number | null }) {
  const { toast } = useFeedback();
  const [scope, setScope] = useState<Scope>("mine");
  const [status, setStatus] = useState("");
  const [tag, setTag] = useState(0);
  const [q, setQ] = useState("");
  const [qDebounced, setQDebounced] = useState("");
  const [cases, setCases] = useState<CaseRow[] | null>(null);
  const [tags, setTags] = useState<Tag[]>([]);
  const [staff, setStaff] = useState<StaffItem[]>([]);
  const [current, setCurrent] = useState<number | null>(openId);
  const [detail, setDetail] = useState<CaseDetail | null>(null);
  const [older, setOlder] = useState<Message[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [quota, setQuota] = useState<{ available: boolean; used?: number; type?: string; value?: number } | null>(null);
  const isAdmin = me.role === "admin" && !me.demo;
  const [ov, setOv] = useState<Overview | null>(null);
  const [wFilter, setWFilter] = useState<string | null>(null);
  const [wOwner, setWOwner] = useState(0);
  const box = useRef<HTMLElement>(null);
  const hasSide = Boolean(detail && current !== null);
  const panes = usePanes(box, hasSide);

  const call = useCallback(async <T,>(path: string, body?: unknown) => api<T>(path, await getToken(), body), [getToken]);
  const work = useMemo(() => backofficeWork(getToken), [getToken]);
  const loadWork = useCallback(async () => {
    try {
      setOv(await work.overview("", wOwner));
    } catch {
      /* 統計讀不到不影響個案列表 */
    }
  }, [work, wOwner]);
  useEffect(() => void loadWork(), [loadWork]);
  const workBy = useMemo(() => new Map((ov?.cases ?? []).map((c) => [c.id, c])), [ov]);

  // ---------- 列表 ----------
  useEffect(() => {
    const t = window.setTimeout(() => setQDebounced(q.trim()), 300);
    return () => window.clearTimeout(t);
  }, [q]);

  const loadCases = useCallback(async () => {
    const p = new URLSearchParams({ scope, status, tag: String(tag || 0), q: qDebounced });
    try {
      setCases((await call<{ cases: CaseRow[] }>(`/api/cases?${p}`)).cases);
    } catch {
      /* 自動更新失敗就等下一次 */
    }
  }, [call, scope, status, tag, qDebounced]);

  useEffect(() => {
    void loadCases();
    const t = window.setInterval(() => document.visibilityState === "visible" && void loadCases(), LIST_EVERY);
    return () => window.clearInterval(t);
  }, [loadCases]);

  const loadTags = useCallback(async () => {
    try {
      setTags((await call<{ tags: Tag[] }>("/api/tags")).tags);
    } catch {
      /* 標籤讀不到不影響其他功能 */
    }
  }, [call]);

  useEffect(() => {
    void loadTags();
    void call<{ staff: StaffItem[] }>("/api/staff")
      .then((r) => setStaff(r.staff))
      .catch(() => undefined);
    void call<typeof quota>("/api/quota")
      .then(setQuota)
      .catch(() => undefined);
  }, [call, loadTags]);

  // ---------- 對話 ----------
  const openCase = useCallback(
    async (id: number, poll = false) => {
      const qs = poll ? `?poll=1${isSeen() ? "&seen=1" : ""}` : "";
      try {
        const d = await call<CaseDetail>(`/api/cases/${id}${qs}`);
        setDetail((prev) => (prev?.case.id === id || !poll ? d : prev));
        if (!poll) {
          setOlder([]);
          setHasOlder(d.messages.length >= 200);
        }
      } catch (e) {
        if (!poll) toast(e instanceof Error ? e.message : "讀取失敗");
        if (e instanceof ApiError && e.status === 404) {
          setCurrent(null);
          setDetail(null);
        }
      }
    },
    [call, toast],
  );

  useEffect(() => {
    if (current === null) return;
    void openCase(current).then(loadCases);
    const t = window.setInterval(() => document.visibilityState === "visible" && void openCase(current, true), CHAT_EVERY);
    return () => window.clearInterval(t);
     
  }, [current]);

  const loadOlder = async () => {
    if (!detail) return;
    const first = (older[0] ?? detail.messages[0])?.id;
    if (!first) return;
    try {
      const d = await call<CaseDetail>(`/api/cases/${detail.case.id}?before=${first}`);
      setOlder((o) => [...d.messages, ...o]);
      setHasOlder(d.messages.length >= 200);
    } catch (e) {
      toast(e instanceof Error ? e.message : "讀取失敗");
    }
  };

  const select = (id: number) => {
    if (id === current) return void openCase(id);
    setDetail(null);
    setCurrent(id);
  };
  const back = () => {
    setCurrent(null);
    setDetail(null);
    void loadCases();
  };

  const refresh = async () => {
    if (current !== null) await openCase(current);
    await loadCases();
  };

  const scopes = useMemo(() => scopesFor(me), [me]);
  const view = current === null ? "list" : "chat";
  const shown = (cases ?? []).filter((c) => {
    if (!wFilter) return true;
    const x = workBy.get(c.id);
    return !!x && WORK_FILTERS[wFilter]!(x.work, !!x.next_home);
  });

  return (
    <>
    {ov && (
      <div className="wb-wrap" data-view={view}>
        <WorkSummary
          ov={ov}
          filter={wFilter}
          onFilter={(f) => {
            setWFilter(f);
            if (f && scope === "unassigned") setScope(isAdmin ? "all" : "mine");
          }}
          onFlows={() => (location.hash = "#flows")}
          onUnassigned={() => {
            setWFilter(null);
            setScope("unassigned");
          }}
          extra={
            isAdmin && (
              <select aria-label="個管師" value={wOwner} onChange={(e) => setWOwner(Number(e.target.value))}>
                <option value={0}>全部個管師</option>
                {staff
                  .filter((x) => x.active !== false)
                  .map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.display_name}
                    </option>
                  ))}
              </select>
            )
          }
        />
      </div>
    )}
    <main
      ref={box}
      className="page cs"
      data-view={view}
      style={{ ["--cs-w1" as string]: `${panes.w.list}px`, ["--cs-w3" as string]: `${panes.w.side}px` }}
    >
      <PaneGrips box={box} w={panes.w} hasSide={hasSide} onChange={panes.set} />
      <section className="card cs-list" aria-label="個案列表">
        <div className="cs-scopes" role="group" aria-label="範圍">
          {scopes.map(([k, n]) => (
            <button type="button" key={k} className={k === scope ? "on" : ""} aria-pressed={k === scope} onClick={() => setScope(k)}>
              {n}
            </button>
          ))}
        </div>
        <div className="cs-filters">
          <select aria-label="狀態" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">全部狀態</option>
            <option value="open">待處理</option>
            <option value="done">處理完畢</option>
            <option value="closed">已結案</option>
          </select>
          <select aria-label="標籤" value={tag} onChange={(e) => setTag(Number(e.target.value))}>
            <option value={0}>全部標籤</option>
            {tags.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </div>
        <input
          className="cs-q"
          type="search"
          placeholder="搜尋名稱、對話、記事"
          aria-label="搜尋個案"
          maxLength={50}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <div className="cs-rows">
          {cases === null ? (
            <div className="empty">讀取中…</div>
          ) : shown.length === 0 ? (
            <div className="empty">{scope === "mine" && !wFilter ? "目前沒有指派給你的個案" : "沒有符合條件的個案"}</div>
          ) : (
            shown.map((c) => (
              <button type="button" key={c.id} className={`cs-row ${c.id === current ? "on" : ""}`} onClick={() => select(c.id)}>
                <Avatar c={c} />
                <span className="cs-main">
                  <span className="cs-top">
                    <span className="cs-name">{caseName(c)}</span>
                    <span className="cs-time">{fmtTime(c.last_at)}</span>
                  </span>
                  <span className="cs-prev">{c.last_preview}</span>
                  <span className="cs-badges">
                    <StatusChip status={c.status} />
                    {c.closed_at && <span className="cs-st closed">已結案</span>}
                    {scope !== "mine" && <span className="small muted">{c.owner_name || "未指派"}</span>}
                    {c.unread > 0 && (
                      <span className="cs-dot" aria-label={`${c.unread} 則未讀`}>
                        {c.unread}
                      </span>
                    )}
                    {c.no_line ? <span className="cs-st noline">未加 LINE</span> : !c.followed && <span className="small cs-err">已封鎖</span>}
                    {c.tags.map((t) => (
                      <TagChip key={t.id} t={t} />
                    ))}
                  </span>
                  {workBy.get(c.id) && <WorkBadges w={workBy.get(c.id)!.work} next={workBy.get(c.id)!.next_home} />}
                </span>
              </button>
            ))
          )}
        </div>
      </section>

      {detail && current !== null ? (
        <>
          <Chat
            key={detail.case.id}
            detail={detail}
            older={older}
            hasOlder={hasOlder}
            onOlder={() => void loadOlder()}
            onBack={back}
            call={call}
            getToken={getToken}
            onSent={async (delivery) => {
              if (delivery === "push") void call<typeof quota>("/api/quota").then(setQuota).catch(() => undefined);
              await openCase(detail.case.id, true);
              await loadCases();
            }}
            quota={quota}
          />
          <Side
            key={`side-${detail.case.id}`}
            me={me}
            isAdmin={isAdmin}
            detail={detail}
            tags={tags}
            staff={staff}
            call={call}
            work={work}
            onChanged={refresh}
            onWorkChanged={loadWork}
            onTagsChanged={async () => {
              await loadTags();
              await refresh();
            }}
          />
        </>
      ) : (
        <section className="card cs-chat cs-placeholder">
          <div className="empty">{current === null ? "從左邊選一位個案" : "讀取中…"}</div>
        </section>
      )}
    </main>
    </>
  );
}

