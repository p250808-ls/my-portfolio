import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, ApiError, setDemoAs } from "./api";
import { GOOGLE_NOTE, useAuth } from "./auth";
import { nextBack, type Spot } from "./backNav";
import AdminPage from "./admin/AdminPage";
import DelegPage from "./admin/DelegPage";
import CasesPage from "./cases/CasesPage";
import ContactsPage from "./contacts/ContactsPage";
import CalcPage from "./liff/CalcPage";
import PlannerPage from "./today/PlannerPage";
import { todaySource } from "./today/sources";
import LawPage from "./law/LawPage";
import LoginPage from "./LoginPage";
import { useIdleLogout } from "./idle";
import MemosPage from "./memos/MemosPage";
import PlansPage from "./plans/PlansPage";
import { backofficeSource } from "./schedule/sources";
import SchedulePage from "./schedule/SchedulePage";
import DashboardPage from "./work/DashboardPage";
import FlowsPage from "./work/FlowsPage";
import { backofficeWork } from "./work/sources";
import { FeedbackProvider, useFeedback } from "./ui/feedback";

export interface Me {
  id: number;
  display_name: string;
  role: "admin" | "manager";
  demo: boolean;
  /** 今天由我代理的人（個案列表的「代理中」） */
  delegators: number[];
  /** 展示帳號正在用某位虛擬個管師的身分檢視 */
  viewing?: boolean;
  /** 展示帳號可以選看的虛擬個管師 */
  demo_staff?: { id: number; display_name: string }[];
}

type Tab = "today" | "cases" | "schedule" | "flows" | "plans" | "memos" | "contacts" | "deleg" | "dashboard" | "admin" | "law" | "calc";
const SIMPLE: Record<string, Tab> = { "#law": "law", "#dashboard": "dashboard", "#contacts": "contacts", "#deleg": "deleg", "#admin": "admin", "#calc": "calc" };
const tabOf = (h: string): Tab =>
  SIMPLE[h] ??
  (h.startsWith("#schedule")
    ? "schedule"
    : h.startsWith("#flows")
      ? "flows"
      : h.startsWith("#plans")
        ? "plans"
        : h.startsWith("#memos")
          ? "memos"
          : h.startsWith("#cases")
            ? "cases"
            : "today"); // 登入後預設「📋 今日待辦」（docs/13 決定 1）
/** #memos:12＝打開第 12 則備忘錄；#memos:new＝新增 */
const memoOf = (h: string): number | "new" | null => {
  const m = /^#memos:(\d+|new)$/.exec(h);
  return m ? (m[1] === "new" ? "new" : Number(m[1])) : null;
};
/** #schedule:12＝只看個案 12 的行程；#flows:12＝新增流程時先選好個案 12；#plans:12＝只看個案 12 的計畫；#cases:12＝打開個案 12 */
const caseOf = (h: string): number | null => {
  const m = /^#(?:schedule|flows|plans|cases):(\d+)(?::new-\w+)?$/.exec(h);
  return m ? Number(m[1]) : null;
};
/** #schedule:12:new-home＝打開個案 12 的行事曆並直接新增家訪（進度圖的「排家訪」） */
const newKindOf = (h: string): "home" | "review" | "new" | null => {
  const m = /^#schedule:\d+:new-(home|review|new)$/.exec(h);
  return m ? (m[1] as "home" | "review" | "new") : null;
};

type Load = { state: "loading" } | { state: "ok"; me: Me } | { state: "denied"; message: string };

/** 最後一次在頁面內容裡點擊的時間（頂端導覽列不算）。只有緊接著這種點擊的換頁才算「從頁面裡的連結跳過去」、出現返回鍵；
 *  點導覽列、在網址列輸入、瀏覽器上一頁／下一頁都不算。 */
let pageClickAt = 0;
const onDocClick = (e: MouseEvent) => {
  const t = e.target;
  pageClickAt = t instanceof Element && t.closest(".top") ? 0 : Date.now();
};

