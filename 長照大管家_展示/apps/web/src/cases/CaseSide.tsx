/** 個案頁右側：狀態、備註名稱、負責人員、標籤、記事本、本月工作（docs/15 C3 從 CasesPage 拆出）。 */
import { useCallback, useEffect, useState } from "react";
import { ApiError } from "../api";
import { useFeedback } from "../ui/feedback";
import { CaseWorkDetail, FlowCard } from "../work/components";
import { type Flow } from "../work/logic";
import { type CaseWorkPayload, type WorkSource } from "../work/sources";
import { fmtTime, type CaseDetail, type Note, type Tag } from "./logic";
import { Avatar, type CasesMe, type StaffItem, TagChip } from "./CaseParts";
import { CaseLifecycle, ClosedBanner, useProfile } from "./CaseClosure";
import ProgressGraph from "../work/ProgressGraph";

// ---------------------------------------------------------------- 右側：個案資料、標籤、記事本
export interface SideProps {
  me: CasesMe;
  isAdmin: boolean;
  detail: CaseDetail;
  tags: Tag[];
  staff: StaffItem[];
  call: <T>(path: string, body?: unknown) => Promise<T>;
  work: WorkSource;
  onChanged: () => Promise<void>;
  onWorkChanged: () => Promise<void>;
  onTagsChanged: () => Promise<void>;
}

