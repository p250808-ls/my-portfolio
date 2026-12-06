/** 個案頁中間：對話與回覆（每 5 秒更新、往前載入、免費回覆倒數、超時確認推送；docs/15 C3 從 CasesPage 拆出）。 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, type GetToken } from "../api";
import { useFeedback } from "../ui/feedback";
import { caseName, fmtTime, messageBody, messageMeta, replyHint, type CaseDetail, type Message } from "./logic";
import { FileImage, FileLink, StatusChip } from "./CaseParts";

// ---------------------------------------------------------------- 對話與回覆
export interface ChatProps {
  detail: CaseDetail;
  older: Message[];
  hasOlder: boolean;
  onOlder: () => void;
  onBack: () => void;
  call: <T>(path: string, body?: unknown) => Promise<T>;
  getToken: GetToken;
  onSent: (delivery: string) => Promise<void>;
  quota: { available: boolean; used?: number; type?: string; value?: number } | null;
}

export function Chat({ detail, older, hasOlder, onOlder, onBack, call, getToken, onSent, quota }: ChatProps) {
  const { confirm, toast } = useFeedback();
  const c = detail.case;
  const msgs = useMemo(() => {
    const first = detail.messages[0]?.id ?? Infinity;
    return [...older.filter((m) => m.id < first), ...detail.messages];
  }, [older, detail.messages]);
  const box = useRef<HTMLDivElement>(null);
  const lastId = useRef(0);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [left, setLeft] = useState(detail.reply_window);

  // 新訊息進來時：原本就在最下面才自動捲到底（正在往上看舊訊息時不打擾）
  useEffect(() => {
    const el = box.current;
    const newest = detail.messages.at(-1)?.id ?? 0;
    if (!el || newest === lastId.current) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (lastId.current === 0 || atBottom) el.scrollTop = el.scrollHeight;
    lastId.current = newest;
  }, [detail.messages]);

  // 免費回覆倒數（伺服器每 5 秒給一次剩餘秒數，中間自己倒數）
  useEffect(() => setLeft(detail.reply_window), [detail.reply_window]);
  useEffect(() => {
    if (left <= 0) return;
    const t = window.setTimeout(() => setLeft((x) => Math.max(0, x - 1)), 1000);
    return () => window.clearTimeout(t);
  }, [left]);

  const send = async () => {
    const t = text.trim();
    if (!t || sending) return;
    setSending(true);
    try {
      let r: { delivery: string };
      try {
        r = await call(`/api/cases/${c.id}/reply`, { text: t });
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 409) throw e;
        if (!(await confirm(`${e.message}\n\n確定要傳送嗎？`, "傳送"))) return;
        r = await call(`/api/cases/${c.id}/reply`, { text: t, allow_push: true });
      }
      setText("");
      toast(r.delivery === "reply" ? "已回覆（免費）" : "已傳送（推送）");
      await onSent(r.delivery);
    } catch (e) {
      toast(e instanceof Error ? e.message : "傳送失敗");
    } finally {
      setSending(false);
    }
  };

  const hint = replyHint(left);
  return (
    <section className="card cs-chat" aria-label="對話">
      <header className="cs-chat-head">
        <button type="button" className="cs-back" onClick={onBack}>
          ← 個案列表
        </button>
        <b className="cs-chat-name">{caseName(c)}</b>
        <StatusChip status={c.status} />
      </header>
      <div className="cs-msgs" ref={box} aria-live="polite">
        {hasOlder && (
          <div className="cs-older">
            <button type="button" onClick={onOlder}>
              載入更早的訊息
            </button>
          </div>
        )}
        {msgs.length === 0 && <div className="empty">還沒有對話紀錄</div>}
        {msgs.map((m) => (
          <Bubble key={m.id} m={m} getToken={getToken} />
        ))}
      </div>
      {c.no_line ? (
        <div className="msg warn">
          這位個案未加 LINE（由照管名冊建立），無法傳送訊息；電訪、家訪等追蹤工作照常記錄。家屬加入 LINE 後，在新的個案右側「可能是同一位長者」把它併入這位個案。
        </div>
      ) : c.followed ? (
        <div className="cs-composer">
          <textarea
            rows={3}
            maxLength={2000}
            placeholder="回覆家屬（Ctrl＋Enter 送出）"
            aria-label="回覆內容"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && e.ctrlKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div className="cs-send">
            <span className={hint.free ? "cs-free" : "muted small"}>{hint.text}</span>
            {quota?.available && (
              <span className="muted small">
                本月訊息：已用 {quota.used ?? "?"}
                {quota.type === "limited" ? `／上限 ${quota.value}` : ""}
              </span>
            )}
            <button type="button" className="primary" disabled={sending || !text.trim()} onClick={() => void send()}>
              {sending ? "傳送中…" : "傳送"}
            </button>
          </div>
        </div>
      ) : (
        <div className="msg warn">個案已封鎖官方帳號，無法傳送訊息。</div>
      )}
    </section>
  );
}

export function Bubble({ m, getToken }: { m: Message; getToken: GetToken }) {
  if (m.direction === "system")
    return (
      <div className="cs-sys">
        — {m.text}・{fmtTime(m.created_at)} —
      </div>
    );
  const out = m.direction !== "in";
  const b = messageBody(m);
  const meta = messageMeta(m);
  return (
    <div className={`cs-msg ${out ? "out" : ""} ${m.direction === "bot" ? "bot" : ""}`}>
      <div className="cs-bubble">
        {b.type === "text" && b.text}
        {b.type === "note" && <span className="muted">{b.text}</span>}
        {b.type === "image" && <FileImage id={m.id} getToken={getToken} />}
        {b.type === "file" && <FileLink id={m.id} label={b.label} getToken={getToken} />}
        {b.type === "sticker" && <img className="cs-sticker" src={b.url} alt="貼圖" referrerPolicy="no-referrer" />}
      </div>
      <div className="cs-meta">
        {meta.who} {fmtTime(m.created_at)}
        {meta.how}
        {meta.unread && <b className="cs-unread">未讀</b>}
      </div>
    </div>
  );
}