export default function App() {
  const auth = useAuth();
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [tab, setTab] = useState<Tab>(tabOf(location.hash));
  // 每一頁自己最後的網址：藏起來的頁面（返回目標）照自己的網址顯示，不受目前網址影響
  const [hashes, setHashes] = useState<Partial<Record<Tab, string>>>(() => ({ [tabOf(location.hash)]: location.hash }));
  const [back, setBack] = useState<Spot | null>(null);
  const cur = useRef<Spot>({ tab: tabOf(location.hash), hash: location.hash });
  const backRef = useRef<Spot | null>(null);
  const scrolls = useRef<Record<string, number>>({});
  const schedSource = useMemo(() => backofficeSource(auth.getToken), [auth.getToken]);
  const workSource = useMemo(() => backofficeWork(auth.getToken), [auth.getToken]);
  const apiCall = useCallback(async <T,>(path: string, body?: unknown) => api<T>(path, await auth.getToken(), body), [auth]);
  const todaySrc = useMemo(() => todaySource(auth.getToken, false), [auth.getToken]);
  const [staff, setStaff] = useState<{ id: number; display_name: string; active?: boolean }[]>([]);
  useEffect(() => {
    const on = () => {
      const from = cur.current;
      const to: Spot = { tab: tabOf(location.hash), hash: location.hash };
      const prev = backRef.current;
      const returning = !!prev && to.tab === prev.tab && to.hash === prev.hash;
      const b = nextBack(prev, from, to, Date.now() - pageClickAt > 1000);
      if (to.tab !== from.tab) scrolls.current[from.tab] = window.scrollY;
      cur.current = to;
      backRef.current = b;
      setBack(b);
      setTab(to.tab as Tab);
      setHashes((h) => ({ ...h, [to.tab]: to.hash }));
      if (returning) {
        const y = scrolls.current[to.tab] ?? 0;
        requestAnimationFrame(() => window.scrollTo(0, y)); // 回到原本捲到的位置
      }
    };
    window.addEventListener("hashchange", on);
    document.addEventListener("click", onDocClick, true);
    return () => {
      window.removeEventListener("hashchange", on);
      document.removeEventListener("click", onDocClick, true);
    };
  }, []);

  const fetchMe = useCallback(async () => {
    try {
      setLoad({ state: "ok", me: await api<Me>("/api/me", await auth.getToken()) });
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : "登入失敗，請稍後再試";
      setLoad({ state: "denied", message: msg });
    }
  }, [auth]);

  useEffect(() => {
    if (auth.ready && auth.signedIn) void fetchMe();
    // 登出後清掉登入時的資料：不然人員清單會用已經沒有的憑證再讀一次（回 401）
    if (auth.ready && !auth.signedIn) setLoad({ state: "loading" });
  }, [auth.ready, auth.signedIn, fetchMe]);
  const loadStaff = useCallback(() => {
    void (async () => api<{ staff: typeof staff }>("/api/staff", await auth.getToken()))().then((r) => setStaff(r.staff), () => undefined);
  }, [auth]);
  useEffect(() => {
    if (auth.signedIn && load.state === "ok") loadStaff();
  }, [auth.signedIn, load.state, loadStaff]);

  useIdleLogout(auth.ready && auth.signedIn, auth.logout); // 閒置 1 小時自動登出

  if (!auth.ready) return <div className="center muted">載入中…</div>;
  if (!auth.signedIn) return <LoginPage />;
  if (load.state === "loading") return <div className="center muted">確認身分中…</div>;
  if (load.state === "denied") {
    return (
      <div className="center">
        <div className="card narrow">
          <div className="msg err">{load.message}</div>
          <p className="muted small">登入的帳號：{auth.label}</p>
          <p className="muted small">{GOOGLE_NOTE}</p>
          <button type="button" onClick={() => void auth.logout()}>
            改用其他帳號
          </button>
        </div>
      </div>
    );
  }

  const { me } = load;
  const isAdmin = me.role === "admin" && !me.demo;
  const caseFor = (t: Tab) => caseOf(hashes[t] ?? "");
  const memoOpen = memoOf(hashes.memos ?? "");
  // 目前這頁＋返回目標那頁都掛著；返回目標藏起來（不卸掉，狀態保留）
  const pane = (t: Tab, node: ReactNode) =>
    tab === t || back?.tab === t ? (
      <div className="tab-pane" hidden={tab !== t}>
        {node}
      </div>
    ) : null;
  const backLabel = back ? (ALL_NAV.find((x) => x.tab === back.tab)?.label.replace(/^\S+\s/, "") ?? "上一頁") : "";
  return (
    <FeedbackProvider>
      <header className="top">
        <div className="brand">長照大管家</div>
        <nav className="tabs" aria-label="功能">
          {DAILY.map((t) => (
            <TabLink key={t.tab} t={t} cur={tab} />
          ))}
          <span className="tab-sep" aria-hidden="true" />
          <NavMenu label="工具" items={TOOLS} cur={tab} />
          {isAdmin && <NavMenu label="管理" items={ADMIN} cur={tab} />}
        </nav>
        <UserMenu
          label={`${me.display_name}${me.role === "admin" ? "（管理員）" : ""}${me.demo ? "（展示帳號）" : ""}`}
          delegating={me.delegators.length}
          cur={tab}
          extra={auth.passwordUser ? <ChangePassword email={auth.label} send={auth.resetPassword} /> : null}
          logout={() => void auth.logout()}
        />
      </header>
      {me.demo && !!me.demo_staff?.length && (
        <div className="demo-bar">
          {/* 標題和選單分開放，窄螢幕換行時不會把一句話拆成兩半 */}
          <label>
            <span className="demo-bar-title">檢視誰的畫面</span>
            <select
              value={me.viewing ? String(me.id) : ""}
              onChange={(e) => {
                setDemoAs(e.target.value);
                location.reload(); // 各頁資料都要用新身分重抓，直接重新載入最單純
              }}
            >
              <option value="">展示帳號（全部虛擬個案）</option>
              {me.demo_staff.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.display_name}
                </option>
              ))}
            </select>
          </label>
          <span className="muted small">切換個管師可以看到各人的待辦、個案與行程不同；展示帳號不會儲存任何修改</span>
        </div>
      )}
      {back && (
        <div className="back-bar">
          <button type="button" className="back-btn" onClick={() => (location.hash = back.hash)}>
            ← 返回「{backLabel}」
          </button>
        </div>
      )}
      {pane(
        "today",
        <main className="page wide">
          <PlannerPage
            source={todaySrc}
            work={workSource}
            sched={schedSource}
            isAdmin={isAdmin}
            staff={staff}
            readOnly={me.demo}
            onOpenCase={(id) => (location.hash = `#cases:${id}`)}
            onSchedule={(id) => (location.hash = `#schedule:${id}`)}
            onFlows={() => (location.hash = "#flows")}
          />
        </main>,
      )}
      {pane("cases", <CasesPage key={caseFor("cases") ?? 0} me={me} getToken={auth.getToken} openId={caseFor("cases")} />)}
      {pane("flows", <FlowsPage source={workSource} isAdmin={isAdmin} staff={staff} presetCase={caseFor("flows")} call={apiCall} readOnly={me.demo} />)}
      {pane("plans", <PlansPage getToken={auth.getToken} demo={me.demo} filterCase={caseFor("plans")} />)}
      {isAdmin && pane("dashboard", <DashboardPage getToken={auth.getToken} onOpenCase={(id) => (location.hash = `#cases:${id}`)} />)}
      {pane(
        "schedule",
        <SchedulePage
          source={schedSource}
          caseOnly={caseFor("schedule")}
          openNew={newKindOf(hashes.schedule ?? "")}
          onClearCase={() => (location.hash = "#schedule")}
          readOnly={me.demo}
        />,
      )}
      {pane("law", <LawPage me={me} getToken={auth.getToken} />)}
      {pane("memos", <MemosPage key={String(memoOpen)} getToken={auth.getToken} demo={me.demo} openId={memoOpen} />)}
      {pane("calc", <CalcPage embedded />)}
      {pane("contacts", <ContactsPage getToken={auth.getToken} isAdmin={isAdmin} />)}
      {pane("deleg", <DelegPage me={me} getToken={auth.getToken} staff={staff} onChanged={() => void fetchMe()} />)}
      {isAdmin && pane("admin", <AdminPage getToken={auth.getToken} onStaffChanged={loadStaff} />)}
    </FeedbackProvider>
  );
}

