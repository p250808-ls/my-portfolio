/** LINE 裡開的網頁（LIFF）。LIFF Endpoint URL＝https://your-firebase-project.web.app/liff
 *   /liff           費用試算（liff.line.me/{LIFF_ID}）
 *   /liff/ask       問題詢問（家屬）
 *   /liff/law       法規查詢（綁定 LINE 的個管師）
 *   /liff/schedule  行事曆（個管師版可新增修改；家屬只能看自己的行程）
 *   /liff/contacts  通訊錄（綁定 LINE 的個管師；⑦）＋「加入官方 LINE」頁籤（ID 與 QR Code）
 */
import { useEffect, useState } from "react";
import { BASE } from "../api";
import ContactsPage from "../contacts/ContactsPage";
import LawPage from "../law/LawPage";
import { FeedbackProvider } from "../ui/feedback";
import AskPage from "./AskPage";
import CalcPage from "./CalcPage";
import LiffSchedule from "./LiffSchedule";
import OfficialLine from "./OfficialLine";
import { backGuard, initLiff, liffToken } from "./liff";

type Route = "calc" | "ask" | "law" | "schedule" | "contacts";

function routeOf(path: string): Route {
  const p = path.replace(/\/+$/, "");
  if (p === "/liff/ask") return "ask";
  if (p === "/liff/law") return "law";
  if (p === "/liff/schedule") return "schedule";
  if (p === "/liff/contacts") return "contacts";
  return "calc";
}

const TITLES: Record<Route, string> = {
  calc: "長照費用試算",
  ask: "💬 問題詢問",
  law: "⚖️ 法規查詢",
  schedule: "📅 行事曆",
  contacts: "📇 通訊錄",
};

export default function LiffApp() {
  const [state, setState] = useState<"init" | "ready" | "error">("init");
  const [route, setRoute] = useState<Route>(routeOf(location.pathname));
  const redirecting = new URLSearchParams(location.search).has("liff.state");

  useEffect(() => {
    document.title = TITLES[route];
  }, [route]);

  useEffect(() => {
    initLiff()
      .then(() => {
        // 帶 liff.state 時 liff.init 會轉到真正的頁面；網址改變後重新判斷要顯示哪一頁
        setRoute(routeOf(location.pathname));
        setState("ready");
        backGuard();
      })
      .catch((e: unknown) => {
        console.warn("LIFF 初始化失敗", e);
        setState(routeOf(location.pathname) === "calc" ? "ready" : "error"); // 試算不需要 LINE 身分
      });
  }, []);

  if (redirecting && state === "init") return <div className="center muted">開啟中…</div>;

  return (
    <FeedbackProvider>
      <header className="liff-head">
        <h1>{TITLES[route]}</h1>
      </header>
      {state === "init" && <div className="center muted">載入中…</div>}
      {state === "error" && (
        <main className="page">
          <div className="card">
            <div className="msg err">請從 LINE 官方帳號的選單開啟這一頁。</div>
          </div>
        </main>
      )}
      {state === "ready" && route === "calc" && <CalcPage />}
      {state === "ready" && route === "ask" && <AskPage />}
      {state === "ready" && route === "law" && <LiffLaw />}
      {state === "ready" && route === "schedule" && <LiffSchedule />}
      {state === "ready" && route === "contacts" && <LiffContacts />}
    </FeedbackProvider>
  );
}

/** 通訊錄＋「加入官方 LINE」兩個頁籤；切換時通訊錄不卸掉（搜尋條件保留、不重讀）。 */
function LiffContacts() {
  const [tab, setTab] = useState<"contacts" | "line">("contacts");
  return (
    <>
      <div className="cs-seg liff-tabs" role="tablist" aria-label="通訊錄頁籤">
        {(
          [
            ["contacts", "通訊錄"],
            ["line", "加入官方 LINE"],
          ] as const
        ).map(([k, label]) => (
          <button type="button" role="tab" key={k} className={tab === k ? "on" : ""} aria-selected={tab === k} onClick={() => setTab(k)}>
            {label}
          </button>
        ))}
      </div>
      <div hidden={tab !== "contacts"}>
        <ContactsPage getToken={liffToken} isAdmin={false} path="/api/liff/schedule/staff/contacts" />
      </div>
      {tab === "line" && <OfficialLine />}
    </>
  );
}

function LiffLaw() {
  const [me, setMe] = useState<"loading" | "staff" | string>("loading");
  useEffect(() => {
    (async () => {
      const tok = await liffToken();
      if (!tok) return;
      const r = await fetch(`${BASE}/api/liff/me`, {
        headers: { authorization: `Bearer ${tok}` },
      });
      const j = (await r.json().catch(() => ({}))) as { role?: string; error?: string };
      if (!r.ok) return setMe(j.error ?? "登入已過期，請從選單重新開啟");
      setMe(j.role === "staff" ? "staff" : "法規查詢只開放給個管師；請先請管理員在後台綁定您的 LINE 帳號。");
    })().catch(() => setMe("連不上伺服器，請稍後再試"));
  }, []);
  if (me === "loading") return <div className="center muted">確認身分中…</div>;
  if (me !== "staff")
    return (
      <main className="page">
        <div className="card">
          <div className="msg err">{me}</div>
        </div>
      </main>
    );
  return (
    <LawPage
      me={{ demo: false }}
      base="/api/liff/law"
      getToken={liffToken}
      footnote="紀錄只有自己看得到，和電腦後台的「法規查詢」共用。"
    />
  );
}

