# 長照大管家 UI/UX 交接（給 Claude Code）

更新日期：2026-11-28（第 2 版，取代同名的第 1 版；同日由 Claude Code 補上上線後的狀態：第 0 節、1.10～1.14、第 4 節第 1 題）
整理者：Claude（claude.ai 專案「長照大管家」）　要求者：專案負責人
放置位置：`docs/ui-ux/給ClaudeCode的實作交接.md`

這份文件說明 UI/UX 改版**目前做到哪裡**，以及之後改畫面時要遵守的**設計原則**。第 1 節的項目已經做完，不要重做；第 2 節是還沒做的；第 3 節是每次改畫面都要照著做的規則；第 4 節是還沒決定、不要自己猜著做的事。

> 第 1 版（專案根目錄的 `給ClaudeCode的實作交接.md`）已經過時，裡面列為「待做」的流程、通訊錄、儀表板、網站圖示都已完成。請以本文件為準，根目錄那份可以刪掉。

---

## 0. 開工前

1. 先讀根目錄 `CLAUDE.md`（繁體中文、不碰舊專案、秘密不進程式、常用指令）。
2. ~~目前所有 UI 改動都還沒 commit~~ → 2026-11-28 已 commit（`8b25260`）並部署到正式網站，使用者在手機與電腦實測過。
3. 本機檢查：`npm run local:web`（要登入才能看各頁；本機 gateway、core 的啟動設定在 `.claude/launch.json`）。
4. `apps/web/src` 底下的 `.tsx` 多數是 **CRLF 換行**，改檔時要保留，不要整檔轉成 LF。
5. 每次改完跑 `npm run check`（eslint＋型別檢查＋TS 測試）；純函式要補 vitest 測試。不要部署、不要 push，除非使用者明確要求。

---

## 1. 已完成，不要重做

全部是 2026-11-28 改的，都在 `apps/web`，都已在雲端跑過 eslint、型別檢查、測試（最後一次 46 項全過）與 `vite build`。

### 1.1 頂端導覽（方案 A）

- 檔案：`src/App.tsx`、`src/styles.css`（`.tabs`、`.tab.on`、`.nav-menu`、`.nav-pop`、`.who-btn`）。
- 頂端固定 5 頁：今日待辦、個案、個案計畫、行事曆、流程。
- 「工具」下拉：費用試算、法規查詢、通訊錄、備忘錄。「管理」下拉（只有管理員、非展示帳號）：儀表板、系統管理。
- 右上個人選單：代理設定、改密碼、登出；今天有代理時顯示「今天代理 N 位」。
- hash 網址全部不變，新增 `#calc`。左側欄**不採用**。
- 選取中的分頁用底線表示（日系樣式）。

### 1.2 費用試算放進電腦版

- `src/liff/CalcPage.tsx` 有 `embedded` 參數：放在後台時不初始化 LIFF、不顯示「傳到聊天室」。
- `src/plans/PlansPage.tsx`：計畫標題下一列（`.pl-calc`）有「CMS 等級：尚未填」「福利身分：尚未填」兩個預留欄位，和「🧮 試算額度」按鈕（新分頁開 `#calc`）。系統目前**沒有**這兩個個案欄位，只預留、不自動帶入。

### 1.3 權限（程式本來就是這樣，不要改）

- 只有管理員能看全部個案，也能選看哪一位個管師或全部；個管師只看自己負責＋今天代理中的個案。
- 後端：`apps/gateway/src/routes/cases.ts` 的 `visibleOwnerIds`。前端：今日待辦／時間軸／週行事曆的 `OwnerPick`、個案頁「全部個管師」選單、流程頁「全部個管師」下拉，都限 `isAdmin`。
- 個管師的範圍按鈕已從「全部可見」改名「我的＋代理」（`src/cases/logic.ts`）。

### 1.4 流程、通訊錄、儀表板精簡