/** 頂端導覽（docs/ui-ux 方案A，2026-11-28）：每天用的 5 頁直接顯示；其他收進「工具」「管理」下拉；代理在右上個人選單。網址（hash）不變。 */
type NavItem = { tab: Tab; label: string; desc?: string };
const DAILY: NavItem[] = [
  { tab: "today", label: "📋 今日待辦" },
  { tab: "cases", label: "💬 個案" },
  { tab: "plans", label: "📝 個案計畫" },
  { tab: "schedule", label: "📅 行事曆" },
  { tab: "flows", label: "⏱ 流程" },
];
const TOOLS: NavItem[] = [
  { tab: "calc", label: "🧮 費用試算", desc: "改計畫前先試算額度與自付額" },
  { tab: "law", label: "⚖️ 法規查詢", desc: "用口語問法規，答案附出處" },
  { tab: "contacts", label: "📇 通訊錄", desc: "依單位篩選，可以直接撥號" },
  { tab: "memos", label: "🗒️ 備忘錄", desc: "個人備忘，可以連結個案" },
];
const ADMIN: NavItem[] = [
  { tab: "dashboard", label: "📊 儀表板", desc: "各個管師進度、紅色預警、逾期匯出" },
  { tab: "admin", label: "⚙️ 系統管理", desc: "人員、標籤、假日、期限參數等設定" },
];
/** 返回鍵上的頁名 */
const ALL_NAV: NavItem[] = [...DAILY, ...TOOLS, ...ADMIN, { tab: "deleg", label: "👥 代理設定" }];

