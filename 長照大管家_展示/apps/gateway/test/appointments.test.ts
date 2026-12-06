/** 訪談行程：規則（驗證、提醒時間、重疊、通知類型）與 API（後台、手機）。規則同舊系統 crm_store.py。
 * 新舊逐項比對在 eval/compare_appts.py；這裡測規則本身與 API 的權限、錯誤格式。API 部分需要 TEST_DATABASE_URL。 */
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  apptLabel,
  ApptError,
  cleanAppt,
  clearDayCache,
  clock,
  noticeKind,
  pyInt,
  remindCols,
  remindTime,
} from "../src/appts.js";
import type { Identity } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { CoreClient } from "../src/core.js";
import { DEMO_DENY } from "../src/routes/cases.js";

const url = process.env.TEST_DATABASE_URL;
const config = loadConfig({ INTERNAL_TOKEN: "t", WEB_ORIGINS: "http://localhost:5173" });
const ids: Record<string, Identity> = {
  admin: { uid: "u-admin", email: "admin@example.org", emailVerified: true },
  m1: { uid: "u-m1", email: "m1@example.org", emailVerified: true },
  m2: { uid: "u-m2", email: "m2@example.org", emailVerified: true },
  demo: { uid: "u-demo", emailVerified: false },
};
const verify = async (t: string) => {
  const id = ids[t];
  if (!id) throw new Error("bad token");
  return id;
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
/** 台灣時間 2026-11-26 10:00 */
const NOW = Date.UTC(2026, 10, 26, 2, 0);
const realNow = clock.now;
afterEach(() => {
  clock.now = realNow;
});

describe("規則", () => {
  it("標籤與提醒時間（夜間提前到前一晚 20:00）", () => {
    expect(apptLabel("2026-11-20 14:00")).toBe("11/20（五）14:00");
    expect(apptLabel("2026-11-23 08:05")).toBe("11/23（一）08:05");
    expect(remindTime("2026-11-20 14:00", 1440)).toBe("2026-11-19 14:00");
    expect(remindTime("2026-11-20 09:00", 180)).toBe("2026-11-19 20:00"); // 06:00 → 前一晚
    expect(remindTime("2026-11-20 20:00", 10080)).toBe("2026-11-13 20:00");
    expect(remindTime("2026-11-20 08:00", 60)).toBe("2026-11-19 20:00");
    expect(remindTime("2026-11-21 00:30", 60)).toBe("2026-11-20 20:00"); // 23:30 → 當天 20:00
    expect(remindTime("2026-11-20 14:00", null)).toBeNull();
  });

  it("cleanAppt：格式、5 分鐘、時段、時長、提醒（同 Python 的轉型）", () => {
    const ok = cleanAppt({ starts_at: "2026-1-5T9:05", duration: "45", place: "  到府訪視 ", remind1: "1440", remind2: 1440 });
    expect(ok).toEqual({ starts_at: "2026-01-05 09:05", duration: 45, place: "到府訪視", note: "", remind1: 1440, remind2: null });
    const err = (f: Record<string, unknown>) => {
      try {
        cleanAppt(f);
        return "";
      } catch (e) {
        return (e as ApptError).message;
      }
    };
    expect(err({ starts_at: "2026-02-30 10:00" })).toBe("日期時間格式不正確");
    expect(err({})).toBe("日期時間格式不正確");
    expect(err({ starts_at: "2026-11-20 10:03" })).toBe("時間請以 5 分鐘為單位");
    expect(err({ starts_at: "2026-11-20 20:05" })).toBe("時間需在 08:00～20:00 之間");
    expect(err({ starts_at: "2026-11-20 07:55" })).toBe("時間需在 08:00～20:00 之間");
    expect(err({ starts_at: "2026-11-20 10:00", duration: "1.5" })).toBe("時長不正確");
    expect(err({ starts_at: "2026-11-20 10:00", duration: 481 })).toBe("時長需在 10～480 分鐘");
    expect(err({ starts_at: "2026-11-20 10:00", remind1: 30 })).toBe("提醒時間不正確");
    expect(err({ starts_at: "2026-11-20 10:00", status: "x" })).toBe("狀態不正確");
    expect(err({ starts_at: "2026-11-20 10:00", kind: "x" })).toBe("類型不正確");
    expect(cleanAppt({ starts_at: "2026-11-20 10:00", duration: 60.9, remind1: false, remind2: "0" })).toMatchObject({
      duration: 60,
      remind1: null,
      remind2: null,
    });
    expect(pyInt(" 12 ")).toBe(12);
    expect(pyInt(true)).toBe(1);
    expect(pyInt("1e3")).toBeNull();
  });

  it("remindCols：已過送出時間的不送；沒改時間沿用送出紀錄；兩次同時間只送一次", () => {
    clock.now = () => NOW;
    const v = cleanAppt({ starts_at: "2026-11-27 09:00", remind1: 1440, remind2: 180 });
    expect(remindCols(v)).toEqual({ remind1_at: "2026-11-26 09:00", remind2_at: "2026-11-26 20:00", r1: "skipped", r2: "pending" });
    const old = { status: "confirmed", starts_at: "2026-11-27 09:00", remind1: 1440, remind2: 60 };
    expect(remindCols(v, old)).toMatchObject({ r1: "keep", r2: "pending" });
    expect(remindCols(v, { ...old, status: "requested" })).toMatchObject({ r1: "skipped" });
    const same = cleanAppt({ starts_at: "2026-11-28 08:00", remind1: 60, remind2: 180 }); // 都變成前一晚 20:00
    expect(remindCols(same)).toMatchObject({ remind1_at: "2026-11-27 20:00", remind2_at: "2026-11-27 20:00", r2: "skipped" });
  });

  it("noticeKind：同舊 appt_notify.notice_kind", () => {
    const a = { case_id: 1, status: "confirmed", starts_at: "2026-11-27 09:00", place: "到府訪視" };
    expect(noticeKind(null, a)).toBe("created");
    expect(noticeKind(null, { ...a, case_id: null })).toBe("");
    expect(noticeKind(null, { ...a, status: "requested" })).toBe("");
    expect(noticeKind({ ...a, status: "requested" }, a)).toBe("confirmed");
    expect(noticeKind({ ...a, status: "requested", place: "電話訪談" }, a)).toBe("updated");
    expect(noticeKind({ ...a, starts_at: "2026-11-27 10:00" }, a)).toBe("updated");
    expect(noticeKind(a, a)).toBe("");
    expect(noticeKind(a, { ...a, status: "cancelled" })).toBe("cancelled");
    expect(noticeKind({ ...a, case_id: null }, { ...a, status: "cancelled" })).toBe("");
    expect(noticeKind({ ...a, case_id: null }, a)).toBe("created"); // 新案剛連結好友
  });
});

describe.skipIf(!url)("/api/appointments 與 /api/liff/schedule", () => {
  let pool: pg.Pool;
  let seen: { path: string; body: unknown }[];
  let coreReply: (path: string, body: unknown) => Response;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    clock.now = () => NOW;
    clearDayCache();
    seen = [];
    coreReply = (path) => {
      if (path === "/internal/liff/whoami") return json({ staff: null });
      if (path.endsWith("/notice")) return json({ delivery: "push" });
      return json({ detail: "nope" }, 404);
    };
    await pool.query(
      `TRUNCATE app.staff, app.cases, app.messages, app.appointments, app.delegations, app.audit, app.settings
       RESTART IDENTITY CASCADE`,
    );
    await pool.query(`INSERT INTO app.settings (key, value) VALUES ('demo_enabled', 'true')`);
    await pool.query(`INSERT INTO app.staff (id, username, display_name, role, email, demo, active) VALUES
      (1, 'admin', '管理員', 'admin', 'admin@example.org', 0, true),
      (2, 'm1', '甲', 'manager', 'm1@example.org', 0, true),
      (3, 'm2', '乙', 'manager', 'm2@example.org', 0, true),
      (4, 'demo-account', '展示', 'manager', NULL, 1, true)`);
    await pool.query("UPDATE app.staff SET firebase_uid = 'u-demo' WHERE id = 4");
    await pool.query(`INSERT INTO app.cases (id, line_user_id, display_name, alias, owner_id, followed) VALUES
      (1, 'U1', '王小明', '', 2, true), (2, 'U2', '陳美麗', '陳○○', 3, true)`);
    await pool.query(`SELECT setval(pg_get_serial_sequence('app.cases', 'id'), 2)`);
  });

  function app() {
    const fake = (async (input: string, init?: RequestInit) => {
      const path = input.replace("http://core", "");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (path === "/internal/calendar/days")
        return json({ holidays: { "2026-12-25": "行憲紀念日" }, makeup_days: { "2026-12-19": "補班" } });
      seen.push({ path, body });
      return coreReply(path, body);
    }) as unknown as typeof fetch;
    const verifyLiff = async (t: string) => (t === "tok-line" ? "U" + "a".repeat(32) : Promise.reject(new Error("bad")));
    return createApp({ config, pool, verify, verifyLiff, core: new CoreClient("http://core", "t", fake) });
  }
  const get = (who: string, path: string) => app().request(path, { headers: { authorization: `Bearer ${who}` } });
  const post = (who: string, path: string, body: unknown) =>
    app().request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${who}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const list = async (who: string, qs = "start=2026-11-01&end=2026-12-31") =>
    ((await (await get(who, `/api/appointments?${qs}`)).json()) as { appointments: Record<string, unknown>[] }).appointments;
  const audits = async () => (await pool.query("SELECT staff_id::int, action, case_id::int, detail FROM app.audit ORDER BY id")).rows;

  it("新增、列表、權限、稽核", async () => {
    expect((await app().request("/api/appointments")).status).toBe(401);
    let r = await post("m1", "/api/appointments", { case_id: 1, starts_at: "2026-11-27 14:00", remind1: 1440, place: "到府訪視" });
    expect(await r.json()).toEqual({ id: 1, notified: "" });
    r = await post("m1", "/api/appointments", { kind: "new", person: "張先生", starts_at: "2026-11-28 10:00", remind1: 60 });
    expect(r.status).toBe(200);
    r = await post("m1", "/api/appointments", { case_id: 2, starts_at: "2026-11-28 10:00" }); // 乙的個案
    expect([r.status, await r.json()]).toEqual([404, { error: "找不到個案或沒有權限" }]);
    const mine = await list("m1");
    expect(mine.map((a) => a.id)).toEqual([1, 2]);
    expect(mine[0]).toMatchObject({
      case_id: 1, kind: "review", starts_at: "2026-11-27 14:00", duration: 60, status: "confirmed", created_by: "staff",
      remind1: 1440, remind1_at: "2026-11-26 14:00", remind1_sent: null, case_name: "王小明", staff_name: "甲",
      status_label: "已確認", kind_label: "複評", label: "11/27（五）14:00",
    });
    expect(mine[1]).toMatchObject({ case_id: null, remind1: null, remind1_at: null }); // 沒連結好友 → 不提醒
    expect(await list("m2")).toEqual([]);
    expect((await list("admin")).length).toBe(2);
    const body = (await (await get("m1", "/api/appointments?start=2026-11-01&end=2026-12-01")).json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      holidays: { "2026-12-25": "行憲紀念日" }, makeup_days: { "2026-12-19": "補班" }, hours: ["08:00", "20:00"],
      remind_options: { "60": "1 小時前" },
    });
    expect((await get("m1", "/api/appointments?start=2026-11-01&end=2027-03-02")).status).toBe(400);
    expect((await get("m1", "/api/appointments?start=2026-11-01&end=2026-11-01")).status).toBe(400);
    expect((await get("m2", "/api/appointments?start=2026-11-01&end=2026-12-01&case=1")).status).toBe(404);
    expect(await audits()).toEqual([
      { staff_id: 2, action: "appt_create", case_id: 1, detail: "#1 複評 2026-11-27 14:00 confirmed" },
      { staff_id: 2, action: "appt_create", case_id: null, detail: "#2 新案 2026-11-28 10:00 confirmed" },
      { staff_id: 2, action: "denied", case_id: 2, detail: "" },
      { staff_id: 3, action: "denied", case_id: 1, detail: "" },
    ]);
  });

  it("重疊：409＋衝突清單（看不到的只顯示時間）；allow_overlap 照樣儲存", async () => {
    await post("m1", "/api/appointments", { case_id: 1, starts_at: "2026-11-27 14:00", duration: 90 });
    await post("m2", "/api/appointments", { case_id: 2, starts_at: "2026-11-27 15:00" });
    let r = await post("m1", "/api/appointments", { case_id: 1, starts_at: "2026-11-27 15:00" });
    expect([r.status, await r.json()]).toEqual([
      409,
      { error: "這個時段和其他行程重疊", conflicts: [{ id: 1, when: "11/27（五）14:00～15:30", name: "王小明", kind: "複評", status: "已確認", staff: "甲" }] },
    ]);
    // 管理員自己的其他行程撞到乙的個案：看得到
    r = await post("admin", "/api/appointments", { case_id: 2, starts_at: "2026-11-27 15:30" });
    expect(((await r.json()) as { conflicts: unknown[] }).conflicts).toEqual([
      { id: 2, when: "11/27（五）15:00～16:00", name: "陳○○", kind: "複評", status: "已確認", staff: "乙" },
    ]);
    r = await post("m1", "/api/appointments", { case_id: 1, starts_at: "2026-11-27 15:30", allow_overlap: true });
    expect(r.status).toBe(200);
    // 14:00～15:30 剛好結束的不算重疊
    expect((await post("m1", "/api/appointments", { kind: "other", person: "開會", starts_at: "2026-11-27 16:30" })).status).toBe(200);
  });

  it("修改：通知類型、補連結個案、刪除、展示帳號不能寫", async () => {
    await post("m1", "/api/appointments", { kind: "new", person: "張先生", starts_at: "2026-11-28 10:00" });
    let r = await post("m1", "/api/appointments/1", { case_id: 1, notify: 1, remind1: 1440 });
    expect(await r.json()).toEqual({ ok: true, notified: "push" });
    expect(seen.at(-1)).toEqual({ path: "/internal/appointments/1/notice", body: { kind: "created", staff_id: 2 } });
    expect((await list("m1"))[0]).toMatchObject({ case_id: 1, remind1: 1440, remind1_at: "2026-11-27 10:00" });
    coreReply = () => json({ detail: { line_status: 403 } }, 502);
    r = await post("m1", "/api/appointments/1", { starts_at: "2026-11-28 11:00", notify: true });
    expect([r.status, await r.json()]).toEqual([502, { error: "行程已儲存，但 LINE 通知失敗（HTTP 403），個案可能已封鎖官方帳號" }]);
    expect((await list("m1"))[0]).toMatchObject({ starts_at: "2026-11-28 11:00" });
    r = await post("m1", "/api/appointments/1", { starts_at: "2026-11-28 11:00", notify: true }); // 沒有變 → 不通知
    expect(await r.json()).toEqual({ ok: true, notified: "" });
    expect((await post("m2", "/api/appointments/1", { note: "x" })).status).toBe(404);
    expect((await post("m1", "/api/appointments/9", {})).status).toBe(404);
    expect((await post("m1", "/api/appointments/1", { duration: 5 })).status).toBe(400);
    expect((await post("demo", "/api/appointments", {})).status).toBe(403);
    expect(await (await post("demo", "/api/appointments/1/delete", {})).json()).toEqual({ error: DEMO_DENY });
    expect((await post("m2", "/api/appointments/1/delete", {})).status).toBe(404);
    expect(await (await post("m1", "/api/appointments/1/delete", {})).json()).toEqual({ ok: true });
    expect(await list("m1")).toEqual([]);
    const a = await audits();
    expect(a.map((x) => x.action)).toEqual(["appt_create", "appt_update", "appt_update", "appt_update", "denied", "denied", "appt_delete"]);
    expect(a[1]!.detail).toBe("#1 2026-11-28 10:00→2026-11-28 10:00 confirmed→confirmed");
    expect(a[4]!.detail).toBe("appt #1");
  });

  it("手機行事曆：家屬只能看；個管師版權限同後台", async () => {
    const auth = { authorization: "Bearer tok-line" };
    coreReply = (path) =>
      path === "/internal/liff/schedule" ? json({ appointments: [{ id: 7 }] }) : json({ staff: null });
    let r = await app().request("/api/liff/schedule", { headers: auth });
    expect(await r.json()).toMatchObject({ mode: "family", appointments: [{ id: 7 }], days_ahead: 90 });
    r = await app().request("/api/liff/schedule/3/cancel", { method: "POST", headers: auth });
    expect(r.status).toBe(403);
    expect((await app().request("/api/liff/schedule/staff/cases", { headers: auth })).status).toBe(403);

    coreReply = (path) => {
      if (path === "/internal/liff/whoami") return json({ staff: { id: 2, display_name: "甲", role: "manager", demo: 0 } });
      return json({ delivery: "reply" });
    };
    r = await app().request("/api/liff/schedule", { headers: auth });
    expect(await r.json()).toMatchObject({ mode: "staff", me: { display_name: "甲", role: "manager" }, kinds: { new: "新案" } });
    expect(await (await app().request("/api/liff/schedule/staff/cases", { headers: auth })).json()).toEqual({
      cases: [{ id: 1, display_name: "王小明", alias: "", owner_name: "甲", followed: true, demo: 0, no_line: false }],
    });
    const send = (path: string, body: unknown) =>
      app().request(`/api/liff/schedule/staff${path}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
    r = await send("/appointments", { case_id: 1, starts_at: "2026-11-27 14:00", notify: true });
    expect(await r.json()).toEqual({ id: 1, notified: "reply" });
    expect((await send("/appointments", { case_id: 2, starts_at: "2026-11-27 16:00" })).status).toBe(404);
    expect((await send("/appointments", [1])).status).toBe(400);
    r = await send("/appointments", { case_id: 1, starts_at: "2026-11-27 14:30" });
    expect(r.status).toBe(409);
    r = await app().request("/api/liff/schedule/staff/appointments?start=2026-11-01&end=2026-12-01", { headers: auth });
    expect(((await r.json()) as { appointments: unknown[] }).appointments.length).toBe(1);
    r = await app().request("/api/liff/schedule/staff/appointments?start=2026-11-1&end=2026-12-01", { headers: auth });
    expect(r.status).toBe(400); // 手機版日期要補零（同舊 date.fromisoformat）
    expect(await (await send("/appointments/1/delete", {})).json()).toEqual({ ok: true });
    expect((await audits()).map((x) => x.detail)).toEqual(["#1 複評 2026-11-27 14:00（手機）", "#1 複評 2026-11-27 14:00（手機）"]);
  });
});
