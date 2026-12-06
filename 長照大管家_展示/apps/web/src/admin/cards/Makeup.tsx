/** ⚙️ 管理頁：補班日（docs/15 C3 從 AdminPage 拆出）。 */
import { useState } from "react";
import { useFeedback } from "../../ui/feedback";
import { twToday, weekdayOf, type Settings } from "../logic";
import { Card, DayChip, type Save } from "./shared";

export function Makeup({ s, save }: { s: Settings; save: Save }) {
  const fb = useFeedback();
  const [date, setDate] = useState("");
  const [name, setName] = useState("");
  const today = twToday();
  const cur = () => s.makeup_days.map((d) => ({ date: d, name: s.makeup_names[d] ?? "" }));
  return (
    <Card title="補班日">
      <p className="muted small">
        週六要上班的日子（依人事總處辦公日曆表）。補班日算工作日：各項「幾個工作日內」的期限會把這天算進去，機器人回覆模式也照上班時間。115、116 年都沒有補班日，有的年度再新增。
      </p>
      <div className="adm-form">
        <label>
          新增日期
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label>
          名稱
          <input value={name} maxLength={20} placeholder="例如：補 2/20 上班" onChange={(e) => setName(e.target.value)} />
        </label>
        <button
          type="button"
          className="primary"
          onClick={async () => {
            if (!date) return fb.toast("請先選日期");
            if (s.makeup_days.includes(date)) return fb.toast("這天已經在清單裡");
            const wd = weekdayOf(date);
            if (await save({ makeup_days: [...cur(), { date, name: name.trim() }] }, wd === "日" || wd === "六" ? "已新增補班日" : "已新增（這天是平日，本來就是工作日）")) {
              setDate("");
              setName("");
            }
          }}
        >
          新增
        </button>
      </div>
      {s.makeup_days.length ? (
        [...s.makeup_days]
          .sort()
          .reverse()
          .map((d) => (
            <DayChip
              key={d}
              d={d}
              name={s.makeup_names[d] ?? ""}
              past={d < today}
              onDel={async () => {
                if (!(await fb.confirm(`把 ${d} 從補班日刪除？刪除後這天不算工作日。`, "確定刪除", true))) return;
                await save({ makeup_days: cur().filter((x) => x.date !== d) }, "已刪除");
              }}
            />
          ))
      ) : (
        <div className="muted small">目前沒有補班日（115、116 年辦公日曆表都沒有補班）</div>
      )}
    </Card>
  );
}