function TabLink({ t, cur }: { t: NavItem; cur: Tab }) {
  const on = t.tab === cur;
  return (
    <a className={`tab ${on ? "on" : ""}`} href={`#${t.tab}`} aria-current={on ? "page" : undefined}>
      {t.label}
    </a>
  );
}

/** 點外面、按 Esc、換頁時關閉的下拉選單。 */
function useMenu() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const click = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const hash = () => setOpen(false);
    document.addEventListener("mousedown", click);
    document.addEventListener("keydown", key);
    window.addEventListener("hashchange", hash);
    return () => {
      document.removeEventListener("mousedown", click);
      document.removeEventListener("keydown", key);
      window.removeEventListener("hashchange", hash);
    };
  }, [open]);
  return { open, setOpen, ref };
}

function NavMenu({ label, items, cur }: { label: string; items: NavItem[]; cur: Tab }) {
  const { open, setOpen, ref } = useMenu();
  const here = items.find((x) => x.tab === cur);
  return (
    <div className="nav-menu" ref={ref}>
      <button type="button" className={`tab ${here ? "on" : ""}`} aria-haspopup="true" aria-expanded={open} onClick={() => setOpen(!open)}>
        {label}
        {here && <span className="nav-here">・{here.label.replace(/^\S+\s/, "")}</span>} ▾
      </button>
      {open && (
        <div className="nav-pop">
          {items.map((t) => (
            <a key={t.tab} href={`#${t.tab}`} className={t.tab === cur ? "on" : ""} aria-current={t.tab === cur ? "page" : undefined} onClick={() => setOpen(false)}>
              <b>{t.label}</b>
              {t.desc && <small>{t.desc}</small>}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

/** 右上個人選單：代理設定、改密碼、登出。今天有代理對象時顯示提示。 */
function UserMenu({ label, delegating, cur, extra, logout }: { label: string; delegating: number; cur: Tab; extra: ReactNode; logout: () => void }) {
  const { open, setOpen, ref } = useMenu();
  return (
    <div className="who nav-menu" ref={ref}>
      {delegating > 0 && <span className="nav-badge">今天代理 {delegating} 位</span>}
      <button type="button" className={`who-btn ${cur === "deleg" ? "on" : ""}`} aria-haspopup="true" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="who-name">{label}</span>
        <span className="who-short">我的</span> ▾
      </button>
      {open && (
        <div className="nav-pop right">
          <a href="#deleg" className={cur === "deleg" ? "on" : ""} aria-current={cur === "deleg" ? "page" : undefined} onClick={() => setOpen(false)}>
            <b>👥 代理設定</b>
            <small>請假時指定代理人</small>
          </a>
          {extra}
          <button type="button" className="nav-logout" onClick={logout}>
            登出
          </button>
        </div>
      )}
    </div>
  );
}

/** Email 密碼登入的人改密碼：寄重設密碼信給自己（Firebase），照信中連結設定新密碼。 */
function ChangePassword({ email, send }: { email: string; send: (email: string) => Promise<void> }) {
  const fb = useFeedback();
  return (
    <button
      type="button"
      className="link"
      onClick={async () => {
        if (!(await fb.confirm(`寄一封「重設密碼」信到 ${email}？依信中連結設定新密碼後，下次登入改用新密碼。`, "寄信"))) return;
        try {
          await send(email);
          fb.toast("已寄出，請到信箱收信");
        } catch {
          fb.toast("寄信失敗，請稍後再試");
        }
      }}
    >
      改密碼
    </button>
  );
}