- **流程**（`src/work/FlowsPage.tsx`、`src/work/components.tsx`）：打開時全部收起，每個流程一行（種類、姓名、剩幾天、負責人）；點一下展開，一次只開一筆。出院準備的「記錄電話通知、實際出院日」收在「更多操作」。新增流程表單平常收起，從個案頁帶個案過來時自動打開。`FlowCard` 多了 `expanded`、`onToggle`；**不給這兩個參數時照舊全展開**，所以個案側欄（`CaseSide.tsx`）和手機「本月工作」（`MobileWork.tsx`）不受影響。
- **通訊錄**（`src/contacts/ContactsPage.tsx`、`src/admin/logic.ts` 的 `ctMatch`、`ctWords`、`ctMarks`）：一個框同時搜姓名、職稱、備註（負責業務）、單位；空格分開的關鍵字全部都要符合；另有「單位」「職稱」下拉；用到的條件顯示成可取消的小標籤；符合的字標底色。LINE 手機版通訊錄共用同一個元件。
- **儀表板**（`src/work/DashboardPage.tsx`）：四個頁籤（工作進度、紅色預警、逾期紀錄、每日推播），期間與重新整理放最上面共用；工作進度上方四個總數；記住上次頁籤（localStorage）。頁籤和總數方塊的「紅色預警」都用 `d.alerts.length`，兩邊一致。表格裡每人的「紅色預警」欄維持後端算法（不含已逾期），所以加總可能比總數少，這是刻意的。

### 1.5 今日待辦時間軸（A 方案）

- `src/today/PlannerPage.tsx`：圖例旁「隱藏例行工作」開關（localStorage `tl-hide-routine`），打開時只畫快到期與逾期的色塊，沒事的個案整列不顯示。
- `src/styles.css`：還沒到預警的色塊（`.tl-b.future`）改成白底、彩色虛框、灰字；延後中維持灰底。

### 1.6 週行事曆撞名修正

已修好，不要重做。（這份交接文件沒有記到改了哪個檔；如果要動週行事曆，先用 `git log -p -- apps/web/src/today apps/web/src/schedule` 查一下。）

### 1.7 個案頁三欄可拖拉寬度

- `src/cases/panes.ts`（寬度限制與存取，localStorage `cs-pane-widths`，有測試 `panes.test.ts`）、`src/cases/PaneGrips.tsx`（拖曳把手）、`src/cases/CasesPage.tsx`、`styles.css` 的 `.cs`、`.cs-grip`、`.cs-grip-reset`。
- 每欄至少 220px，對話欄至少 360px；預設左 330px、右 300px。連點兩下或按 ↺ 恢復預設；鍵盤左右鍵每次 16px、Home 恢復。
- 視窗 1200px 以下右欄移到下方；800px 以下（手機）不顯示把手。

### 1.8 網站圖示

- `public/favicon.svg`、`public/apple-touch-icon.png`：B 方案「守護之心」（愛心＋十字），底色已改成藍染 `#24566e`。
- `index.html`：已加 icon、apple-touch-icon，`theme-color` 是 `#24566e`。

### 1.9 藍染日系風格、思源宋體、字放大一號、細框標籤

- 色彩、圓角、線條、字體全部在 `src/styles.css` 開頭的變數，詳見第 3 節。
- 思源宋體：`public/fonts/noto-serif-tc/`（Noto Serif TC 700，來源 `@fontsource/noto-serif-tc` 5.3.1，切成 108 塊 woff2，授權 SIL OFL，`OFL.txt` 在同資料夾）。`src/fonts.css` 用 `unicode-range` 只下載畫面上用到的字，`local()` 優先用本機已安裝的；`src/main.tsx` 匯入 `./fonts.css`。載入前或失敗時退回 `--f-head` 後面的系統明朝體（`font-display: swap`）。
- 不能改用 Google Fonts：Firebase 的 CSP 只允許 `font-src`／`style-src` 為 self。
- 字級：內文從 15px 改 16px，其他固定字級都 +1px。
- 狀態標籤改細框字（`styles.css` 約第 949 行的「日系狀態標籤」區塊）。
- 個案標籤新增時的預設色改成 `#24566E`（`src/admin/cards/Tags.tsx`、`src/cases/CaseSide.tsx`、`src/cases/logic.ts` 的 `tagColor` 與測試）。已存在的標籤顏色是使用者資料，沒有改。
- 深色模式危險按鈕的對比問題已修（改用 `--danger-ink`）；時間軸 4 色已改成 `--cat-*` 變數並配字色；輸入框、下拉改用 `--line-strong`。

### 1.10 手機版頂端導覽（2026-11-28）

