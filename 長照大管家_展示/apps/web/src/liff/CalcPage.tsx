/** 費用試算（LIFF，不需登入）。功能同舊系統 calc.html：
 * 基本資料（等級、身分別、外籍看護、居住地、原民區）→ 照顧及專業服務（每月）、喘息（每年）、輔具及居家無障礙（三年，兩組擇一）、
 * 交通接送（分區額度）；改任何欄位 0.25 秒後重算。數字全部由伺服器計算。
 * 按「確認」：試算條件先暫存在系統，聊天室只傳一行短句，機器人回明細字卡（2026-11-27 起，避免文字和字卡重複）。 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { useFeedback } from "../ui/feedback";
import {
  INITIAL,
  fmt,
  payload,
  summaryText,
  type CalcResult,
  type CalcState,
  type Catalog,
  type EfItem,
  type ServiceItem,
  type Summary,
} from "./calcLogic";
import { canSendToChat, closeWindow, initLiff, liffToken, sendToChat } from "./liff";

const GROUP_NAMES: Record<string, string> = {
  BA: "居家照顧（BA）", BB: "日間照顧（BB）", BC: "家庭托顧（BC）", BD: "社區式服務（BD）",
  CA: "專業服務（CA）", CB: "專業服務（CB）", CC: "專業服務（CC）", CD: "專業服務（CD）", GA: "喘息服務（GA）",
};
const IDENTITY_HINT: Record<number, string> = { 3: "照顧服務部分負擔 16%", 2: "照顧服務部分負擔 5%", 1: "免部分負擔" };

/** embedded：放在個管師後台（#calc）時不初始化 LIFF，也不顯示「傳到聊天室」。 */
export default function CalcPage({ embedded = false }: { embedded?: boolean }) {
  const { toast } = useFeedback();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [failed, setFailed] = useState(false);
  const [s, setS] = useState<CalcState>(INITIAL);
  const [result, setResult] = useState<CalcResult | null>(null);
  const [chat, setChat] = useState(false);
  const timer = useRef<number>();
  const [sending, setSending] = useState(false);
  const hasItems = [...s.items, ...s.gItems, ...s.efItems].some((x) => x.code);
  /** 確認：暫存試算條件 → 聊天室傳一行短句 → 機器人回明細字卡。 */
  const confirm = async () => {
    if (!catalog) return;
    setSending(true);
    try {
      const tok = await liffToken();
      if (!tok) return;
      const r = await api<{ text: string }>("/api/liff/calc_share", tok, { text: summaryText(s, catalog, result) });
      await sendToChat(r.text);
      toast("已傳到聊天室，明細會在聊天室顯示");
      setTimeout(closeWindow, 600);
    } catch (e) {
      toast("傳送失敗：" + (e instanceof Error ? e.message : String(e)));
    } finally {
      setSending(false);
    }
  };

  useEffect(() => {
    api<Catalog>("/api/calc/options", null).then(setCatalog).catch(() => setFailed(true));
    if (embedded) return;
    initLiff()
      .then(() => setChat(canSendToChat()))
      .catch(() => setChat(false));
  }, [embedded]);

  // 改了任何欄位就重算（0.25 秒內連續修改只算最後一次）
  useEffect(() => {
    if (!catalog) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      api<CalcResult>("/api/calc/estimate", null, payload(s))
        .then((r) => {
          setResult(r);
          if (r.stale || r.care?.warning) toast("資料庫需要更新，請通知管理者");
        })
        .catch(() => toast("連線失敗，請稍後再試"));
    }, 250);
  }, [s, catalog, toast]);

  const update = useCallback((patch: Partial<CalcState>) => setS((x) => ({ ...x, ...patch })), []);

  if (failed)
    return (
      <main className="page">
        <div className="card">
          <div className="msg err">無法載入資料，請稍後再試。</div>
        </div>
      </main>
    );
  if (!catalog) return <div className="center muted">載入中…</div>;

  const care = result?.care ?? null;
  const summ = care?.summary ?? [];
  const bc = summ.find((x) => x.quota_type === "BC");
  const g = summ.find((x) => x.quota_type === "G");
  const careSrc = care?.sources?.length ? <div className="src">出處：{care.sources.join("；")}</div> : null;

  return (
    <main className="page calc">
      <p className="muted calc-sub">依《長期照顧服務申請及給付辦法》115 年現行規定試算，結果僅供參考</p>
      <div className="calc-grid">
        <aside className="calc-side">
          <section className="card">
            <h2>基本資料</h2>
            <p className="muted small">等級與身分別會影響額度和部分負擔比例</p>
            <span className="lbl">長照需要等級（CMS）</span>
            <div className="seg" role="group" aria-label="長照需要等級">
              {[2, 3, 4, 5, 6, 7, 8].map((l) => (
                <button type="button" key={l} className={s.level === l ? "on" : ""} onClick={() => update({ level: l })}>
                  {l}
                </button>
              ))}
            </div>
            <span className="lbl">長照身分別</span>
            {[3, 2, 1].map((i) => (
              <label key={i} className={`opt ${s.identity === i ? "on" : ""}`}>
                <input type="radio" name="identity" checked={s.identity === i} onChange={() => update({ identity: i })} />
                <span>
                  <b>{catalog.identities[String(i)]}</b>
                  <small>{IDENTITY_HINT[i]}</small>
                </span>
              </label>
            ))}
            <span className="lbl">是否聘僱外籍看護</span>
            <div className="seg two" role="group" aria-label="是否聘僱外籍看護">
              <button type="button" className={!s.foreign ? "on" : ""} onClick={() => update({ foreign: false })}>
                否
              </button>
              <button type="button" className={s.foreign ? "on" : ""} onClick={() => update({ foreign: true })}>
                是
              </button>
            </div>
            <label className="lbl" htmlFor="county">
              居住地（交通接送分區用）
            </label>
            <div className="row2">
              <select id="county" value={s.county} onChange={(e) => update({ county: e.target.value, district: "" })}>
                <option value="">選擇縣市</option>
                {Object.keys(catalog.counties).map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
              {(catalog.counties[s.county] ?? []).length > 0 && (
                <select aria-label="鄉鎮市區" value={s.district} onChange={(e) => update({ district: e.target.value })}>
                  <option value="">其他鄉鎮市區</option>
                  {(catalog.counties[s.county] ?? []).map((d) => (
                    <option key={d}>{d}</option>
                  ))}
                </select>
              )}
            </div>
            <label className="check">
              <input type="checkbox" checked={s.remote} onChange={(e) => update({ remote: e.target.checked })} />
              服務地點在原住民族地區或離島（價格較高）
            </label>
          </section>
          <div className="calc-bar">
            <div className="sum">
              <small>照顧服務每月自付約</small>
              <strong>{bc ? `${fmt(bc.user_pay)} 元` : "—"}</strong>
            </div>
            {chat && (
              <button
                type="button"
                className="primary"
                disabled={sending || !hasItems}
                title={hasItems ? undefined : "請先加入服務或輔具項目"}
                onClick={() => void confirm()}
              >
                {sending ? "傳送中…" : "確認"}
              </button>
            )}
          </div>
        </aside>

        <div className="calc-main">
          <section className="card">
            <h2>照顧及專業服務</h2>
            <p className="muted small">
              居家服務、日間照顧、家庭托顧、專業服務（B、C 碼），以<b>每月次數</b>計算
            </p>
            <ServiceList catalog={catalog} s={s} qt="BC" listKey="items" per="次／月" onChange={update} />
            {bc && <Metrics m={bc} per="每月" />}
            {s.foreign && bc && care?.notes?.[0] && <div className="msg warn">{care.notes[0]}</div>}
            {(care?.errors ?? []).map((e, i) => (
              <div className="msg err" key={i}>
                {e}
              </div>
            ))}
            {bc && careSrc}
          </section>

          <section className="card">
            <h2>喘息服務</h2>
            <p className="muted small">
              讓家庭照顧者休息（G 碼），以<b>一年次數</b>計算
            </p>
            <ServiceList catalog={catalog} s={s} qt="G" listKey="gItems" per="次／年" onChange={update} />
            {g && <Metrics m={g} per="每年" />}
            {g && careSrc}
          </section>

          <section className="card">
            <h2>輔具及居家無障礙</h2>
            <p className="muted small">三年內的額度；第一組與第二組只能擇一申請</p>
            {(
              [
                [2, "第二組", "三年 6 萬元，限指定項目；居家無障礙最多 2 萬元"],
                [1, "第一組", "三年 4 萬元，附表四全部輔具與居家無障礙項目"],
              ] as const
            ).map(([grp, name, desc]) => (
              <label key={grp} className={`opt ${s.efGroup === grp ? "on" : ""}`}>
                <input type="radio" name="efgroup" checked={s.efGroup === grp} onChange={() => update({ efGroup: grp })} />
                <span>
                  <b>{name}</b>
                  <small>{desc}</small>
                </span>
              </label>
            ))}
            <EfList catalog={catalog} s={s} onChange={update} />
            <AssistResult r={result?.assist ?? null} />
          </section>

          <section className="card">
            <h2>交通接送（就醫）</h2>
            <p className="muted small">往返醫療院所的交通接送（D 碼），單價由各縣市公告</p>
            <Transport t={result?.transport ?? null} />
          </section>
        </div>
      </div>
      <p className="muted small center-text">
        試算僅供參考，實際給付以照管專員評估及核定的照顧計畫為準。
        <br />
        長照專線 1966
      </p>
    </main>
  );
}

