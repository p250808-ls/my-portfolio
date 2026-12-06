/** 手機版通訊錄的「加入官方 LINE」頁籤：官方帳號 ID 與 QR Code，個管師家訪時給家屬掃描或搜尋（2026-12-02）。 */
import { useFeedback } from "../ui/feedback";

/** 官方 LINE 帳號的 ID 與加好友連結（QR Code 圖檔 public/line-official-qr.png 就是這個連結） */
export const OFFICIAL_LINE_ID = "@877gpmtk";
export const OFFICIAL_LINE_URL = `https://line.me/R/ti/p/${OFFICIAL_LINE_ID}`;

export default function OfficialLine() {
  const { toast } = useFeedback();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(OFFICIAL_LINE_ID);
      toast("已複製 ID");
    } catch {
      toast("無法複製，請長按 ID 自行複製");
    }
  };
  return (
    <main className="page">
      <section className="card ol-card">
        <h2>加入官方 LINE</h2>
        <p className="muted">請家屬用 LINE 掃描下方 QR Code，或在 LINE 搜尋 ID 加入好友。</p>
        <img className="ol-qr" src="/line-official-qr.png" width={240} height={240} alt={`官方 LINE 加好友 QR Code（${OFFICIAL_LINE_ID}）`} />
        <div className="ol-id">
          <span className="muted small">LINE ID</span>
          <b>{OFFICIAL_LINE_ID}</b>
          <button type="button" onClick={() => void copy()}>
            複製
          </button>
        </div>
        <a className="ol-add" href={OFFICIAL_LINE_URL}>
          用這支手機加入好友
        </a>
      </section>
    </main>
  );
}