- `src/styles.css` 的 `@media (max-width: 700px)`：第一列站名＋「我的」，第二列分頁（可換行、靠左），不固定在頂端（捲動時讓出畫面）。375px 寬度下導覽列約 143px、沒有左右超出。

### 1.11 跨頁連結的「← 返回」（2026-11-28）

- `src/App.tsx`、`src/backNav.ts`（判斷規則，有測試）、`styles.css` 的 `.tab-pane`、`.back-bar`、`.back-btn`。
- 從頁面內容裡的連結跳到別的分頁時，目標頁上方出現「← 返回「原頁名」」；原本那頁藏起來不卸掉（`.tab-pane[hidden]`，平常 `display: contents` 不影響版面），按返回就回到原狀態。點頂端導覽列、網址列輸入、瀏覽器上一頁／下一頁都不出現；只記一層。
- 新增分頁時：在 `App.tsx` 用 `pane("分頁", <元件/>)` 包起來，頁面自己的參數用 `caseFor("分頁")` 取（每一頁記自己的網址）。

### 1.12 個案結案、重新開案、長者本人（2026-11-28）

- `src/cases/CaseClosure.tsx`：右側欄最上面的「已結案」提示＋重新開案；「負責人員」下面的長者姓名＋出生日期、可能是同一位長者（併入舊個案）、開結案歷程、「結案…」表單。
- 個案列表：狀態篩選加「已結案」，列表標籤 `.cs-st.closed`。結案個案不顯示本月工作。

### 1.13 問題詢問附加照片或 PDF（2026-11-28）

- `src/liff/AskPage.tsx`、`src/liff/askFiles.ts`（規則，有測試）、`styles.css` 的 `.ask-files`、`.ask-attach`、`.ask-file-list`。最多 3 個、每個 10 MB，JPG、PNG、HEIC、PDF。

### 1.14 LINE 圖文選單與字卡（2026-11-28）

- 個管師版圖文選單 6 格（今日待辦｜**管理平台**｜行事曆／費用試算｜法規查詢｜通訊錄），規格與重建方式見 `docs/ui-ux/圖文選單/`。
- LINE 字卡（core `linebot/flex.py`）的綠色系改成藍染色票（新舊比對用 `LEGACY_COLORS` 換回舊色再比）。

### 1.15 照管名冊、未加 LINE 的個案（2026-11-29）

- 管理頁 `src/admin/cards/Roster.tsx`（規則在 `src/admin/roster.ts`，有測試）：上傳 → 比對（分頁：有不同／平台沒有／無法判斷／資料有問題／相同／平台有、名冊沒有）→ 勾選 → 匯入；另有下載比對結果、匯出開案中／全部。樣式 `styles.css` 的 `.rs-*`。
- 未加 LINE：`.cs-st.noline` 標籤（個案列表、個案頁標題）；對話頁的回覆框換成說明；行程編輯不能勾 LINE 通知、不設提醒；長者本人區塊顯示身分證遮蔽字與「照管名冊確認」日期。

### 1.16 法規查詢：答案分兩段、追問時的捲動（2026-11-29）

- `src/law/LawPage.tsx`（後台與 LINE 共用）、`src/law/logic.ts` 的 `splitBasis`（有測試）、`styles.css` 的 `.basis`、`.basis-h`。
- 答案依「【法規依據】」分成白話說明與法規依據兩塊；法規依據字小一號（15px）、左側 2px `--line-strong` 細線、標題 14px `--muted`。
- 追問送出後捲到這串最下面的「查詢中」（`.turn.waiting`），答案回來後捲到新答案開頭（`.turn[data-qid]`）。
  捲動用 `scrollReq` 狀態，畫面更新完找到那一格才捲（不要改回 `setTimeout` 找，LINE 裡會找不到而跳回第一句）。
- 出處改成可點開的「參考資料（N）」（`<details className="src">`，預設收起）。

### 1.17 表單元件同高（2026-11-29）

