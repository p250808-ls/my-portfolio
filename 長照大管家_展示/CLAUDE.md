# 長照大管家（CLAUDE.md）

把舊專案「長照法規知識庫」重寫成新專案。開發測試用、流量不大；目標是做出來、好用，並盡量維持在免費或 Railway Hobby 的額度內。
設計文件在 `docs/`（展示版只附部分），動工前先讀 `docs/00_總覽與待確認事項.md`。

所有回覆、文件、註解使用繁體中文（程式碼、指令、檔名維持原樣）。

---

## 一、邊界（硬性規定）

1. 舊專案 `<舊專案路徑>` **只讀**：可以讀程式碼、README、部署_Railway.md、討論紀錄來理解功能，
   **不得修改、搬移、刪除舊專案任何檔案**。舊專案會繼續在 Railway 上運行。
   - 執行舊程式當對照組時，一律設 `DATA_DIR=<舊專案以外的暫存目錄>`、`LINE_DRY_RUN=1`，避免寫入舊專案；不要直接跑舊的 `eval/run_eval.py`（會寫進舊專案的 `eval/results/`）。
   - 每次用到舊專案後，用 `git -C <舊專案> status` 確認沒有變動（gitignore 的檔案 git 看不到，另外看資料夾的修改時間）。
   - 讀舊專案的 SQLite 一律用 `file:<路徑>?mode=ro&immutable=1`：`crm.sqlite` 是 WAL 模式，只用 `mode=ro` 仍會在舊專案產生 `-wal`／`-shm` 檔。
   - Python 載入舊專案模組時設 `sys.dont_write_bytecode = True`，不要在舊專案產生 `__pycache__`。
2. 不要複製舊專案的 `.env`、`*.sqlite`、`logs/` 到新專案。需要的環境變數列在 `.env.example`，值由使用者自己填。
   資料遷移的 SQLite 快照只放在新專案以外的暫存資料夾，不進 git。

## 二、語言分工（硬性規定）

3. - 網頁前端、後台介面、對外 API 閘道 → **TypeScript**（`apps/web`、`apps/gateway`）
   - 資料處理、AI／LLM、RAG 檢索、LINE Bot 的對話邏輯 → **Python**（`services/core`、`services/cron`、`tools/`）
   - 資料庫 → **SQL（PostgreSQL）**，schema 用 migration 檔管理（`db/migrations/`、`db/kb/`，dbmate 格式），**不要用 SQLite**

## 三、資料庫

4. **知識庫**：放在 Supabase（2026-11-25 決定，見 `docs/00` 第 1 題），新系統只透過介面（`services/core/core/kb/`）呼叫。
   資料來源（2026-11-28 起範圍擴大到衛福部主管的社福＋長照＋醫療法規）：
   - 舊的約 200 份文件：不重寫資料清理、切塊流程，由舊專案現成的 `output/*/chunks.jsonl` 以 `tools/kb_import.py` 匯入（只讀舊檔），`origin=old`、`audience=public`。
   - 中央法規：全國法規資料庫公開資料逐條匯入（`tools/kb_laws.py`，範圍只在 `shared/kb_scope.json` 改），`origin=moj`、`audience=staff`。
   - 桃園市法規（2026-11-29）：桃園市法規查詢系統社會類、衛生類逐頁讀取（`tools/kb_tycg_laws.py`），`origin=tycg_law`、`audience=staff`。
   - `audience=staff` 的資料只有管理平台允許的身分（個管師、管理員）查得到；民眾版 LINE 不可以查（要用知識庫時只能查 `public`）。
   匯入後不改 `kb` schema 的既有欄位（新增欄位可以）。
5. 業務資料（CRM、排程、帳號、聯絡人等原本在 SQLite 的資料）統一放 **Railway Postgres**，程式透過 Railway 內網的 `DATABASE_URL` 連線。
6. Railway Cron 服務（`services/cron`）每天查詢一次 Supabase 知識庫：**真的讀資料表**（讀一筆 `kb.chunks`），不能只是 `SELECT 1` 或打 API 首頁；
   查詢失敗時要寫 log 並以非 0 結束，防止免費專案閒置被暫停。
7. 只用標準 PostgreSQL 功能（必要時加 pgvector；目前只有 Supabase 的 `kb` 用到）。資料存取用 SQL＋驅動程式／查詢建構器
   （Python：`psycopg` 3；TypeScript：`pg`＋`kysely`），**不綁定任何平台專用 SDK**（不用 `supabase-py`、`@supabase/supabase-js`、Firestore）。
   確保日後用 `pg_dump`＋改 `DATABASE_URL`／`SUPABASE_DB_URL` 就能搬到別的平台（例如 Neon 或自架主機）。

## 四、雲端服務分工

8. - **Railway**：Python／TypeScript 後端服務（`gateway`、`core`）、業務資料庫、Cron 排程
   - **知識庫**：Supabase（維持現狀，只讀）
   - **Firebase**：只用於 Auth（登入）、Storage（檔案）、Hosting（網頁託管）；**不要用 Firestore 存業務資料**
   - **AWS**：預設不使用；若某功能確實需要，先在提案中說明理由與費用風險，由使用者決定
9. Railway Hobby 方案每月 $5 內含用量，服務和資料庫都從這裡扣，**避免常駐不必要的服務**。常駐只有 `gateway`、`core`；
   新舊並行期間舊系統也在同一帳號，開發期新服務開 App Sleeping。

---
## 五、改畫面前先讀 docs/ui-ux/給ClaudeCode的實作交接.md。

## 開發慣例

- 結構：`apps/`（TS）、`services/`（Python）、`db/`（SQL）、`shared/`（TS 與 Python 共用的規則常數 `rules.json`，只在這裡改）、`scripts/`（部署）、`tools/`（一次性 Python 工具）、`eval/`（新舊比對）、`docs/`。
- Python 用 `uv`（每個服務自己的 `pyproject.toml`），3.12；TypeScript 用 npm workspaces，Node 22+。
- 時區：資料庫存 `timestamptz`，連線設 `Asia/Taipei`；日期計算以台灣時間為準。
- 移植舊程式時**保留行為**（提示詞、門檻、規則常數原樣搬），並寫新舊比對測試；金額一律由程式計算，不交給 LLM。
- 隱私：LINE userId 在機器人狀態只存雜湊；log 不記訊息內容；不要把個資放進網址或外部服務。
- 秘密不寫進程式、文件或對話。正式環境放 Railway 各服務的 Variables；**本機開發放 Railway 的 `development` 環境（服務 `local`），用 `railway run` 注入，本機不留 `.env`**（2026-11-26 起，展示時避免被看到）。
- 展示時不要在畫面上執行會印出變數的指令（`railway variables`、`env` 等）。

## 常用指令

```powershell
npm install                     # TS 相依套件（根目錄）
npm run local:core              # 本機啟動 core（變數由 Railway development 環境注入）
npm run local:gateway           # 本機啟動 gateway
npm run local:web               # 本機啟動網頁（http://localhost:5173）
npm run local:test              # TS 測試
npm run local:pytest            # core 測試
npm run local:db:up             # 本機資料庫套 migration（出現「SSL is not enabled」時，連線字串要加 sslmode=disable）
npm run check                   # eslint＋型別檢查＋TS 測試（CI 也跑；要資料庫的測試需設 TEST_DATABASE_URL）
npm run lint:py                 # ruff
npm run deploy                  # 一鍵部署（會先跑全部檢查）
```
