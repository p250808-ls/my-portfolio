# 給 Claude Code：LINE 圖文選單改版（藍染、個管師 6 格）

2026-11-28，由雲端設計討論整理。**請先檢查、再部署**。上傳正式 LINE 之前，一定要先給使用者看產生的圖片，確認後才上傳。

同資料夾的檔案：
- `richmenu_staff_ai.png`：個管師版預覽，2500×1686
- `richmenu_family_ai.png`：民眾版預覽，2500×843
- `gen.js`：產生這兩張圖的程式（HTML＋Playwright）

---

## 0. 背景與已決定的事

- 使用者選定「藍染」日系風格。色值以 `apps/web/src/styles.css` 的 `:root` 為準，這裡用到：
  - 藍染 `#24566e`
  - 生成り底 `#f6f3ec`
  - 卡片 `#fdfcf8`
  - 墨色字 `#24282b`
  - 次要字 `#5e6266`
  - 細線 `#8d8a82`
  - 朱色印章 `#a8342a`
- 標題用思源宋體粗體（Noto Serif TC 700），圖示用 Lucide 線條。
- 使用者選了「6 格直接上」：個管師版現在就改成 6 格。其中兩格的手機頁面還沒做，先暫時連到現有頁面（見第 2 節）。
- **2026-11-28 上線後的最終版本**（下面各表已照這個改）：第二格改名「**管理平台**」（原「個案對話」），連結加 `openExternalBrowser=1`
  用手機的預設瀏覽器開後台（LINE 內建瀏覽器不能用 Google 登入）；提示字卡的快速按鈕同名同順序。圖片已換成「管理平台」版。
- 民眾版只換風格，**內容和動作都不變**。

## 1. 規格

### 個管師版（選單名稱維持 `長照小幫手個管師選單`，在 `shared/rules.json`）

- 大小：2500×1686（LINE 的 large）
- 版面：2 排 × 3 欄，每格約 833×843
- `chatBarText` 維持「個管師選單」
- 右上角朱色印章寫「個管師版」

| 位置 | 標題 | 副標 | Lucide 圖示 | 底色 |
|---|---|---|---|---|
| 上左 | 今日待辦 | 最急的事、預警 | clipboard-check | **藍染實心**（白字），表示最常用 |
| 上中 | 管理平台（原「個案對話」） | 看訊息、回覆個案 | messages-square | 卡片白 |
| 上右 | 行事曆 | 訪視與行程 | calendar-days | 生成り |
| 下左 | 費用試算 | 改計畫前算額度 | calculator | 生成り |
| 下中 | 法規查詢 | 法規、函釋、問答 | scale | 卡片白 |
| 下右 | 通訊錄 | 同仁與合作單位 | book-user | 生成り |

### 民眾版（選單名稱維持 `長照小幫手主選單`，所有好友的預設選單）

- 大小：2500×843（不變），1 排 3 格
- 右上角朱色印章寫「民眾版」
- 字比個管師版大，給長輩看

| 位置 | 標題 | 副標 | 圖示 | 動作（不變） |
|---|---|---|---|---|
| 左 | 費用試算（藍染實心） | 算算每月自付多少 | calculator | uri `https://liff.line.me/{LIFF_ID}` |
| 中 | 問題詢問 | 留言給個管師 | message-circle-question | uri `…/ask` |
| 右 | 家訪紀錄 | 看個管師來訪時間 | house | message「家訪紀錄」（`RECORD_WORD`） |

## 2. 個管師版各格的連結

| 格子 | 連結 | 說明 |
|---|---|---|
| 今日待辦 | `https://liff.line.me/{LIFF_ID}/schedule?pane=work` | **暫時的**。手機今日待辦現在在行事曆的「📋 本月工作」分頁。要讓 `LiffSchedule.tsx` 讀網址的 `?pane=work`，打開時直接切到該分頁（見第 3 節第 3 項）。之後做好 `/liff/today` 再改連結 |
| 管理平台 | `https://your-firebase-project.web.app/?openExternalBrowser=1#cases` | **暫時的**，和快速按鈕的 `cases_url` 相同。用手機的預設瀏覽器開後台個案頁（要另外登入）。之後做好手機版個案對話再改 |
| 行事曆 | `https://liff.line.me/{LIFF_ID}/schedule` | 不變 |
| 費用試算 | `https://liff.line.me/{LIFF_ID}` | 不變 |
| 法規查詢 | `https://liff.line.me/{LIFF_ID}/law` | 不變 |
| 通訊錄 | `https://liff.line.me/{LIFF_ID}/contacts` | 不變 |

