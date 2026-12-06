import { useEffect, useState, type FormEvent } from "react";
import { BASE } from "./api";
import { AUTH_MODE, GOOGLE_NOTE, loginError, useAuth } from "./auth";
import { takeIdleNotice } from "./idle";
import { externalUrl, inAppBrowser } from "./inApp";

const IN_APP = typeof navigator === "undefined" ? null : inAppBrowser(navigator.userAgent);

export default function LoginPage({ notice }: { notice?: string }) {
  const auth = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false); // 2026-11-29 使用者要求：可以看見自己輸入的密碼
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(notice ?? "");
  const [info, setInfo] = useState(takeIdleNotice); // 閒置 1 小時自動登出後的提示
  const [demo, setDemo] = useState(false);
  useEffect(() => {
    if (AUTH_MODE !== "firebase") return;
    fetch(`${BASE}/api/login_info`)
      .then((r) => r.json() as Promise<{ demo?: boolean }>)
      .then((j) => setDemo(!!j.demo), () => setDemo(false));
  }, []);

  const run = async (fn: () => Promise<void> | void) => {
    setBusy(true);
    setErr("");
    setInfo("");
    try {
      await fn();
    } catch (e) {
      setErr(loginError(e));
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (AUTH_MODE === "dev") {
      const v = email.trim();
      if (!/^[^\s@]+@[^\s@]+$/.test(v)) return setErr("請輸入人員名單上的 Email");
      return void run(() => auth.loginDev(v));
    }
    if (!email.trim() || !password) return setErr("請輸入帳號與密碼");
    void run(() => auth.loginPassword(email.trim(), password));
  };

  return (
    <main className="login">
      <div className="card login-card">
        <h1>長照大管家</h1>
        <p className="muted">個管師登入</p>
        {AUTH_MODE === "none" && <div className="msg err">尚未設定 Firebase 登入，請聯絡系統管理員。</div>}
        {AUTH_MODE === "firebase" && IN_APP && (
          // App 內建瀏覽器（LINE 等）：Google 不允許在這裡登入，登入視窗會變白畫面
          <div className="msg warn">
            {IN_APP === "line" ? "LINE 內建的瀏覽器不能用 Google 登入。" : "App 內建的瀏覽器不能用 Google 登入。"}
            請改用手機的瀏覽器（Safari 或 Chrome）開啟；用帳號密碼登入則不受影響。
            {IN_APP === "line" ? (
              <button type="button" className="wide" onClick={() => (window.location.href = externalUrl(window.location.href))}>
                改用手機瀏覽器開啟
              </button>
            ) : (
              <span>（按右上或右下角的選單，選「用瀏覽器開啟」）</span>
            )}
          </div>
        )}
        {AUTH_MODE === "firebase" && (
          <>
            <button
              type="button"
              className="google"
              disabled={busy}
              onClick={() => (IN_APP === "line" ? (window.location.href = externalUrl(window.location.href)) : void run(auth.loginGoogle))}
            >
              <span aria-hidden="true">G</span> 用 Google 帳號登入
            </button>
            <p className="muted small">{GOOGLE_NOTE}</p>
            <div className="divider">或用帳號密碼</div>
          </>
        )}
        {AUTH_MODE === "dev" && (
          <div className="msg warn">本機開發模式：只要輸入人員名單上的 Email，不需要密碼（gateway 需設 AUTH_MODE=dev）。</div>
        )}
        {AUTH_MODE !== "none" && (
          <form onSubmit={submit} noValidate>
            <label className="lbl" htmlFor="email">
              Email
            </label>
            <input id="email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
            {AUTH_MODE === "firebase" && (
              <>
                <label className="lbl" htmlFor="password">
                  密碼
                </label>
                <div className="pw-field">
                  <input
                    id="password"
                    type={showPw ? "text" : "password"}
                    autoComplete="current-password"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  <button
                    type="button"
                    className="pw-toggle"
                    aria-pressed={showPw}
                    aria-controls="password"
                    onClick={() => setShowPw((v) => !v)}
                  >
                    {showPw ? "隱藏" : "顯示"}
                  </button>
                </div>
              </>
            )}
            <button type="submit" className="primary wide" disabled={busy}>
              {busy ? "登入中…" : "登入"}
            </button>
          </form>
        )}
        {AUTH_MODE === "firebase" && (
          // 2026-12-01 使用者要求：原本的「忘記密碼？」容易被當成 Google 帳號的忘記密碼，改寫清楚只管本系統的密碼
          <>
            <button
              type="button"
              className="link small"
              disabled={busy}
              onClick={() => {
                const v = email.trim();
                if (!/^[^\s@]+@[^\s@]+$/.test(v)) return setErr("請先在上面填 Email，再按「設定或重設本系統的密碼」");
                void run(async () => {
                  await auth.resetPassword(v);
                  setInfo(`如果 ${v} 是登記過的帳號，會收到一封設定密碼的信，請依信中連結設定新密碼；設定完按「繼續」回到登入頁。`);
                });
              }}
            >
              設定或重設本系統的密碼
            </button>
            <p className="muted small">只用於上方「帳號密碼」登入。Google 帳號的密碼由 Google 管理，忘記時請到 Google 的登入畫面重設。</p>
          </>
        )}
        {err && <div className="msg err">{err}</div>}
        {info && <div className="msg ok">{info}</div>}
        {AUTH_MODE === "firebase" && demo && (
          <button type="button" className="wide" disabled={busy} onClick={() => void run(auth.loginDemo)}>
            使用展示帳號體驗（不會儲存任何修改）
          </button>
        )}
        <p className="muted small">只有管理員登記過的人員可以使用。</p>
      </div>
    </main>
  );
}