export function Side({ me, isAdmin, detail, tags, staff, call, work, onChanged, onWorkChanged, onTagsChanged }: SideProps) {
  const { confirm, toast } = useFeedback();
  const c = detail.case;
  const [alias, setAlias] = useState(c.alias);
  const [note, setNote] = useState("");
  const [editing, setEditing] = useState<{ id: number; body: string } | null>(null);
  const [newTag, setNewTag] = useState({ name: "", color: "#24566E" });
  const [profile] = useProfile(c, call);

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      toast(ok);
      await onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : "儲存失敗");
    }
  };
  const update = (data: Record<string, unknown>, ok: string) => run(() => call(`/api/cases/${c.id}`, data), ok);
  const owners = staff.filter((s) => s.active !== false);
  const caseTagIds = new Set(c.tags.map((t) => t.id));

  return (
    <aside className="card cs-side" aria-label="個案資料">
      <div className="cs-title">
        <Avatar c={c} />
        <div>
          <b>{c.display_name || "（未取得名稱）"}</b>
          <div className="small muted">
            {c.no_line ? "建立" : "加入"}：{fmtTime(c.created_at)}
            {c.no_line ? <span className="cs-st noline">未加 LINE</span> : !c.followed && <span className="cs-err">・已封鎖</span>}
          </div>
        </div>
      </div>

      <ClosedBanner c={c} call={call} onChanged={onChanged} />

      <a className="cs-sched" href={`#schedule:${c.id}`}>
        📅 查看／安排這位個案的訪談
      </a>
      <a className="cs-sched" href={`#plans:${c.id}`}>
        📝 撰寫／查看個案計畫
      </a>

      {!c.closed_at && <ProgressGraph title="流程進度" caseId={c.id} call={call} readOnly={me.demo} onChanged={() => void onWorkChanged()} />}

      {!c.closed_at && <SideWork caseId={c.id} me={me} isAdmin={isAdmin} work={work} onWorkChanged={onWorkChanged} />}

      <h3>狀態</h3>
      <div className="cs-seg" role="group" aria-label="狀態">
        {(["open", "done"] as const).map((s) => (
          <button
            type="button"
            key={s}
            className={c.status === s ? "on" : ""}
            aria-pressed={c.status === s}
            onClick={() => c.status !== s && void update({ status: s }, "已更新狀態")}
          >
            {s === "open" ? "待處理" : "處理完畢"}
          </button>
        ))}
      </div>

      <h3>
        <label htmlFor="cs-alias">備註名稱（只有後台看得到）</label>
      </h3>
      <div className="cs-inline">
        <input id="cs-alias" value={alias} maxLength={30} placeholder="例如：王○○（父）" onChange={(e) => setAlias(e.target.value)} />
        <button type="button" onClick={() => void update({ alias }, "已儲存備註名稱")}>
          儲存
        </button>
      </div>

      <h3>負責人員</h3>
      {isAdmin ? (
        <select
          aria-label="負責人員"
          value={c.owner_id ?? ""}
          onChange={(e) => void update({ owner_id: e.target.value ? Number(e.target.value) : null }, "已指派負責人員")}
        >
          <option value="">（未指派）</option>
          {owners.map((s) => (
            <option key={s.id} value={s.id}>
              {s.display_name}
            </option>
          ))}
        </select>
      ) : (
        <div>{c.owner_name || "未指派"}</div>
      )}

      <CaseLifecycle c={c} call={call} profile={profile} onChanged={onChanged} />

      <h3>標籤</h3>
      <div className="cs-tagpick">
        {tags.length ? (
          tags.map((t) => (
            <label key={t.id}>
              <input
                type="checkbox"
                checked={caseTagIds.has(t.id)}
                onChange={(e) => {
                  const ids = tags.filter((x) => (x.id === t.id ? e.target.checked : caseTagIds.has(x.id))).map((x) => x.id);
                  void update({ tag_ids: ids }, "已更新標籤");
                }}
              />
              <TagChip t={t} />
            </label>
          ))
        ) : (
          <span className="muted small">尚未建立標籤</span>
        )}
      </div>
      {isAdmin && (
        <details className="cs-tagadmin">
          <summary>管理標籤</summary>
          <div className="cs-inline">
            <input
              aria-label="新標籤名稱"
              placeholder="新標籤名稱"
              maxLength={20}
              value={newTag.name}
              onChange={(e) => setNewTag({ ...newTag, name: e.target.value })}
            />
            <input
              aria-label="顏色"
              type="color"
              value={newTag.color}
              onChange={(e) => setNewTag({ ...newTag, color: e.target.value })}
            />
            <button
              type="button"
              onClick={async () => {
                try {
                  await call("/api/tags", newTag);
                  setNewTag({ name: "", color: newTag.color });
                  toast("已新增標籤");
                  await onTagsChanged();
                } catch (e) {
                  toast(e instanceof Error ? e.message : "新增失敗");
                }
              }}
            >
              新增
            </button>
          </div>
          <ul className="cs-taglist">
            {tags.map((t) => (
              <li key={t.id}>
                <TagChip t={t} /> <span className="small muted">{t.n ?? 0} 位個案</span>
                <button
                  type="button"
                  className="danger-text"
                  onClick={async () => {
                    if (!(await confirm(`刪除標籤「${t.name}」？個案上的這個標籤也會一起移除。`, "刪除", true))) return;
                    try {
                      await call("/api/tags", { delete: t.id });
                      toast("已刪除標籤");
                      await onTagsChanged();
                    } catch (e) {
                      toast(e instanceof Error ? e.message : "刪除失敗");
                    }
                  }}
                >
                  刪除
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}

      <h3>記事本（{detail.notes.length}）</h3>
      <textarea
        rows={3}
        maxLength={3000}
        aria-label="新增記事"
        placeholder="新增記事：追蹤事項、交接備註…"
        value={note}
        onChange={(e) => setNote(e.target.value)}
      />
      <div className="btns">
        <button
          type="button"
          className="primary"
          disabled={!note.trim()}
          onClick={() =>
            void run(async () => {
              await call(`/api/cases/${c.id}/notes`, { body: note });
              setNote("");
            }, "已新增記事")
          }
        >
          新增記事
        </button>
      </div>
      {detail.notes.map((n: Note) => (
        <div className="cs-note" key={n.id}>
          {editing?.id === n.id ? (
            <>
              <textarea
                rows={3}
                maxLength={3000}
                aria-label="編輯記事"
                value={editing.body}
                onChange={(e) => setEditing({ id: n.id, body: e.target.value })}
              />
              <div className="btns">
                <button type="button" onClick={() => setEditing(null)}>
                  取消
                </button>
                <button
                  type="button"
                  className="primary"
                  onClick={() =>
                    void run(async () => {
                      if (editing.body.trim() !== n.body) await call(`/api/notes/${n.id}`, { body: editing.body });
                      setEditing(null);
                    }, "已更新")
                  }
                >
                  儲存
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="cs-note-body">{n.body}</div>
              <div className="cs-note-meta">
                <span>
                  {n.staff_name}・{fmtTime(n.updated_at)}
                  {n.updated_at !== n.created_at ? "（已編輯）" : ""}
                </span>
                {(n.staff_id === me.id || me.role === "admin") && (
                  <span>
                    <button type="button" className="link" onClick={() => setEditing({ id: n.id, body: n.body })}>
                      編輯
                    </button>
                    <button
                      type="button"
                      className="link danger-text"
                      onClick={async () => {
                        if (!(await confirm("確定刪除這則記事？", "刪除", true))) return;
                        await run(() => call(`/api/notes/${n.id}`, { delete: true }), "已刪除");
                      }}
                    >
                      刪除
                    </button>
                  </span>
                )}
              </div>
            </>
          )}
        </div>
      ))}
    </aside>
  );
}

/** 側欄「本月工作」：電訪、AA02 登打、家訪、照顧計畫、這位個案的流程（同舊系統個案頁的 #caseWork）。 */
export function SideWork({ caseId, me, isAdmin, work, onWorkChanged }: { caseId: number; me: CasesMe; isAdmin: boolean; work: WorkSource; onWorkChanged: () => Promise<void> }) {
  const { toast } = useFeedback();
  const [cw, setCw] = useState<CaseWorkPayload | null>(null);
  const [flows, setFlows] = useState<Flow[]>([]);
  const load = useCallback(async () => {
    try {
      const [w, f] = await Promise.all([work.caseWork!(caseId), work.flows({ caseId })]);
      setCw(w);
      setFlows(f.flows);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) toast(e instanceof Error ? e.message : "讀取失敗");
    }
  }, [work, caseId, toast]);
  useEffect(() => void load(), [load]);
  const changed = async () => {
    await load();
    await onWorkChanged();
  };
  if (!cw) return null;
  return (
    <>
      <h3>本月工作</h3>
      <CaseWorkDetail
        key={cw.work.plan_base ?? ""}
        caseId={caseId}
        w={cw.work}
        results={cw.call_results}
        params={cw.params}
        source={work}
        myId={me.id}
        isAdmin={me.role === "admin"}
        onChanged={changed}
        onSchedule={() => (location.hash = `#schedule:${caseId}`)}
      />
      {!!cw.notices?.length && (
        <div className="cw-notice">
          <b>📞 有出院／複評等電話通知，記在備忘錄</b>
          {cw.notices.map((m) => (
            <div key={m.id} className="small">
              <a href={`#memos:${m.id}`}>
                {+m.memo_date.slice(5, 7)}/{+m.memo_date.slice(8, 10)} {m.title || m.items[0] || ""}
              </a>
            </div>
          ))}
        </div>
      )}
      <div className="cw-row mt">
        <span className="cw-label">⏱ 流程</span>
        <a className="small" href={`#flows:${caseId}`}>
          ＋ 新增（新案／出院準備／派案 B單位／異動／事件）
        </a>
      </div>
      {flows.map((f) => (
        <FlowCard key={f.id} f={f} compact showOwner={isAdmin} onAction={async () => false} />
      ))}
      {flows.length > 0 && (
        <a className="small" href="#flows">
          到「⏱ 流程」處理
        </a>
      )}
    </>
  );
}