- 使用者回報系統管理頁同一列的下拉、時間框、核取框、按鈕「線框大小不一」。原因：各頁各自寫輸入框的框線與內距（`.adm-form`、`.mm-form`、`.ct-bar` 用淺的 `--line`、其他用 `--line-strong`），沒寫到的 `date`／`time`／文字框直接是瀏覽器預設（2px 凹框），下拉、時間框、按鈕的內距與行高也都不同。
- 只改 `src/styles.css`：
  - `:root` 新增 `--ctl-h`（40px）與 `--ctl-h-sm`（32px）；手機（≤ 700px）兩個都是 44px。
  - 「表單」區塊用 `:where(...)` 寫一組權重 0 的共用規則：所有輸入框（核取框、單選、檔案除外）與下拉高 `--ctl-h`、1px `--line-strong` 框、`--radius-sm`、`--card` 底；多行文字框同框線，高度不固定。各頁原本重複寫的框線、內距、底色都刪掉，只留寬度、字級。
  - `button` 行高 1.5、`min-height: var(--ctl-h)`，預設按鈕剛好和輸入框同高。`button.small`、篩選小標籤（`.ct-chip`、`.wb-chip`、`.td-chip`、`.rs-tab`）用 `--ctl-h-sm`；但同一列（直接子層）有輸入框或下拉時（`:has()`），小按鈕也用 `--ctl-h`。文字連結、列表列、時間軸色塊、月曆事件、分頁等不是表單按鈕的 `button` 在排除清單裡（`button:where(.link, .tab, …)`），新增這類按鈕時記得加進去。
  - 外框群組（`.td-scope`、`.pl-views`、`.pl-zoom`）裡的按鈕高度扣掉群組外框 2px；個案計畫工具列、「本月工作」列用小一號。
  - 管理頁「上班日」改成和旁邊欄位一樣標題在上、核取框那列和輸入框同高。
  - 手機：檔尾補一段把各頁調小字級的輸入框蓋回 17px（修正前手機有 26 種輸入框小於 16px，iPhone 會自動放大畫面）。
  - 名冊頁籤選取中的字色改用 `--primary-ink`（原本寫死 `#fff`，深色模式對比不足）。
- 之後新寫表單：輸入框、下拉、按鈕**不要再寫高度、框線、內距**，只寫寬度；需要矮一號的工具列用 `--ctl-h-sm`。
- 驗證：做了只在本機用的預覽頁（各頁表單列的同款 class，改前／改後 CSS 切換），電腦 1280px／手機 375px、淺色／深色都看過，用程式量過每一列的控制項高度一致；預覽頁驗證完已刪除。各頁本身要登入，沒有逐頁在真實畫面上看。

### 1.18 管理頁：系統服務狀態、稽核紀錄收起（2026-11-29）

- 「重啟服務」改成「系統服務狀態」（`src/admin/cards/SystemStatus.tsx`，只檢查不重啟），放在稽核紀錄上面。狀態標籤用 `.wk ok／bad／gray`；
  摘要 `.msg-inline`、清單 `.svc-list`（`styles.css`）。
- 稽核紀錄（`Audit.tsx`）平常收起，按「顯示稽核紀錄」才展開。
- `.adm-inline` 加 `white-space: nowrap`：「人員」等標籤原本會被旁邊的下拉擠成一字一行。

### 1.19 登入頁：密碼可以顯示（2026-11-29）

- 密碼欄右側「顯示／隱藏」文字按鈕（`LoginPage.tsx`、`.pw-field`、`.pw-toggle`），`aria-pressed` 表示目前狀態。

### 1.20 管理頁：卡片收合、刪除人員（2026-11-29）

- 管理頁卡片標題列整列可點（`button.fold-h`，`aria-expanded`），收起時只剩標題列；`summary` 放收起時也要看到的狀態（系統服務狀態）。
  樣式 `.card.fold`、`.fold-*`（`styles.css`）。上方「全部展開／全部收起」。
- 人員清單：顯示名稱旁「修改」；已停用的人員多一個紅色「刪除」（確認框說明保留紀錄、無法復原）。

### 1.21 新版提示（2026-11-29）

- `src/update.tsx` 的 `UpdateNotice` 掛在 `main.tsx` 最外層（後台、LINE 手機頁共用）；樣式 `.update-notice`，固定在畫面下方、toast 上面。

### 1.22 時間軸：色塊顯示內容、週｜日切換（2026-11-29）

- `PlannerPage.tsx` 的 `TimelineView`：`.tl-txt`（`tl-long`／`tl-mid`／`tl-short`）依色塊寬度切換；「週｜日」用 `.cs-seg`。
  日檢視 `.tl-scroll`＋`.tl-grid.day`（`--day-w`、`--days`、`--off` 週一位移），名字欄 sticky left、日期列（電腦）sticky top。

