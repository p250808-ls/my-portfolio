/** 個案計畫的版本紀錄面板：列出版本、預覽、還原（docs/15 C3 從 PlansPage 拆出）。 */
import type { Revision } from "./logic";

interface Props {
  revs: Revision[];
  revView: { id: number; body: string } | null;
  viewRev: (id: number) => Promise<void>;
  restore: (id: number) => Promise<void>;
}

export function RevisionPanel({ revs, revView, viewRev, restore }: Props) {
  return (
    <div className="pl-revs">
      {revs.length ? (
        <>
          <div className="small muted">每 10 分鐘自動留一個版本（還原、刪除前也會留）。點一下預覽：</div>
          {revs.map((v) => (
            <button type="button" key={v.id} className={`rv ${revView?.id === v.id ? "on" : ""}`} onClick={() => void viewRev(v.id)}>
              <span>
                {v.created_at.replace("T", " ")}・{v.staff_name ?? ""}
              </span>
              <span className="muted">
                {v.title}・{v.size} 字元
              </span>
            </button>
          ))}
          {revView && (
            <>
              {/* 版本內文是伺服器清理過的 HTML（只有白名單標籤、沒有屬性） */}
              <div className="pl-rev-preview pl-doc" dangerouslySetInnerHTML={{ __html: revView.body || "<p class='muted'>（空白）</p>" }} />
              <button type="button" className="primary" onClick={() => void restore(revView.id)}>
                還原成這個版本
              </button>
            </>
          )}
        </>
      ) : (
        <div className="muted small">還沒有版本。編輯 10 分鐘以上會自動留下第一個版本。</div>
      )}
    </div>
  );
}
