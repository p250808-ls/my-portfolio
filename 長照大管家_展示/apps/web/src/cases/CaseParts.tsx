/** 個案頁共用的小元件、型別與常數：頭像、狀態、標籤、圖片與檔案（docs/15 C3 從 CasesPage 拆出）。 */
import { useEffect, useState } from "react";
import { authHeaders, BASE, type GetToken } from "../api";
import { useFeedback } from "../ui/feedback";
import { initial, tagColor, type CaseRow, type Tag } from "./logic";

export const LIST_EVERY = 10_000;
export const CHAT_EVERY = 5_000;

export interface CasesMe {
  id: number;
  role: "admin" | "manager";
  demo: boolean;
  delegators: number[];
}

export interface StaffItem {
  id: number;
  display_name: string;
  active?: boolean;
}

// ---------------------------------------------------------------- 小元件
export function Avatar({ c }: { c: CaseRow }) {
  return c.picture_url ? (
    <img className="cs-avatar" src={c.picture_url} alt="" referrerPolicy="no-referrer" />
  ) : (
    <span className="cs-avatar" aria-hidden="true">
      {initial(c)}
    </span>
  );
}

export function StatusChip({ status }: { status: string }) {
  return <span className={`cs-st ${status}`}>{status === "open" ? "待處理" : "處理完畢"}</span>;
}

export function TagChip({ t }: { t: Tag }) {
  const c = tagColor(t.color);
  return (
    <span className="cs-chip" style={{ color: c, borderColor: c }}>
      {t.name}
    </span>
  );
}

/** 個案圖片：要帶登入憑證才讀得到，所以先取回再用 blob 網址顯示；同一則訊息只取一次。 */
export const blobCache = new Map<number, string>();

export function useFileUrl(messageId: number, getToken: GetToken): [string | null, boolean] {
  const [url, setUrl] = useState<string | null>(blobCache.get(messageId) ?? null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (blobCache.has(messageId)) return;
    let alive = true;
    void (async () => {
      try {
        const tok = await getToken();
        const r = await fetch(`${BASE}/api/files/${messageId}`, { headers: authHeaders(tok) });
        if (!r.ok) throw new Error(String(r.status));
        const u = URL.createObjectURL(await r.blob());
        blobCache.set(messageId, u);
        if (alive) setUrl(u);
      } catch {
        if (alive) setFailed(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [messageId, getToken]);
  return [url, failed];
}

export function FileImage({ id, getToken }: { id: number; getToken: GetToken }) {
  const [url, failed] = useFileUrl(id, getToken);
  if (failed) return <span className="muted">[圖片（讀取失敗）]</span>;
  if (!url) return <span className="muted">圖片讀取中…</span>;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer">
      <img className="cs-img" src={url} alt="個案傳送的圖片" loading="lazy" />
    </a>
  );
}

export function FileLink({ id, label, getToken }: { id: number; label: string; getToken: GetToken }) {
  const { toast } = useFeedback();
  const download = async () => {
    try {
      const tok = await getToken();
      const r = await fetch(`${BASE}/api/files/${id}`, { headers: authHeaders(tok) });
      if (!r.ok) throw new Error(r.status === 404 ? "找不到檔案" : "下載失敗");
      const name = /filename="([^"]+)"/.exec(r.headers.get("content-disposition") ?? "")?.[1] ?? "file";
      const u = URL.createObjectURL(await r.blob());
      const a = document.createElement("a");
      a.href = u;
      a.download = name;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(u), 10_000);
    } catch (e) {
      toast(e instanceof Error ? e.message : "下載失敗");
    }
  };
  return (
    <button type="button" className="link" onClick={() => void download()}>
      {label}
    </button>
  );
}