### 1.23 儀表板：流程進行中欄對齊（2026-11-29）

- `DashboardPage.tsx`：「流程進行中」的數字與「N 紅」標籤包在 `.db-flow`（inline-flex、置中、標籤不帶外距）；
  `.db-page table.db td` 改垂直置中（只影響儀表板，其他頁的表格照舊靠上）。

### 1.24 流程進度圖（2026-12-02）

- 規劃與規則見 [docs/18](../18_流程進度圖規劃.md)。資料：`GET /api/cases/:id/progress`（`apps/gateway/src/work/progress.ts`），
  今日待辦的摘要 `GET /api/today/progress?cases=…`（手機 `/api/liff/schedule/staff/today/progress`）。
- 元件 `src/work/ProgressGraph.tsx`、純函式 `src/work/progress.ts`（`stepLine`、`stepActions`、`editRequest`、`briefText`）。
  放在 `cases/CaseSide.tsx`（側欄最上方，直向、一格一行日期靠右）、`work/FlowsPage.tsx`（展開時，橫向）、`today/TodayPage.tsx`（`.td-pg` 標示）。
- 樣式 `.pg-*`：完成 `--success`、進行中 `--primary`（注意 `--warn`、緊急／逾期 `--danger`）、等待虛線 `--line-strong`、未填日期 `--warn`；
  手機（700px 以下）與 `.cs-side` 一律直向。日期輸入只能從月曆選（`DatePick`：點了開 `showPicker`、擋鍵盤輸入）。
- 「排家訪」用網址 `#schedule:<個案>:new-home` 打開行事曆的新增表單（`SchedulePage` 的 `openNew`，開完用 `location.replace` 改回）。
- 展示帳號不顯示任何操作；手機版的今日待辦標示只顯示、不能點（手機沒有個案頁）。

---

## 2. 還沒做

### 2.1 需要後端：先寫計畫給使用者看，確認後才動工

使用者已經同意方向，但要新做 API、重構 LINE 手機版。請先提出計畫（要改哪些檔、新 API 的路徑、權限檢查、測試方式）。

| 已決定 | 現況 | 要做的事 |
|---|---|---|
| 手機版（LINE LIFF）要能**回覆個案對話**。大部分在電腦回，需要時手機也要能回。 | LIFF 沒有個案對話 API。`apps/gateway/src/routes/liff.ts` 只有 me、ask、schedule、law、calc_share。 | 新做 LIFF 用的個案列表／對話／回覆 API，權限和後台一樣（`visibleOwnerIds`）。手機畫面：列表（未讀優先）→ 對話＋回覆框＋免費回覆倒數；右側資料欄收成「個案資料」按鈕。 |
| **管理員在手機上也能選看哪位個管師或全機構**；個管師不顯示這個選單。 | 電腦已經可以；LIFF API 目前只回自己的資料（例如 `routes/work.ts` 的 `/api/liff/schedule/staff/*`）。 | 手機的今日待辦、個案對話、流程、行事曆上方放同一個「看誰：我／某位個管師／全機構」選單，只有管理員顯示；後端 LIFF API 要接受並檢查這個參數。 |
| 手機上的**個案計畫只能看、不能寫**。 | 手機沒有計畫頁。 | 唯讀檢視，放在手機的「更多」。 |
| 手機和電腦用**同一份功能清單**：同名、同圖示、同分組。家屬版不變（費用試算｜問題詢問｜家訪紀錄）。 | 手機是幾個獨立網址（`/liff`、`/liff/ask`、`/liff/law`、`/liff/schedule`、`/liff/contacts`），彼此沒有導覽。 | 初稿建議個管師手機版做成一個 App＋底部分頁列（今日｜個案｜行程｜查詢｜更多），牽涉 `src/liff/LiffApp.tsx`、`LiffSchedule.tsx`、`src/work/MobileWork.tsx`、`tools/setup_richmenu.py`、`services/core` 的 `menu_quick`。**底部格數與圖文選單格數還沒定案，見第 4 節。** |

建議和 `docs/15_架構檢視與整理計畫.md` 的「後台／手機重複程式整理」一起規劃。

### 2.2 前端，不需要後端

