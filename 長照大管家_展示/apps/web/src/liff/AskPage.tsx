/** 問題詢問（家屬）：留言給個管師，送出後進後台該個案的對話（開頭標「【問題詢問】」）。同舊系統 ask.html。
 *  2026-11-28 起可以附加照片或 PDF（最多 3 個），每個附件在後台對話裡另成一則，接在問題後面。 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../api";
import { useFeedback } from "../ui/feedback";
import { ASK_ACCEPT, ASK_MAX_BYTES, ASK_MAX_FILES, addAskFiles, canPreview, fmtSize } from "./askFiles";
import { closeWindow, liffToken } from "./liff";

interface Ask {
  text: string;
  created_at: string;
  /** 個管師在後台看過了（LINE 聊天室對表單送出的問題無法顯示已讀） */
  read?: boolean;
}

interface Picked {
  file: File;
  /** 縮圖網址（只有 JPG、PNG） */
  url: string | null;
}

const MAX = 1000;

function when(iso: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  return m ? `${Number(m[1])}/${Number(m[2])} ${m[3]}:${m[4]}` : iso;
}

export default function AskPage() {
  const { confirm } = useFeedback();
  const [list, setList] = useState<Ask[] | null>(null);
  const [text, setText] = useState("");
  const [picked, setPicked] = useState<Picked[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [fatal, setFatal] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    (async () => {
      const tok = await liffToken();
      if (!tok) return;
      setList((await api<{ asks: Ask[] }>("/api/liff/ask", tok)).asks);
    })().catch((e: Error) => setFatal(e.message));
  }, []);

  // 離開頁面時釋放縮圖
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  useEffect(() => () => pickedRef.current.forEach((p) => p.url && URL.revokeObjectURL(p.url)), []);

  const clearFiles = () => {
    picked.forEach((p) => p.url && URL.revokeObjectURL(p.url));
    setPicked([]);
  };

  const addFiles = (chosen: FileList | null) => {
    if (!chosen?.length) return;
    const r = addAskFiles(
      picked.map((p) => p.file),
      Array.from(chosen),
    );
    const added = r.files.slice(picked.length).map((file) => ({ file, url: canPreview(file) ? URL.createObjectURL(file) : null }));
    setPicked([...picked, ...added]);
    setMsg(r.error ? { ok: false, text: r.error } : null);
  };

  const removeFile = (i: number) => {
    const p = picked[i];
    if (p?.url) URL.revokeObjectURL(p.url);
    setPicked(picked.filter((_, j) => j !== i));
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (!t && picked.length === 0) return setMsg({ ok: false, text: "請先寫下想詢問的問題，或附上照片／文件" });
    if (busy) return;
    setBusy(true);
    try {
      let body: unknown = { text: t };
      if (picked.length) {
        const fd = new FormData();
        fd.set("text", t);
        picked.forEach((p) => fd.append("files", p.file, p.file.name));
        body = fd;
      }
      const r = await api<{ asks: Ask[] }>("/api/liff/ask", await liffToken(), body);
      setText("");
      clearFiles();
      setList(r.asks);
      setMsg({ ok: true, text: "✔ 已送出給個管師，上班時間會在 LINE 聊天室回覆您。" });
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if ((text.trim() || picked.length) && !(await confirm("取消這次詢問？已寫的內容和附件會清除。", "確定取消"))) return;
    setText("");
    clearFiles();
    closeWindow();
  };

  if (fatal) return <main className="page narrow-page"><div className="card"><div className="msg err">{fatal}</div></div></main>;
  if (!list) return <div className="center muted">載入中…</div>;

  return (
    <main className="page narrow-page">
      <p className="muted">留言給負責您的個管師，上班時間會盡快回覆</p>
      <form className="card" onSubmit={(e) => void submit(e)}>
        <label className="lbl" htmlFor="ask-q">
          想詢問的問題
        </label>
        <textarea
          id="ask-q"
          maxLength={MAX}
          value={text}
          placeholder={"例如：下週二的居家服務可以改到下午嗎？\n例如：媽媽最近常跌倒，可以申請哪些輔具？"}
          onChange={(e) => {
            setText(e.target.value);
            setMsg(null);
          }}
        />
        <div className="hint">
          <span>寫清楚是誰、什麼事，個管師比較好回覆。</span>
          <span>
            {text.length}／{MAX}
          </span>
        </div>

        <div className="ask-files">
          <input
            ref={fileInput}
            type="file"
            accept={ASK_ACCEPT}
            multiple
            hidden
            onChange={(e) => {
              addFiles(e.target.files);
              e.target.value = ""; // 同一個檔案移除後還能再選
            }}
          />
          {picked.length > 0 && (
            <ul className="ask-file-list">
              {picked.map((p, i) => (
                <li key={`${p.file.name}-${i}`}>
                  {p.url ? <img src={p.url} alt="" /> : <span className="ask-file-icon" aria-hidden="true">📄</span>}
                  <span className="ask-file-name">{p.file.name}</span>
                  <span className="ask-file-size">{fmtSize(p.file.size)}</span>
                  <button type="button" className="link" onClick={() => removeFile(i)} disabled={busy} aria-label={`移除 ${p.file.name}`}>
                    移除
                  </button>
                </li>
              ))}
            </ul>
          )}
          {picked.length < ASK_MAX_FILES && (
            <button type="button" className="ask-attach" onClick={() => fileInput.current?.click()} disabled={busy}>
              📎 附加照片或文件
            </button>
          )}
          <div className="hint">
            <span>
              照片（JPG、PNG、HEIC）或 PDF，最多 {ASK_MAX_FILES} 個，每個 {ASK_MAX_BYTES / 1_000_000} MB 以內。
            </span>
          </div>
        </div>

        <div className="btns">
          <button type="button" onClick={() => void cancel()} disabled={busy}>
            取消
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? (picked.length ? "上傳中…" : "送出中…") : "送出"}
          </button>
        </div>
      </form>
      {msg && (
        <div className="card">
          <div className={`msg ${msg.ok ? "ok" : "err"}`}>{msg.text}</div>
        </div>
      )}
      <div className="card note">個管師會在 LINE 聊天室回覆您。緊急狀況請撥打 119；長照相關問題也可以撥打 1966 長照專線。</div>
      <h2>最近送出的問題</h2>
      <div className="card">
        {list.length === 0 && <div className="empty">還沒有送出過問題</div>}
        {list.map((a, i) => (
          <div className="ask-item" key={i}>
            <div className="meta">
              {when(a.created_at)}・
              <span className={a.read ? "ask-read" : "ask-unread"}>{a.read ? "個管師已讀" : "尚未讀取"}</span>
            </div>
            <div className="ans">{a.text}</div>
          </div>
        ))}
      </div>
    </main>
  );
}