**請確認一件事**：`liff.line.me/{id}/schedule?pane=work` 透過 `liff.state` 轉址後，query 是否還在。可以在 `LiffApp.tsx` 初始化完成後，看 `location.search` 有沒有 `pane=work`。如果會被吃掉，改用 `/liff/schedule/work` 這種路徑，並讓 `routeOf` 也認得它。

## 3. 要改的檔案

1. **`tools/setup_richmenu.py`**（檔案是 CRLF 換行，請保留）
   - 圖片：建議改成直接使用預先產生好的 PNG，放在 `tools/richmenu/richmenu_staff.png`、`tools/richmenu/richmenu.png`（由 `gen.js` 產生）。原因是現在用 PIL 搭配 Windows 字型畫，做不出這個版面和字體。也可以改 `draw()` 照第 1 節的規格重畫，二選一。
   - 要更新的常數：`W, H` 依版本不同、配色常數、`STAFF_PANELS`、`FAMILY_PANELS`。
   - `menu_body(staff=True)`：`size` 改成 2500×1686，`areas` 改成 2 排 3 欄（每格的 bounds 要剛好拼滿，最後一欄、最後一排吃掉除不盡的像素），actions 照第 2 節。
   - **個管師版重建（目前腳本沒有這個功能，要新增，例如 `--staff`）**：
     - core 是用「選單名稱」找個管師選單（`core/linebot/client.py` 的 `staff_menu_id()`，查 `/richmenu/list` 取第一個同名的，快取 10 分鐘）。
     - 已綁定 LINE 的個管師，是個別 link 到那個選單 id 的。
     - 正確順序：
       1. 建立新選單（同名）、上傳圖片
       2. 查出所有已綁定的個管師 LINE user id：`SELECT c.line_user_id FROM app.staff s JOIN app.cases c ON c.id = s.line_case_id WHERE s.active`
       3. 逐一 `POST /user/{uid}/richmenu/{新id}`，或用 `POST /richmenu/bulk/link`
       4. 全部成功後，才刪掉舊的同名選單
     - 資料庫平常沒有公開連線：照 `docs/07` 臨時開 `railway tcp-proxy`，用完立刻刪。
     - 也可以不連資料庫，改成腳本接受 `--users U1,U2` 由人手動提供 user id。
     - 刪除舊選單後，core 的快取最多 10 分鐘還會指著舊 id。這段時間內在後台新綁定的人會失敗，可以重啟 core，或提醒這 10 分鐘內不要綁定。
2. **`services/core/core/linebot/client.py`** 的 `menu_quick("staff")`（CRLF）：快速按鈕改成和圖文選單一樣的 6 個，順序也一樣，依序是今日待辦（schedule `?pane=work`）、管理平台（`cases_url`；原「個案對話」）、行事曆、費用試算、法規查詢、通訊錄。`LineConfig` 可加一個 `today_url` 屬性。民眾版不變。相關測試若有寫死按鈕，一併更新。
3. **`apps/web/src/liff/LiffSchedule.tsx`**：`pane` 的初始值改成讀網址，`?pane=work` 開「本月工作」、`?pane=memo` 開「備忘錄」，其他值都開行事曆。
4. **`tools/richmenu/`**（新資料夾）：放兩張 PNG 和 `gen.js`。
   - `gen.js` 要用思源宋體的 woff2：`apps/web/public/fonts/noto-serif-tc/`，和 `src/fonts.css`。
   - 執行時要把 fonts.css 裡的 `/fonts/noto-serif-tc/` 換成實際路徑。原版是複製到同資料夾的 `fonts/`。
   - 副標的無襯線字在雲端用的是文泉驛正黑。Windows 上可以改成微軟正黑體（`"Microsoft JhengHei"`）。