| 項目 | 說明 |
|---|---|
| 圖示換成 Lucide | 已決定用 Lucide（`lucide-react`），但**還沒安裝**，畫面上仍是 emoji。先換導覽與下拉選單，其他頁面逐頁換。對照表見第 3.5 節。 |
| 共用元件 | 規範建議把 Button、Badge、Field、Dialog 等抽成 React 元件放 `src/ui/`。還沒做，做的時候從今日待辦開始。 |
| 字級、間距收斂 | 現在 `styles.css` 裡仍有 12～25px 之間十幾種字級、多種間距，還沒收斂成第 3.2 節的級距。屬於整理，不急，要做時逐頁截圖比對。 |
| 通訊錄手機卡片的分隔線 | 手機寬度時每個欄位間有分隔線，因為 `table.db td` 的框線蓋過 `.ct-table td { border: 0 }`。原本就有，要修可以把手機那段改成 `.ct-table.db td`。 |

---

## 3. 設計原則（之後改任何畫面都要遵守）

**以程式為準**：`apps/web/src/styles.css` 開頭的 `:root` 變數是唯一的色值來源。claude.ai 上的設計規範文件第 1、2 節（字級表、圓角）還是改版前的初稿數字，和現在的程式不一致；遇到衝突時照本節和 `styles.css`。

### 3.1 色彩：藍染日系

只用變數，**不要寫死顏色**。淺色、深色模式都要看過（深色由 `prefers-color-scheme: dark` 切換）。每一組都檢查過 WCAG AA（文字 4.5:1、輸入框邊框 3:1）。

| 變數 | 用途 | 淺色 | 深色 |
|---|---|---|---|
| `--bg` | 頁面背景（生成り米白） | `#f6f3ec` | `#141617` |
| `--card` | 卡片 | `#fdfcf8` | `#1c1f20` |
| `--text` | 內文（墨） | `#24282b` | `#e8e4da` |
| `--muted` | 次要文字 | `#5e6266` | `#a9a59b` |
| `--line` | 分隔線、卡片框 | `#e3ded3` | `#33363a` |
| `--line-strong` | 輸入框、下拉、核取框邊框 | `#8d8a82` | `#6b6e70` |
| `--primary` | 主色（藍染） | `#24566e` | `#8fbccf` |
| `--primary-ink` | 主色上的字 | `#fdfcf8` | `#0f2129` |
| `--primary-soft` | 主色淡底 | `#e4ecef` | `#1e3038` |
| `--accent` | 資訊、連結（桔梗紫） | `#5a4f8a` | `#b3a9dc` |
| `--accent-soft` | 資訊淡底 | `#ecebf3` | `#26233a` |
| `--warn` | 警告、快到期（黃土） | `#8a5a14` | `#e3bf73` |
| `--warn-soft` | 警告淡底 | `#f6eedb` | `#302712` |
| `--danger` | 危險、逾期、紅色預警（朱） | `#a8342a` | `#eba08f` |
| `--danger-ink` | 危險底上的字 | `#ffffff` | `#2a0d08` |
| `--danger-soft` | 危險淡底 | `#f7e6e1` | `#3a201b` |
| `--success` | 成功、完成（苔）；**和主色分開** | `#4c6b3a` | `#a9c98f` |
| `--success-soft` | 成功淡底 | `#e9efe1` | `#222c1b` |
| `--cat-phone` ／ `-ink` | 時間軸：電訪 | `#3d6a99` ／ `#fff` | `#86a9d4` ／ `#0d1a2b` |
| `--cat-home` ／ `-ink` | 時間軸：家訪 | `#d9a441` ／ `#2b1d00` | `#dcb05a` ／ `#241800` |
| `--cat-review` ／ `-ink` | 時間軸：複評 | `#4f7a52` ／ `#fff` | `#93bf92` ／ `#102212` |
| `--cat-plan` ／ `-ink` | 時間軸：送計畫／AA02／流程 | `#77629a` ／ `#fff` | `#b8a6dc` ／ `#1f1533` |
| `--overlay` | 對話框遮罩 | `rgb(20 22 23 / 45%)` | `rgb(0 0 0 / 55%)` |

狀態的語意固定，所有標籤、訊息、預警共用：

