import { describe, expect, it } from "vitest";
import { apptName, dayLayout, formError, monthCells, monthRange, overlapText, remindPreview, remindText, savedText, type Appt } from "./logic";

const a = (o: Partial<Appt>): Appt =>
  ({ id: 1, case_id: 1, kind: "review", person: "", starts_at: "2026-11-27 10:00", duration: 60, status: "confirmed",
     remind1: null, remind2: null, remind1_sent: null, remind2_sent: null, ...o }) as Appt;

describe("行事曆邏輯", () => {
  it("月曆格子：從週日開始補滿整週，標國定假日與補班日", () => {
    const cells = monthCells(2026, 11, { holidays: { "2026-12-25": "行憲紀念日" }, makeup_days: { "2026-12-19": "補班" } });
    expect(cells.length).toBe(35);
    expect(cells[0]).toMatchObject({ key: "2026-11-29", out: true });
    expect(cells.find((c) => c.key === "2026-12-25")?.holiday).toBe("行憲紀念日");
    expect(cells.find((c) => c.key === "2026-12-19")?.makeup).toBe("補班（算工作日）");
    expect(monthRange(2026, 11)).toEqual(["2026-11-24", "2027-01-08"]);
  });

  it("名稱", () => {
    expect(apptName(a({ kind: "new", person: "張先生", case_id: null }))).toBe("張先生");
    expect(apptName(a({ case_alias: "王○○", case_name: "王小明", person: "家屬會談" }))).toBe("王○○・家屬會談");
    expect(apptName(a({ case_id: null, kind: "other", person: "" }))).toBe("（未填）");
  });

  it("日檢視：重疊的並排、沒重疊的各自一欄，時間軸延伸", () => {
    const { h0, h1, placed } = dayLayout(
      [a({ id: 1, starts_at: "2026-11-27 10:00" }), a({ id: 2, starts_at: "2026-11-27 10:30" }), a({ id: 3, starts_at: "2026-11-27 13:00" }),
       a({ id: 4, starts_at: "2026-11-27 20:00", duration: 90 })],
      ["08:00", "20:00"],
    );
    expect([h0, h1]).toEqual([8, 22]);
    expect(placed.map((p) => [p.a.id, p.lane, p.n])).toEqual([[1, 0, 2], [2, 1, 2], [3, 0, 1], [4, 0, 1]]);
  });

  it("提醒預覽與說明", () => {
    const now = new Date(2026, 10, 26, 10, 0);
    expect(remindPreview("2026-11-27", "09:00", 180, ["08:00", "20:00"], now)).toBe("11/26（四）20:00");
    expect(remindPreview("2026-11-27", "09:00", 1440, ["08:00", "20:00"], now)).toBe("11/26（四）09:00（已過，不送）");
    const opts = { "1440": "前一天", "60": "1 小時前" };
    expect(remindText(a({ remind1: 1440, remind1_sent: "2026-11-26T14:00:00", remind2: 60, remind2_sent: "skipped" }), opts)).toBe(
      "提醒：前一天（已送）、1 小時前（略過）",
    );
    expect(remindText(a({ case_id: null, remind1: 60 }), opts)).toBe("");
  });

  it("表單檢查與重疊訊息", () => {
    expect(formError("home", null, "")).toBe("家訪請選擇個案");
    expect(formError("new", 3, " ")).toBe("新案請填姓名");
    expect(formError("other", 3, "")).toBe("");
    expect(overlapText([{ id: 1, when: "11/27（五）10:00～11:00", name: "王○○", kind: "複評", status: "已確認", staff: "甲" }])).toBe(
      "這個時段和下列行程重疊：\n\n・11/27（五）10:00～11:00　王○○（複評）　已確認・甲\n\n仍要儲存嗎？",
    );
  });
});

describe("儲存後的提示", () => {
  it("虛擬個案不通知（2026-11-27）", () => {
    expect(savedText("demo")).toBe("已儲存（虛擬個案不會用 LINE 通知）");
    expect(savedText("push")).toBe("已儲存，已用推送通知個案（計入則數）");
    expect(savedText("")).toBe("已儲存");
  });
});
