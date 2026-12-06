/** ⚙️ 管理頁：資料保存期限（docs/15 C3 從 AdminPage 拆出）。 */
import { useState } from "react";
import { useFeedback } from "../../ui/feedback";
import { type Settings } from "../logic";
import { Card, type Save } from "./shared";

export function Retention({ s, save }: { s: Settings; save: Save }) {
  const fb = useFeedback();
  const [files, setFiles] = useState(String(s.keep_files_days));
  const [text, setText] = useState(String(s.keep_text_days));
  const last = s.retention_last;
  const mb = s.storage.bytes === null ? null : (s.storage.bytes / 1048576).toFixed(1);
  return (
    <Card title="資料保存期限">
      <div className="adm-form">
        <label>
          圖片與檔案保存（天）
          <input type="number" min={s.keep_ranges.files[0]} max={s.keep_ranges.files[1]} value={files} onChange={(e) => setFiles(e.target.value)} />
          <span className="small muted">
            到期刪除檔案，對話裡會顯示「已過保存期限」（可設 {s.keep_ranges.files[0]}～{s.keep_ranges.files[1]} 天）
          </span>
        </label>
        <label>
          文字訊息保存（天）
          <input type="number" min={s.keep_ranges.text[0]} max={s.keep_ranges.text[1]} value={text} onChange={(e) => setText(e.target.value)} />
          <span className="small muted">
            到期整則訊息刪除（可設 {s.keep_ranges.text[0]}～{s.keep_ranges.text[1]} 天）
          </span>
        </label>
        <button
          type="button"
          className="primary"
          onClick={async () => {
            const ok = await fb.confirm(
              `圖片與檔案保存 ${files} 天、文字訊息保存 ${text} 天。\n縮短期限後，明天清晨會刪除超過期限的資料，刪除後無法復原。確定儲存？`,
              "確定儲存",
              true,
            );
            if (ok) await save({ keep_files_days: Number(files), keep_text_days: Number(text) }, "已儲存");
          }}
        >
          儲存
        </button>
      </div>
      <p className="muted small">每天清晨 3 點後自動清除超過期限的資料。記事本、個案計畫、行事曆、備忘錄與稽核紀錄不受影響。</p>
      <p className="muted small">
        {s.storage.files === null ? "目前讀不到儲存空間用量。" : `目前保存的圖片與檔案：${s.storage.files} 個，共 ${mb} MB。`}
        {last ? `上次清理：${String(last.at).replace("T", " ").slice(0, 16)}，刪除圖片／檔案 ${last.files} 個、訊息 ${last.messages} 則。` : "尚未執行過清理。"}
      </p>
    </Card>
  );
}