| 語意 | 色組 | 用在 |
|---|---|---|
| neutral | `--muted`（底 `--bg`） | 已完成、已延後、一般資訊 |
| primary | `--primary` ／ `--primary-soft` | 進行中、今日、選取中 |
| success | `--success` ／ `--success-soft` | 完成、成功訊息 |
| info | `--accent` ／ `--accent-soft` | 下一步、提示、連結 |
| warn | `--warn` ／ `--warn-soft` | 快到期、待處理 |
| danger | `--danger` ／ `--danger-soft` | 逾期、錯誤、紅色預警 |

實心底色上的字一律用對應的 `-ink`（例如危險按鈕用 `--danger-ink`），不要寫 `#fff`。

### 3.2 字體與字級

- 內文：黑體系統字（`system-ui, -apple-system, "Segoe UI", "Microsoft JhengHei", "PingFang TC", "Noto Sans TC", sans-serif`），**16px**、行高 1.75、字距 0.03em。
- 品牌與標題（h1、h2、`.brand`）：`font-family: var(--f-head)`（思源宋體 700，退回系統明朝體），字距 0.08em（品牌 0.12em）。**只有標題用明朝體，內文、按鈕、表格不要用。**
- 思源宋體只放了 700 一種粗細；標題請用 700，不要用其他字重，否則瀏覽器會用假粗體或退回系統字。
- 新加的文字請用現有的級距，不要再發明新數字：說明小字 14px、一般內文與按鈕 15～16px、卡片標題 h2 17px、頁面或大數字 20px 以上。最小 12px，而且只用在標籤這類很短的字。
- 數字欄位（倒數天數、金額、時間）加 `font-variant-numeric: tabular-nums`。
- 手機（≤ 700px）的輸入框至少 16px，避免 iPhone 自動放大畫面。
- 字重只用 400、500、600、700。

### 3.3 圓角、線條、留白

- 圓角：卡片與對話框 `--radius`（4px）；按鈕、輸入框、提示框 `--radius-sm`（3px）；標籤、膠囊、數字點 `--radius-xs`（2px）。**不再用全圓膠囊（999px）**，只有頭像和圓點例外。
- 線條：**不用陰影分層**，卡片用 1px `--line` 細框（`--shadow` 是透明的，只為了相容舊寫法）。只有浮出層（下拉選單、toast）用 `--shadow-pop`。
- 分頁、頁籤的選取中用**底線**（`box-shadow: inset 0 -2px 0 var(--primary)`），不用底色塊。
- 留白要給足；資訊太多時用「收起、點開才看」，不要把所有欄位攤開（使用者明確反映過「塞太多、眼花」，這是流程、通訊錄、儀表板改版的原因）。
- 斷點沿用現有的 700（手機）、1000、1200（三欄）；新寫的 `@media` 請用這三個，不要再加新寬度。

### 3.4 元件規則

- **狀態標籤**（`.wk`、`.badge`、`.cs-st`、`.sc-st`、`.tag` 等）：細框加字，透明底、`border: 1px solid currentColor`、`--radius-xs`。**只有紅色預警（`.wk.bad`）保留淡紅底**，讓它在一排細框裡最先被看到。新的狀態標籤請沿用這個區塊（`styles.css`「日系狀態標籤」），不要另做色塊。
- **按鈕**：主要動作 `button.primary`（每區最多一個）；危險 `button.danger`（實心、`--danger-ink` 字）或 `button.danger-text`（文字）；次要用預設樣式；`button.link` 是文字連結。按鈕文字用動詞開頭的短句（「記錄電訪」，不要「點此進行電訪紀錄」）。
- **危險動作**（刪除等）一律走確認框（`src/ui/feedback.tsx` 的 `confirm`），寫出後果。
- **輸入框、下拉**：邊框 `--line-strong`、圓角 `--radius-sm`；高度一律 `--ctl-h`（和預設按鈕同高），由 `styles.css`「表單」區塊的共用規則處理，各頁只寫寬度（見 1.17）。
- **狀態不能只靠顏色**：一定要有文字（例如「逾期 3 天」，不是只有紅點）。
- **焦點框**：每個可點的東西都要有看得見的 `:focus-visible`（2px，偏移 2px）。可展開的列用 `<button aria-expanded>`；頁籤用 `role="tablist"`／`tab`／`tabpanel` 並支援方向鍵。
- **手機**：可點的東西至少 44×44px；不能出現整頁橫向捲軸（表格可以在自己的容器裡橫向捲）。
- **記住使用者的檢視設定**用 localStorage，讀寫都要包 try/catch（無痕模式會失敗），失敗就用預設值。現有 key：`today_view`、`sched_mode`、`tl-hide-routine`、`cs-pane-widths`、儀表板頁籤。
- **權限**：沒權限的入口直接不顯示；管理員多出來的按鈕放在同一頁，不另開頁面。展示帳號唯讀。
- 不引入整套 UI 元件庫（MUI、Ant 等）；打包已經很大。

