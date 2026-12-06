/** 確認畫面（表格）：匯入預覽、刪除清單、修改對照共用（同舊系統 crm.js 的 review()）。 */
import { useEffect, useRef, useState, type ReactNode } from "react";

export interface ReviewOpt {
  title: string;
  intro?: ReactNode;
  head: string[];
  rows: { cells: ReactNode[]; cls?: string }[];
  okText: string;
  /** false＝不能按確定（例如匯入資料有錯誤） */
  ok?: boolean;
  danger?: boolean;
  note?: string;
}

/** 回傳 [畫面, 開啟函式]；開啟函式回傳 Promise<boolean>（按確定為 true）。 */
export function useReview(): [ReactNode, (o: ReviewOpt) => Promise<boolean>] {
  const [req, setReq] = useState<(ReviewOpt & { resolve: (v: boolean) => void }) | null>(null);
  const open = (o: ReviewOpt) => new Promise<boolean>((resolve) => setReq({ ...o, resolve }));
  const close = (v: boolean) => {
    req?.resolve(v);
    setReq(null);
  };
  return [req ? <Review req={req} onClose={close} /> : null, open];
}

function Review({ req, onClose }: { req: ReviewOpt; onClose: (v: boolean) => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    ref.current?.focus();
    const on = (e: KeyboardEvent) => e.key === "Escape" && onClose(false);
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [onClose]);
  const can = req.ok !== false;
  return (
    <div className="overlay" onClick={(e) => e.target === e.currentTarget && onClose(false)}>
      <div className="dialog review" role="dialog" aria-modal="true" aria-label={req.title}>
        <h3>{req.title}</h3>
        {req.intro}
        <div className="review-table">
          <table className="db">
            <thead>
              <tr>
                {req.head.map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {req.rows.map((r, i) => (
                <tr key={i} className={r.cls}>
                  {r.cells.map((c, j) => (
                    <td key={j}>{c}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {req.note && <p className="small muted">{req.note}</p>}
        <div className="btns">
          <button type="button" ref={can ? undefined : ref} onClick={() => onClose(false)}>
            取消
          </button>
          <button type="button" ref={can ? ref : undefined} className={req.danger ? "danger" : "primary"} disabled={!can} onClick={() => onClose(true)}>
            {req.okText}
          </button>
        </div>
      </div>
    </div>
  );
}
