/** 頁面上的確認框與提示訊息（不用瀏覽器的 confirm／alert：有些瀏覽器會擋掉，同舊系統）。 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

interface ConfirmReq {
  text: string;
  ok: string;
  danger?: boolean;
  resolve: (v: boolean) => void;
}

interface Feedback {
  confirm: (text: string, ok: string, danger?: boolean) => Promise<boolean>;
  toast: (text: string) => void;
}

const Ctx = createContext<Feedback | null>(null);

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [req, setReq] = useState<ConfirmReq | null>(null);
  const [msg, setMsg] = useState("");
  const timer = useRef<number>();

  const confirm = useCallback(
    (text: string, ok: string, danger = false) => new Promise<boolean>((resolve) => setReq({ text, ok, danger, resolve })),
    [],
  );
  const toast = useCallback((text: string) => {
    setMsg(text);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMsg(""), 2400);
  }, []);

  const close = (v: boolean) => {
    req?.resolve(v);
    setReq(null);
  };

  return (
    <Ctx.Provider value={{ confirm, toast }}>
      {children}
      {req && <ConfirmDialog req={req} onClose={close} />}
      <div className={`toast ${msg ? "show" : ""}`} role="status" aria-live="polite">
        {msg}
      </div>
    </Ctx.Provider>
  );
}

function ConfirmDialog({ req, onClose }: { req: ConfirmReq; onClose: (v: boolean) => void }) {
  const okRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    okRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="overlay" onClick={(e) => e.target === e.currentTarget && onClose(false)}>
      <div className="dialog" role="alertdialog" aria-modal="true" aria-describedby="confirm-text">
        <p id="confirm-text">{req.text}</p>
        <div className="btns">
          <button type="button" onClick={() => onClose(false)}>
            取消
          </button>
          <button type="button" ref={okRef} className={req.danger ? "danger" : "primary"} onClick={() => onClose(true)}>
            {req.ok}
          </button>
        </div>
      </div>
    </div>
  );
}

export function useFeedback(): Feedback {
  const v = useContext(Ctx);
  if (!v) throw new Error("useFeedback 要放在 FeedbackProvider 裡");
  return v;
}

/** 複製到剪貼簿；舊瀏覽器或沒有權限時退回 execCommand。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}
