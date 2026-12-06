/** LINE 手機版行事曆（/liff/schedule，圖文選單「行事曆」）。同舊系統 schedule.html：
 *  ・綁定 LINE 的個管師 → 個管師版：看、新增、修改、刪除行程，權限與後台相同
 *  ・其他人（家屬）→ 只能看自己的行程；申請、改期、取消請留言給個管師 */
import { useEffect, useMemo, useState } from "react";
import { api, ApiError } from "../api";
import type { Meta } from "../schedule/logic";
import SchedulePage from "../schedule/SchedulePage";
import { liffStaffSource } from "../schedule/sources";
import MemosPage from "../memos/MemosPage";
import PlannerPage from "../today/PlannerPage";
import { todaySource } from "../today/sources";
import MobileWork from "../work/MobileWork";
import { liffWork } from "../work/sources";
import { liffToken } from "./liff";
import { paneOf, type SchedulePane } from "./schedulePane";

interface FamilyAppt {
  id: number;
  starts_at: string;
  duration: number;
  place: string;
  note: string;
  status: string;
  status_label: string;
  label: string;
}
type Who =
  | { state: "loading" }
  | { state: "error"; message: string }
  | ({ mode: "staff"; state: "ok"; me: { display_name: string } } & Partial<Meta>)
  | { mode: "family"; state: "ok"; appointments: FamilyAppt[] };

export default function LiffSchedule() {
  const [who, setWho] = useState<Who>({ state: "loading" });
  const source = useMemo(() => liffStaffSource(liffToken), []);
  const work = useMemo(() => liffWork(liffToken), []);
  const todaySrc = useMemo(() => todaySource(liffToken, true), []);
  const [pane, setPane] = useState<SchedulePane>(() => paneOf(location.search)); // 圖文選單「今日待辦」帶 ?pane=work
  useEffect(() => {
    (async () => {
      const tok = await liffToken();
      if (!tok) return; // 正在導去 LINE 登入
      const r = await api<Record<string, unknown>>("/api/liff/schedule", tok);
      setWho({ ...r, state: "ok" } as Who);
    })().catch((e: unknown) =>
      setWho({ state: "error", message: e instanceof ApiError ? e.message : "連不上伺服器，請稍後再試" }),
    );
  }, []);

  if (who.state === "loading") return <div className="center muted">確認身分中…</div>;
  if (who.state === "error")
    return (
      <main className="page">
        <div className="card">
          <div className="msg err">{who.message}</div>
        </div>
      </main>
    );
  if (who.mode === "staff") {
    const { state: _s, mode: _m, me: _me, ...meta } = who;
    return (
      <>
        <div className="ptabs" role="tablist" aria-label="分頁">
          <button type="button" role="tab" aria-selected={pane === "sched"} className={pane === "sched" ? "on" : ""} onClick={() => setPane("sched")}>
            📅 行事曆
          </button>
          <button type="button" role="tab" aria-selected={pane === "work"} className={`work ${pane === "work" ? "on" : ""}`} onClick={() => setPane("work")}>
            📋 本月工作
          </button>
          <button type="button" role="tab" aria-selected={pane === "memo"} className={`memo ${pane === "memo" ? "on" : ""}`} onClick={() => setPane("memo")}>
            🗒️ 備忘錄
          </button>
        </div>
        {pane === "sched" ? (
          <SchedulePage source={source} meta={meta} />
        ) : pane === "memo" ? (
          <MemosPage getToken={liffToken} demo={false} openId={null} paths={{ memos: "/api/liff/schedule/staff/memos", cases: "/api/liff/schedule/staff/case_choices" }} />
        ) : (
          <main className="page">
            <PlannerPage source={todaySrc} work={work} sched={source} meta={meta} isAdmin={false} onSchedule={() => setPane("sched")} />
            <MobileWork source={work} onSchedule={() => setPane("sched")} />
          </main>
        )}
      </>
    );
  }
  return <FamilyList list={who.appointments} />;
}

function FamilyList({ list }: { list: FamilyAppt[] }) {
  const now = new Date();
  const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const shown = list.filter((a) => a.status !== "cancelled" || a.starts_at.slice(0, 10) >= key);
  const upcoming = shown.filter((a) => a.starts_at.slice(0, 10) >= key && a.status !== "done");
  const past = shown.filter((a) => !upcoming.includes(a)).reverse();
  const row = (a: FamilyAppt) => (
    <div key={a.id} className="ask-item">
      <div>
        <b>{a.label}</b> <span className={`sc-st ${a.status}`}>{a.status_label}</span>
      </div>
      <div className="small muted">{[a.place, `約 ${a.duration} 分鐘`].filter(Boolean).join("・")}</div>
      {a.note && <div className="small">備註：{a.note}</div>}
    </div>
  );
  return (
    <main className="page narrow-page">
      <div className="card">
        <h2>即將進行</h2>
        {upcoming.length ? upcoming.map(row) : <p className="muted">目前沒有安排的訪視。</p>}
      </div>
      {past.length > 0 && (
        <div className="card">
          <h2>最近的紀錄</h2>
          {past.map(row)}
        </div>
      )}
      <p className="note">訪視時間由個管師安排；如需申請、改期或取消，請直接在聊天室留言給我們。</p>
    </main>
  );
}
