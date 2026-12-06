import { describe, expect, it } from "vitest";
import { INITIAL, payload, summaryText, type Catalog } from "./calcLogic";

const catalog: Catalog = {
  identities: { "1": "第一類（低收入戶、中低收入戶）", "2": "第二類", "3": "第三類（一般戶）" },
  services: [
    { code: "BA07", name: "協助沐浴及洗頭", quota_type: "BC", price: 325, price_remote: 375, unit: "" },
    { code: "GA09", name: "居家喘息服務", quota_type: "G", price: 770, price_remote: 880, unit: "" },
  ],
  assistive: [
    {
      code: "FA22", name: "固定式扶手", kind: "居家無障礙", pay_method: "", buy_cap: 1000, rent_cap: null,
      unit: "每十公分", min_years: 10, group1: true, group2: true,
    },
    {
      code: "EC02", name: "輪椅", kind: "輔具", pay_method: "", buy_cap: 3500, rent_cap: 300,
      unit: "", min_years: 5, group1: true, group2: true,
    },
  ],
  counties: { 桃園市: [] },
};

const state = {
  ...INITIAL,
  county: "桃園市",
  district: "桃園區",
  items: [{ code: "BA07", times: 8 }, { code: "", times: 3 }],
  gItems: [{ code: "GA09", times: 10 }],
  efItems: [
    { code: "FA22", qty: 30, mode: "buy" as const, months: 1 },
    { code: "EC02", qty: 1, mode: "rent" as const, months: 6 },
  ],
};

describe("費用試算", () => {
  it("送給 API 的參數同舊系統（未選項目的 EF 去掉、購置 months 為 null）", () => {
    expect(payload(state)).toEqual({
      level: 5, identity: 3, foreign: false, county: "桃園市", district: "桃園區", remote: false,
      items: [{ code: "BA07", times: 8 }, { code: "", times: 3 }, { code: "GA09", times: 10 }],
      ef_group: 2,
      ef_items: [
        { code: "FA22", qty: 30, mode: "buy", months: null, actual_price: null },
        { code: "EC02", qty: 1, mode: "rent", months: 6, actual_price: null },
      ],
    });
  });

  it("傳回聊天室的文字格式（機器人用這個格式解析重算）", () => {
    const text = summaryText(state, catalog, {
      care: { summary: [{ item: "照顧及專業服務", total: 2600, user_pay: 416, quota: 36180, period: "月" } as never] },
      assist: { group: "第二組", claimable_total: 31800, user_pay_total: 5088 },
      transport: { zone_name: "第一區", quota: 1840, copay_rate: 21 },
    });
    expect(text).toBe(
      [
        "【長照試算結果】",
        "長照等級第 5 級｜第三類（一般戶）",
        "居住地：桃園市桃園區",
        "・BA07 協助沐浴及洗頭 × 8 次／月",
        "・GA09 居家喘息服務 × 10 次／年",
        "輔具組別：第二組",
        "・FA22 固定式扶手 × 30（購置）",
        "・EC02 輪椅 × 1（租賃 6 個月）",
        "照顧及專業服務：試算 2,600 元，自付 416 元（額度 36,180／月）",
        "輔具及居家無障礙（第二組）：可申請 31,800 元，自付 5,088 元",
        "交通接送：第一區，每月額度 1,840 元，部分負擔 21%",
        "試算僅供參考，實際以照管專員核定為準。",
      ].join("\n"),
    );
  });
});