## 4. 步驟

1. 先 `git status`，確認工作區有哪些還沒 commit 的 UI 改動，這次的改動分開 commit。
2. 改第 3 節的檔案，跑測試：core `uv run pytest`；web `npm test`、型別檢查、lint。
3. **只產生圖片**：`cd tools && uv run python setup_richmenu.py --image-only --out <資料夾>`。給使用者看兩張圖，**確認後才繼續**。
4. 驗證格式，不建立選單：用 `POST /v2/bot/richmenu/validate` 檢查兩份 body。
5. **部署 web**，讓 `?pane=work` 生效，照 `docs/07` 的一鍵部署。**部署 core**，讓快速按鈕生效。
6. **上傳民眾版**：`railway run -e production -s core -- uv run python setup_richmenu.py --family`
7. **上傳個管師版**：照第 3 節第 1 項的順序，建立 → 重新 link 每位個管師 → 刪舊。
8. 手機實測（見下方驗收）。

萬一出問題要退回：民眾版重跑舊版腳本（git 上一版）的 `--family`；個管師版用同樣的「建立 → 重新 link → 刪除」流程換回舊圖。

## 5. 驗收清單

> **2026-11-28 上線與驗收紀錄**
> - 上線後使用者實測決定的調整：第二格先改成「送出訊息」，實測後又改回「打開後台」，
>   並改名 **「管理平台」**（圖片與快速按鈕都改）。後台用 `?openExternalBrowser=1` 改在手機的預設瀏覽器開，
>   因為 LINE 內建瀏覽器不能用 Google 登入。
> - 個管師版最後一次重建：選單 id 結尾 `…cd8458`，套用給 1 位已綁定的個管師，舊的刪掉了；
>   從 LINE 下載的圖片和 `tools/richmenu/richmenu_staff.png` 雜湊相同。民眾版沒有重建（id 結尾 `…5d531b`，仍是預設選單）。
> - 還沒測的三項（使用者暫時沒辦法測）：民眾帳號看三格、解除綁定再綁定，以及「問題詢問」附件（見 docs/06）。

- [x] 兩張圖都是 PNG、≤1MB；個管師版 2500×1686（185 KB）、民眾版 2500×843（126 KB）；字沒有被切到、印章沒有壓到圖示（Claude 從 LINE 下載正式選單的圖片檢查）
- [x] `richmenu/validate` 兩份都通過
- [ ] 民眾帳號（沒綁定）：聊天室底部是民眾版；三格分別打開試算、問題詢問、回覆家訪紀錄字卡 —— **還沒測**（要另一個沒綁定的 LINE 帳號）
- [ ] 個管師帳號（已綁定）：底部是個管師版 6 格（✔ 使用者手機截圖確認）；每一格都打得開：
  - [x] 今日待辦 → 行事曆頁，**直接在「本月工作」分頁**（使用者實測）
  - [x] 管理平台（原「個案對話」）→ 用手機瀏覽器開後台個案頁（使用者實測，已登入）
  - [ ] 行事曆、費用試算、法規查詢、通訊錄 → 和以前一樣（連結沒改，Claude 比對過和程式一致；手機沒有逐格點過）
- [x] 每一位已綁定的個管師都換成新選單（目前 1 位），沒有人掉回民眾版；`/richmenu/list` 裡每個名稱只剩一個選單
- [x] 個管師在聊天室傳訊息，提示字卡下方的快速按鈕是 6 個，順序和圖文選單相同（使用者手機截圖）；民眾的快速按鈕不變（測試確認，手機沒測）
- [ ] 後台「人員」把一位個管師解除綁定再綁定，選單會正確切換（core 快取更新後）—— **還沒測**
- [x] LINE 選單可能要重新打開聊天室才會更新（使用者重新打開後看到新選單）

## 6. 之後（這次不做）

- 手機版 `/liff/today`（今日待辦獨立頁）和 `/liff/cases`（手機回覆個案對話，要新的 LIFF 後端 API）做好後，把兩格的暫時連結換掉，並重建個管師版選單。
- 管理員在手機上可以選看哪位個管師的個案（需要後端支援）。