function ServiceList(props: {
  catalog: Catalog;
  s: CalcState;
  qt: "BC" | "G";
  listKey: "items" | "gItems";
  per: string;
  onChange: (p: Partial<CalcState>) => void;
}) {
  const { catalog, s, qt, listKey, per, onChange } = props;
  const list = s[listKey];
  const groups = useMemo(() => {
    const m = new Map<string, Catalog["services"]>();
    for (const x of catalog.services.filter((v) => v.quota_type === qt)) {
      const k = x.code.slice(0, 2);
      m.set(k, [...(m.get(k) ?? []), x]);
    }
    return [...m];
  }, [catalog, qt]);
  const set = (i: number, patch: Partial<ServiceItem>) =>
    onChange({ [listKey]: list.map((x, j) => (j === i ? { ...x, ...patch } : x)) } as Partial<CalcState>);
  /** 別列已經選過的項目（同一個項目不能重複選，次數請合併填在同一列） */
  const takenBy = (i: number) => new Set(list.filter((_, j) => j !== i).map((x) => x.code).filter(Boolean));
  return (
    <>
      {list.length === 0 && <div className="empty">尚未加入項目</div>}
      {list.map((it, i) => {
        const svc = catalog.services.find((x) => x.code === it.code);
        return (
          <div className="item" key={i}>
            <div className="top">
              <select aria-label="服務項目" value={it.code} onChange={(e) => set(i, { code: e.target.value })}>
                <option value="">選擇服務</option>
                {groups.map(([g, arr]) => (
                  <optgroup key={g} label={GROUP_NAMES[g] ?? g}>
                    {arr.filter((x) => !takenBy(i).has(x.code)).map((x) => (
                      <option key={x.code} value={x.code}>
                        {x.code} {x.name}（{fmt(s.remote ? x.price_remote : x.price)} 元）
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
              <button
                type="button"
                className="del"
                aria-label="刪除"
                onClick={() => onChange({ [listKey]: list.filter((_, j) => j !== i) } as Partial<CalcState>)}
              >
                ×
              </button>
            </div>
            <div className="meta-row">
              <input
                type="number"
                min={0}
                max={999}
                inputMode="numeric"
                aria-label="次數"
                value={it.times}
                onChange={(e) => set(i, { times: Number(e.target.value) })}
              />
              <span>
                {per}
                {svc?.unit ? `，計價單位：${svc.unit}` : ""}
              </span>
            </div>
            {s.foreign && it.code.startsWith("BA") && <div className="msg warn">聘僱外籍看護時，居家照顧服務（BA 碼）不能使用</div>}
          </div>
        );
      })}
      <button
        type="button"
        className="add"
        onClick={() => onChange({ [listKey]: [...list, { code: "", times: qt === "G" ? 1 : 4 }] } as Partial<CalcState>)}
      >
        {qt === "G" ? "＋ 新增喘息服務" : "＋ 新增服務項目"}
      </button>
    </>
  );
}

function EfList({ catalog, s, onChange }: { catalog: Catalog; s: CalcState; onChange: (p: Partial<CalcState>) => void }) {
  const list = s.efItems;
  const avail = catalog.assistive.filter((a) => (s.efGroup === 1 ? a.group1 : a.group2));
  const set = (i: number, patch: Partial<EfItem>) => onChange({ efItems: list.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
  const takenBy = (i: number) => new Set(list.filter((_, j) => j !== i).map((x) => x.code).filter(Boolean));
  return (
    <>
      {list.length === 0 && <div className="empty">尚未加入項目</div>}
      {list.map((it, i) => {
        const a = catalog.assistive.find((x) => x.code === it.code);
        const canBuy = a?.buy_cap != null;
        const canRent = a?.rent_cap != null;
        const notIn = a && !(s.efGroup === 1 ? a.group1 : a.group2);
        const cap = a
          ? [canBuy ? `購置上限 ${fmt(a.buy_cap)} 元` : "", canRent ? `租賃每月 ${fmt(a.rent_cap)} 元` : ""].filter(Boolean).join("、") +
            (a.unit && a.unit !== "一月" ? `（${a.unit}）` : "")
          : "";
        return (
          <div className="item" key={i}>
            <div className="top">
              <select
                aria-label="輔具或無障礙項目"
                value={it.code}
                onChange={(e) => {
                  const pick = catalog.assistive.find((x) => x.code === e.target.value);
                  set(i, { code: e.target.value, mode: pick && pick.buy_cap == null ? "rent" : "buy" });
                }}
              >
                <option value="">選擇項目</option>
                {["輔具", "居家無障礙"].map((k) => (
                  <optgroup key={k} label={k}>
                    {avail
                      .filter((x) => x.kind === k && !takenBy(i).has(x.code))
                      .map((x) => (
                        <option key={x.code} value={x.code}>
                          {x.code} {x.name}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
              <button type="button" className="del" aria-label="刪除" onClick={() => onChange({ efItems: list.filter((_, j) => j !== i) })}>
                ×
              </button>
            </div>
            <div className="meta-row">
              {canBuy && canRent && (
                <select aria-label="購置或租賃" value={it.mode} onChange={(e) => set(i, { mode: e.target.value as "buy" | "rent" })}>
                  <option value="buy">購置</option>
                  <option value="rent">租賃</option>
                </select>
              )}
              <input
                type="number"
                min={1}
                max={999}
                inputMode="numeric"
                aria-label="數量"
                value={it.qty}
                onChange={(e) => set(i, { qty: Number(e.target.value) })}
              />
              <span>數量</span>
              {(it.mode === "rent" || (!canBuy && canRent)) && (
                <>
                  <input
                    type="number"
                    min={1}
                    max={36}
                    inputMode="numeric"
                    aria-label="租賃月數"
                    value={it.months || 1}
                    onChange={(e) => set(i, { months: Number(e.target.value) })}
                  />
                  <span>個月</span>
                </>
              )}
            </div>
            {cap && (
              <div className="src">
                {cap}
                {a?.min_years ? `，最低使用年限 ${a.min_years} 年` : ""}
              </div>
            )}
            {notIn && <div className="msg warn">這個項目不屬於{s.efGroup === 1 ? "第一組" : "第二組"}</div>}
          </div>
        );
      })}
      <button type="button" className="add" onClick={() => onChange({ efItems: [...list, { code: "", qty: 1, mode: "buy", months: 1 }] })}>
        ＋ 新增輔具或無障礙項目
      </button>
    </>
  );
}

function Metrics({ m, per }: { m: Summary; per: string }) {
  return (
    <>
      <div className="grid4">
        <div>
          <small>額度上限（{per}）</small>
          <strong>{fmt(m.quota)}</strong>
        </div>
        <div>
          <small>試算金額</small>
          <strong>{fmt(m.total)}</strong>
        </div>
        <div className="pay">
          <small>自付金額</small>
          <strong>{fmt(m.user_pay)}</strong>
        </div>
        <div>
          <small>剩餘額度</small>
          <strong>{fmt(m.remaining)}</strong>
        </div>
      </div>
      {m.over_quota > 0 && <div className="msg warn">超出額度 {fmt(m.over_quota)} 元，須全額自費</div>}
      <div className="src">
        部分負擔 {m.copay_rate}%：{fmt(m.copay)} 元；政府給付 {fmt(m.gov_pay)} 元
      </div>
    </>
  );
}

function AssistResult({ r }: { r: CalcResult["assist"] }) {
  if (!r) return null;
  if (r.error)
    return (
      <>
        {(r.errors ?? []).map((e, i) => (
          <div className="msg err" key={i}>
            {e}
          </div>
        ))}
      </>
    );
  return (
    <>
      <div className="grid4">
        <div>
          <small>額度上限（三年）</small>
          <strong>{fmt(r.quota)}</strong>
        </div>
        <div>
          <small>可申請金額</small>
          <strong>{fmt(r.claimable_total)}</strong>
        </div>
        <div className="pay">
          <small>自付金額</small>
          <strong>{fmt(r.user_pay_total)}</strong>
        </div>
        <div>
          <small>政府給付</small>
          <strong>{fmt(r.gov_pay_total)}</strong>
        </div>
      </div>
      {!!r.home_mod_cap_cut && <div className="msg warn">居家無障礙超過第二組 2 萬元上限 {fmt(r.home_mod_cap_cut)} 元，須自費</div>}
      {!!r.over_quota && <div className="msg warn">超出三年額度 {fmt(r.over_quota)} 元，須自費</div>}
      {(r.errors ?? []).map((e, i) => (
        <div className="msg err" key={i}>
          {e}
        </div>
      ))}
      <div className="src">以給付上限計算；實際售價較高時差額自付。部分負擔 {r.copay_rate}%。</div>
      <div className="src">出處：{(r.sources ?? []).join("；")}</div>
    </>
  );
}

function Transport({ t }: { t: CalcResult["transport"] }) {
  if (!t) return <div className="empty">請先在基本資料選擇居住縣市</div>;
  if (t.error) return <div className="msg err">{t.error}</div>;
  return (
    <>
      <div className="grid4">
        <div>
          <small>交通分區</small>
          <strong>{t.zone_name}</strong>
        </div>
        <div>
          <small>額度上限（每月）</small>
          <strong>{fmt(t.quota)}</strong>
        </div>
        <div>
          <small>部分負擔比例</small>
          <strong>{t.copay_rate}%</strong>
        </div>
        <div className="pay">
          <small>額度用滿時自付</small>
          <strong>{fmt(t.max_copay)}</strong>
        </div>
      </div>
      <div className="src">出處：{t.source}</div>
    </>
  );
}
