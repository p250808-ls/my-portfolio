import { useEffect, useState } from "react";
import { groupByMonth, memoDateLabel, type Memo } from "../admin/logic";

/** 右欄「🗒️ 我的備忘錄」（同舊系統計畫頁的 plMemoList；⑦ 補上）：最近 50 則，點了到備忘錄頁打開。 */
export function MemoColumn({ call }: { call: <T>(path: string, body?: unknown) => Promise<T> }) {
  const [list, setList] = useState<Memo[] | null>(null);
  useEffect(() => {
    void call<{ memos: Memo[] }>("/api/memos").then(
      (r) => setList(r.memos.slice(0, 50)),
      () => setList([]),
    );
  }, [call]);
  return (
    <aside className="card pl-memos" aria-label="我的備忘錄">
      <div className="pl-memos-head">
        <b>🗒️ 我的備忘錄</b>
        <a className="small" href="#memos:new">
          ＋ 新增
        </a>
      </div>
      <div className="pl-items">
        {list === null ? (
          <div className="muted pad small">載入中…</div>
        ) : !list.length ? (
          <div className="muted pad small">還沒有備忘錄</div>
        ) : (
          groupByMonth(list).map(([g, ms]) => (
            <div key={g}>
              <div className="mm-group">{g}</div>
              {ms.map((m) => (
                <a key={m.id} className="pl-item" href={`#memos:${m.id}`}>
                  <span className="m">
                    {memoDateLabel(m.memo_date)}
                    {m.notice ? " 📞" : ""}
                  </span>
                  {m.title && <span className="t">{m.title}</span>}
                  <span className="m">{m.items.slice(0, 3).map((x, i) => `${i + 1}. ${x}`).join("　") || "（沒有項目）"}</span>
                </a>
              ))}
            </div>
          ))
        )}
      </div>
    </aside>
  );
}
