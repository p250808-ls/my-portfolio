/** ⚙️ 管理頁：標籤（docs/15 C3 從 AdminPage 拆出）。 */
import { useCallback, useEffect, useState } from "react";
import { ApiError } from "../../api";
import { useFeedback } from "../../ui/feedback";
import { Card, type Call, type Tag } from "./shared";

export function Tags({ call }: { call: Call }) {
  const fb = useFeedback();
  const [tags, setTags] = useState<Tag[]>([]);
  const [name, setName] = useState("");
  const [color, setColor] = useState("#24566E");
  const load = useCallback(async () => {
    try {
      setTags((await call<{ tags: Tag[] }>("/api/tags")).tags);
    } catch {
      setTags([]);
    }
  }, [call]);
  useEffect(() => void load(), [load]);
  return (
    <Card title="標籤">
      <div className="adm-form">
        <label>
          名稱
          <input maxLength={20} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          顏色
          <input type="color" value={color} onChange={(e) => setColor(e.target.value)} />
        </label>
        <button
          type="button"
          className="primary"
          onClick={async () => {
            try {
              await call("/api/tags", { name, color });
              setName("");
              fb.toast("已新增標籤");
              await load();
            } catch (e) {
              fb.toast(e instanceof ApiError ? e.message : "新增失敗");
            }
          }}
        >
          新增標籤
        </button>
      </div>
      {tags.length ? (
        <table className="db">
          <thead>
            <tr>
              <th>標籤</th>
              <th>個案數</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {tags.map((t) => (
              <tr key={t.id}>
                <td>
                  <span className="cs-chip" style={/^#[0-9a-fA-F]{6}$/.test(t.color) ? { color: t.color, borderColor: t.color } : undefined}>
                    {t.name}
                  </span>
                </td>
                <td>{t.n}</td>
                <td>
                  <button
                    type="button"
                    className="danger-text"
                    onClick={async () => {
                      if (!(await fb.confirm("刪除標籤會一併移除所有個案上的這個標籤，確定？", "確定刪除", true))) return;
                      try {
                        await call("/api/tags", { delete: t.id });
                        fb.toast("已刪除");
                        await load();
                      } catch (e) {
                        fb.toast(e instanceof ApiError ? e.message : "刪除失敗");
                      }
                    }}
                  >
                    刪除
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="muted">尚未建立標籤</div>
      )}
    </Card>
  );
}