### 3.5 圖示

- 圖示庫：**Lucide**（`lucide-react`，安裝時寫死版本號）。尺寸 16px（配文字）、20px（導覽、按鈕）、24px（空狀態）；顏色一律 `currentColor`；線條 1.75（假設，可調）；有文字時圖示加 `aria-hidden`，只有圖示的按鈕要有 `aria-label`。
- **LINE 訊息內容、機器人字卡、聊天預覽裡的 emoji 保留**（LINE 只能顯示文字）。
- 對照：今日待辦 `ClipboardList`、個案 `MessagesSquare`、個案計畫 `FileText`、行事曆 `CalendarDays`、流程 `Workflow`、費用試算 `Calculator`、法規查詢 `Scale`、通訊錄 `BookUser`、備忘錄 `StickyNote`、代理 `Users`、儀表板 `ChartColumn`、系統管理 `Settings`、警告 `TriangleAlert`、完成 `Check`、關閉 `X`、電訪 `Phone`、家訪 `House`、複評 `Stethoscope`、期限 `AlarmClock`、刪除 `Trash2`、編輯 `Pencil`、匯出 `FileDown`、重新整理 `RefreshCw`、版本紀錄 `History`、列印 `Printer`。
- 急迫度不用 🔴🟠🟡，改用狀態標籤加文字。
- 網站圖示是愛心＋十字、藍染底，不要改。

---

## 4. 還沒決定的事（不要自己猜著做）

遇到時保留現狀，在回報裡提出來。

1. ~~個管師的 LINE 圖文選單要不要從 4 格改成 6 格~~ → ✔ 2026-11-28 定案並上線：6 格，第二格叫「管理平台」（用手機瀏覽器開後台個案頁，`openExternalBrowser=1`），提示字卡的快速按鈕同名同順序。
2. 「本月工作」這個名稱要不要拿掉、內容併進今日待辦。
3. LIFF 頁內的底部分頁列在 LINE 裡能不能正常使用，還沒實測（不行就退回「圖文選單直接開各頁、各頁上方加小分頁」）。
4. LINE 手機版的長輩家屬多不多。多的話內文要再放大到 17～18px、按鈕 48px。
5. 有沒有機構識別規範（標誌、指定色）要配合。
6. 要不要做元件展示頁（列出所有元件淺色／深色的樣子）。
7. 個案的 CMS 等級、福利身分要不要加進資料表，讓計畫頁和試算頁自動帶入。
8. Lucide 圖示線條粗細 1.75 是假設。

---

## 5. 回報格式

改完請用繁體中文回報：改了哪些檔案（一句話說明）、`npm run check` 結果、淺色／深色與電腦／手機截圖，以及遇到第 4 節的哪些問題。

---

## 6. 參考資料

專案內：`docs/13_今日待辦規劃.md`、`docs/14_時間軸與週容量規劃.md`、`docs/15_架構檢視與整理計畫.md`。

claude.ai 上的設計資料（要使用者登入才看得到，Claude Code 打不開；需要的內容已經抄進本文件）：

- 設計系統規範：https://claude.ai/artifact/GQPqWhAqunNZ9tWrS9VJD5 （第 3.1 節藍染色值是最新的；第 1、2 節字級與圓角是舊初稿）
- 統一電腦與 LINE 手機版導覽（初稿）：https://claude.ai/artifact/QZdUCBqWPL4Uu1r1QTZy76
- 精簡流程、通訊錄、儀表板設計稿：https://claude.ai/artifact/EL2cCCPxYtUh3ZPVCuQ3Kf
- 時間軸 A 方案設計稿：https://claude.ai/artifact/9ko1BJK4wccW7MK28PXDui
- 日系風格提案：https://claude.ai/artifact/Lfz2N1yw6Uhd9paqtDdNJh
