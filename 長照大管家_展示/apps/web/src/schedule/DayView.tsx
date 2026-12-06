/** 行事曆的日檢視與行程列（docs/15 C3 從 SchedulePage 拆出）。 */
import { type ReactNode } from "react";
import { apptName, dayLayout, remindText, ymd, type Appt, type Meta } from "./logic";
import { HOUR_PX } from "./scheduleShared";

export function KindTag({ a }: { a: Appt }) {
  return <span className={`sc-kind ${a.kind}`}>{(a.kind_label || "").slice(0, 1)}</span>;
}

export function Item({ a, meta, withDate, onOpen, children }: { a: Appt; meta: Meta; withDate?: boolean; onOpen: () => void; children?: ReactNode }) {
  const desc = [a.place, `${a.duration} 分鐘`, a.staff_name ? `負責：${a.staff_name}` : ""].filter(Boolean).join("・");
  const extra = [
    a.created_by === "user" ? "個案申請" : "",
    !a.case_id ? "未連結 LINE" : "",
  ].filter(Boolean);
  const rt = remindText(a, meta.remind_options);
  return (
    <div className="sc-item">
      <button type="button" className="sc-item-main" onClick={onOpen}>
        <div className="t">
          <KindTag a={a} />
          {withDate ? a.label : a.starts_at.slice(11)}　{apptName(a)} <span className={`sc-st ${a.status}`}>{a.status_label}</span>
        </div>
        <div className="d">
          {desc}
          {extra.length ? "・" + extra.join("・") : ""}
          {a.note && <div>備註：{a.note}</div>}
          {a.staff_note && <div>內部：{a.staff_note}</div>}
          {rt && <div>{rt}</div>}
        </div>
      </button>
      {children}
    </div>
  );
}

export function DayView({ day, list, meta, onOpen, onAdd }: { day: string; list: Appt[]; meta: Meta; onOpen: (a: Appt) => void; onAdd: (time: string) => void }) {
  const { h0, h1, placed } = dayLayout(list, meta.hours);
  const hol = meta.holidays[day];
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const hours = Array.from({ length: h1 - h0 }, (_, i) => h0 + i);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return (
    <>
      {hol && <div className="sc-dayhol">🎌 國定假日：{hol}</div>}
      <div className="sc-day" style={{ height: (h1 - h0) * HOUR_PX }}>
        {hours.map((hr) => (
          <div
            key={hr}
            className="sc-hr"
            style={{ top: (hr - h0) * HOUR_PX, height: HOUR_PX }}
            onClick={(e) => {
              const half = e.nativeEvent.offsetY >= HOUR_PX / 2 ? ":30" : ":00";
              onAdd(pad2(hr) + half);
            }}
          >
            <span className="lbl">{pad2(hr)}:00</span>
          </div>
        ))}
        <div className="sc-lanes">
          {placed.map((g) => (
            <button
              key={g.a.id}
              type="button"
              className={`sc-evb ${g.a.status}`}
              title={`${g.a.kind_label}・${apptName(g.a)}`}
              style={{
                top: ((g.s - h0 * 60) / 60) * HOUR_PX,
                height: Math.max(((g.e - g.s) / 60) * HOUR_PX - 2, 22),
                left: `calc(${(100 / g.n) * g.lane}% + 2px)`,
                width: `calc(${100 / g.n}% - 4px)`,
              }}
              onClick={() => onOpen(g.a)}
            >
              <div className="tt">
                <KindTag a={g.a} />
                {g.a.starts_at.slice(11)} {apptName(g.a)}
              </div>
              <div className="dd">{[g.a.place, `${g.a.duration} 分鐘`, g.a.staff_name].filter(Boolean).join("・")}</div>
            </button>
          ))}
        </div>
        {day === ymd(now) && nowMin >= h0 * 60 && nowMin <= h1 * 60 && (
          <div className="sc-now" style={{ top: ((nowMin - h0 * 60) / 60) * HOUR_PX }} />
        )}
        {!placed.length && <div className="sc-dayempty">這天沒有行程，點時段可以新增</div>}
      </div>
    </>
  );
}
