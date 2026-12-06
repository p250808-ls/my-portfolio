/** 費用試算網頁的資料型別與純函式（送給 API 的參數、傳回聊天室的文字）。規則同舊專案 calc.html。
 * 「【長照試算結果】」的格式要和 core 的 parse_calc_summary 對得上（機器人收到後會重算並回明細卡）。 */
export interface Service {
  code: string;
  name: string;
  quota_type: string;
  price: number | null;
  price_remote: number | null;
  unit: string;
}

export interface Assistive {
  code: string;
  name: string;
  kind: string;
  pay_method: string;
  buy_cap: number | null;
  rent_cap: number | null;
  unit: string;
  min_years: number | null;
  group1: boolean;
  group2: boolean;
}

export interface Catalog {
  identities: Record<string, string>;
  services: Service[];
  assistive: Assistive[];
  counties: Record<string, string[]>;
  stale?: boolean;
}

export interface ServiceItem {
  code: string;
  times: number;
}

export interface EfItem {
  code: string;
  qty: number;
  mode: "buy" | "rent";
  months: number;
}

export interface CalcState {
  level: number;
  identity: number;
  foreign: boolean;
  county: string;
  district: string;
  remote: boolean;
  items: ServiceItem[];
  gItems: ServiceItem[];
  efGroup: 1 | 2;
  efItems: EfItem[];
}

export interface Summary {
  item: string;
  quota_type?: string;
  total: number;
  quota: number | null;
  period: string;
  covered: number;
  remaining?: number;
  copay_rate: number;
  copay: number;
  over_quota: number;
  user_pay: number;
  gov_pay: number;
}

export interface CalcResult {
  care: { summary?: Summary[]; errors?: string[]; notes?: string[]; sources?: string[]; warning?: string; error?: string } | null;
  assist: {
    error?: string;
    errors?: string[];
    group?: string;
    quota?: number;
    claimable_total?: number;
    user_pay_total?: number;
    gov_pay_total?: number;
    home_mod_cap_cut?: number;
    over_quota?: number;
    copay_rate?: number;
    sources?: string[];
  } | null;
  transport: { zone_name?: string; quota?: number; copay_rate?: number; max_copay?: number; source?: string; error?: string } | null;
  stale?: boolean;
}

export const INITIAL: CalcState = {
  level: 5,
  identity: 3,
  foreign: false,
  county: "",
  district: "",
  remote: false,
  items: [],
  gItems: [],
  efGroup: 2,
  efItems: [],
};

export const fmt = (n: number | null | undefined): string => (n == null ? "—" : Number(n).toLocaleString("zh-TW"));

/** POST /api/calc/estimate 的內容（同舊系統 payload()）。 */
export function payload(s: CalcState) {
  return {
    level: s.level,
    identity: s.identity,
    foreign: s.foreign,
    county: s.county,
    district: s.district,
    remote: s.remote,
    items: [...s.items, ...s.gItems].map((x) => ({ code: x.code, times: Number(x.times) || 0 })),
    ef_group: s.efGroup,
    ef_items: s.efItems
      .filter((x) => x.code)
      .map((x) => ({
        code: x.code,
        qty: Number(x.qty) || 1,
        mode: x.mode || null,
        months: x.mode === "rent" ? Number(x.months) || 1 : null,
        actual_price: null,
      })),
  };
}

/** 傳回聊天室／複製用的文字（同舊系統 summaryText()）。 */
export function summaryText(s: CalcState, catalog: Catalog, r: CalcResult | null): string {
  const care = r?.care ?? {};
  const lines = ["【長照試算結果】"];
  lines.push(`長照等級第 ${s.level} 級｜${catalog.identities[String(s.identity)]}${s.foreign ? "｜聘僱外籍看護" : ""}`);
  if (s.county) lines.push(`居住地：${s.county}${s.district || ""}`);
  if (s.remote) lines.push("服務地點：原民區或離島");
  const named = (code: string) => catalog.services.find((x) => x.code === code)?.name ?? code;
  [...s.items, ...s.gItems]
    .filter((x) => x.code && x.times > 0)
    .forEach((x) => lines.push(`・${x.code} ${named(x.code)} × ${x.times}${x.code.startsWith("G") ? " 次／年" : " 次／月"}`));
  const efs = s.efItems.filter((x) => x.code);
  if (efs.length) {
    lines.push(`輔具組別：${s.efGroup === 1 ? "第一組" : "第二組"}`);
    efs.forEach((x) => {
      const a = catalog.assistive.find((y) => y.code === x.code);
      lines.push(`・${x.code} ${a?.name ?? ""} × ${x.qty || 1}` + (x.mode === "rent" ? `（租賃 ${x.months || 1} 個月）` : "（購置）"));
    });
  }
  (care.summary ?? []).forEach((m) =>
    lines.push(`${m.item}：試算 ${fmt(m.total)} 元，自付 ${fmt(m.user_pay)} 元（額度 ${fmt(m.quota)}／${m.period}）`),
  );
  const a = r?.assist;
  if (a && !a.error) lines.push(`輔具及居家無障礙（${a.group}）：可申請 ${fmt(a.claimable_total)} 元，自付 ${fmt(a.user_pay_total)} 元`);
  const t = r?.transport;
  if (t?.zone_name) lines.push(`交通接送：${t.zone_name}，每月額度 ${fmt(t.quota)} 元，部分負擔 ${t.copay_rate}%`);
  lines.push("試算僅供參考，實際以照管專員核定為準。");
  return lines.join("\n");
}
