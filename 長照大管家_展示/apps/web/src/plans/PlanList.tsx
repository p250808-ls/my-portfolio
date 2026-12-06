/** 個案計畫頁左欄：新增（輸入個案名字）、搜尋、計畫列表（docs/15 C3 從 PlansPage 拆出）。 */
import type { Plan, PlanItem } from "./logic";
import { caseNameOf } from "./logic";
import { friend, ft, type CaseChoice } from "./planParts";

interface Props {
  pick: string;
  setPick: (v: string) => void;
  matches: CaseChoice[];
  create: (c: CaseChoice) => Promise<void>;
  q: string;
  setQ: (v: string) => void;
  filterCase: number | null;
  filterName: CaseChoice | null | undefined;
  list: PlanItem[];
  cur: Plan | null;
  open: (id: number) => Promise<void>;
}

export function PlanList({ pick, setPick, matches, create, q, setQ, filterCase, filterName, list, cur, open }: Props) {
  return (
    <section className="card pl-list">
      <div className="pl-new">
        <input
          value={pick}
          onChange={(e) => setPick(e.target.value)}
          placeholder="＋ 新計畫：輸入個案名字…"
          aria-label="新計畫的個案"
          autoComplete="off"
        />
        {matches.length > 0 && (
          <ul className="pl-combo">
            {matches.map((c) => (
              <li key={c.id}>
                <button type="button" onClick={() => void create(c)}>
                  {friend(c)}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜尋個案或計畫名稱" aria-label="搜尋計畫" />
      {filterCase && (
        <div className="small mt">
          只看：<b>{filterName ? friend(filterName) : `#${filterCase}`}</b>{" "}
          <a className="small" href="#plans">
            看全部
          </a>
        </div>
      )}
      <div className="pl-items">
        {list.length ? (
          list.map((p) => (
            <button type="button" key={p.id} className={`pl-item ${p.id === cur?.id ? "on" : ""}`} onClick={() => void open(p.id)}>
              <span className="t">{p.title}</span>
              <span className="m">
                {caseNameOf(p)}・{p.updated_by_name ?? ""} {ft(p.updated_at)}
              </span>
            </button>
          ))
        ) : (
          <div className="empty">{filterCase ? "這位個案還沒有計畫，在上方輸入名字新增" : "還沒有個案計畫"}</div>
        )}
      </div>
    </section>
  );
}
