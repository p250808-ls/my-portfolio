#!/usr/bin/env node
/** 一鍵部署（docs/15 A3）。
 *
 *   npm run deploy                        # 全部：core、gateway、cron（含 reminders）、web
 *   npm run deploy -- core gateway        # 只部署這幾個
 *   npm run deploy -- web --skip-checks   # 略過測試（不建議）
 *
 * 步驟：工作區乾淨 → 型別檢查、靜態檢查、測試 → 確認 migration → railway up → 網頁建置＋firebase deploy → 檢查 /healthz。
 * 正式設定（網址、專案）在 deploy.config.json；秘密一律不經過這支腳本（網頁建置用 railway run 注入 development 的 VITE_*）。
 * 資料庫 migration 不自動套（要開臨時代理，見 docs/07）：上次部署後有新的 migration 時會停下來，套好後加 --migrations-done 再跑。
 * 每個服務最後一次部署成功的 commit 記在 .deploy-state.json（不進 git）。 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CFG = JSON.parse(readFileSync(join(ROOT, "deploy.config.json"), "utf-8"));
const STATE_FILE = join(ROOT, ".deploy-state.json");
const ALL = ["core", "gateway", "cron", "web"];
const WIN = process.platform === "win32";

function fail(msg) {
  console.error(`\n✖ ${msg}`);
  process.exit(1);
}
const step = (msg) => console.log(`\n▶ ${msg}`);

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const KNOWN = new Set(["--skip-checks", "--allow-dirty", "--migrations-done", "--help"]);
const targets = args.filter((a) => !a.startsWith("--"));
if (flags.has("--help")) {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf-8").split("*/")[0]);
  process.exit(0);
}
for (const f of flags) if (!KNOWN.has(f)) fail(`不認得的參數：${f}`);
for (const t of targets) if (!ALL.includes(t)) fail(`不認得的部署目標：${t}（可用：${ALL.join("、")}）`);
const want = targets.length ? ALL.filter((t) => targets.includes(t)) : ALL;
const backend = want.filter((t) => t !== "web");

/** 執行指令（輸出直接顯示）；失敗就停。 */
function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, {
    cwd: ROOT,
    stdio: opts.capture ? "pipe" : "inherit",
    encoding: "utf-8",
    shell: opts.shell ?? false,
    env: opts.env ?? process.env,
  });
  if (r.status !== 0 && !opts.allowFail) fail(`${[cmd, ...cmdArgs].join(" ")} 失敗（代碼 ${r.status ?? r.error?.message}）`);
  return r;
}
const npm = (a, opts = {}) => run(WIN ? "npm.cmd" : "npm", a, { shell: WIN, ...opts });
const npx = (a, opts = {}) => run(WIN ? "npx.cmd" : "npx", a, { shell: WIN, ...opts });
const git = (a) => run("git", a, { capture: true }).stdout.trim();

/** Railway CLI：Windows 上用 npm 全域安裝的 railway.exe，並設 `_`（Git Bash 下否則會抓錯自己的路徑）。 */
const RAILWAY_WIN = join(process.env.APPDATA ?? "", "npm", "node_modules", "@railway", "cli", "bin", "railway.exe");
const RAILWAY = WIN && existsSync(RAILWAY_WIN) ? RAILWAY_WIN : "railway";
const railwayEnv = (env = process.env) => ({ ...env, _: RAILWAY });
const railway = (a, opts = {}) => run(RAILWAY, a, { ...opts, env: railwayEnv(opts.env) });

/** 邊顯示邊收集輸出（railway up 要看最後有沒有 Deploy failed）。 */
function tee(cmd, cmdArgs, env) {
  return new Promise((resolve) => {
    const p = spawn(cmd, cmdArgs, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const on = (stream) => (b) => {
      out += b;
      stream.write(b);
    };
    p.stdout.on("data", on(process.stdout));
    p.stderr.on("data", on(process.stderr));
    p.on("close", (code) => resolve({ code, out }));
    p.on("error", (e) => resolve({ code: -1, out: String(e) }));
  });
}

/** 遞迴刪除。不用 fs.rmSync：Node 24 在 Windows、路徑有中文時 rmSync({recursive}) 會讓 node 直接當掉（0xC0000409）。 */
function removeTree(p) {
  let st;
  try {
    st = lstatSync(p);
  } catch {
    return;
  }
  if (st.isDirectory()) {
    for (const n of readdirSync(p)) removeTree(join(p, n));
    rmdirSync(p);
  } else unlinkSync(p);
}

const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf-8")) : {};
const saveState = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
const head = git(["rev-parse", "HEAD"]);
console.log(`部署 ${want.join("、")}（commit ${head.slice(0, 7)}）`);

// ---- 1. 工作區與設定 ----
step("檢查工作區");
const dirty = git(["status", "--porcelain"]);
if (dirty && !flags.has("--allow-dirty")) fail(`工作區有還沒 commit 的變更（要部署的是 commit 過的版本）：\n${dirty}\n先 commit，或加 --allow-dirty`);
if (!readFileSync(join(ROOT, "firebase.json"), "utf-8").includes(CFG.gateway_url)) {
  fail(`firebase.json 的 CSP 沒有 ${CFG.gateway_url}（deploy.config.json 的 gateway_url 改過？）`);
}
console.log("  ok");

// ---- 2. 檢查與測試 ----
if (flags.has("--skip-checks")) {
  step("略過檢查與測試（--skip-checks）");
} else {
  step("型別檢查、靜態檢查、TS 測試");
  if (!process.env.TEST_DATABASE_URL) console.log("  （沒有設定 TEST_DATABASE_URL：要資料庫的測試會略過）");
  npm(["run", "check"]);
  step("Python 靜態檢查與測試");
  npm(["run", "lint:py"]);
  const py = { env: { ...process.env, PYTHONIOENCODING: "utf-8", LINE_DRY_RUN: "1" } };
  if (want.includes("core") || want.includes("gateway")) run("uv", ["run", "--directory", "services/core", "pytest", "-q"], py);
  if (want.includes("cron")) run("uv", ["run", "--directory", "services/cron", "pytest", "-q"], py);
}

// ---- 3. migration ----
if (backend.length) {
  step("檢查資料庫 migration");
  const changed = new Set();
  for (const t of backend) {
    if (!state[t]) {
      changed.add(`（${t} 沒有上次部署的紀錄，無法判斷）`);
      continue;
    }
    for (const f of git(["diff", "--name-only", `${state[t]}..HEAD`, "--", "db/migrations"]).split("\n")) if (f) changed.add(f);
  }
  if (changed.size && !flags.has("--migrations-done")) {
    fail(`上次部署後有新的 migration，請先依 docs/07「連到正式資料庫」套用，再加 --migrations-done 重跑：\n  ${[...changed].join("\n  ")}`);
  }
  console.log(changed.size ? "  已確認套用（--migrations-done）" : "  沒有新的 migration");
}

// ---- 4. 後端服務 ----
for (const t of backend) {
  for (const svc of CFG.railway_services[t]) {
    step(`部署 ${svc}（Railway ${CFG.railway_env}）`);
    const r = await tee(RAILWAY, ["up", "--service", svc, "-e", CFG.railway_env, "--ci"], railwayEnv());
    if (r.code !== 0 || /Deploy failed|Build failed/i.test(r.out)) fail(`${svc} 部署失敗（Railway 會讓舊版繼續跑）`);
  }
  state[t] = head;
  saveState();
}

// ---- 5. 網頁 ----
if (want.includes("web")) {
  step("建置網頁");
  removeTree(join(ROOT, "apps", "web", "dist")); // 先刪舊 dist：Vite 自己清會用 rmSync，同樣會當掉
  railway(["run", "-e", "development", "-s", "local", "--", WIN ? "npm.cmd" : "npm", "run", "build", "-w", "apps/web"], {
    env: { ...process.env, VITE_API_BASE: CFG.gateway_url },
  });
  step("部署網頁（Firebase Hosting）");
  npx(["firebase", "deploy", "--only", "hosting", "--project", CFG.firebase_project]);
  state.web = head;
  saveState();
}

// ---- 6. 健康檢查 ----
step("檢查服務");
if (backend.includes("core") || backend.includes("gateway")) {
  let last = "";
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(`${CFG.gateway_url}/healthz`, { signal: AbortSignal.timeout(15_000) });
      const j = await r.json();
      last = JSON.stringify({ db: j.db?.ok, core: j.core?.ok });
      if (r.ok && j.ok && j.db?.ok && j.core?.ok) break;
    } catch (e) {
      last = String(e);
    }
    if (i >= 23) fail(`健康檢查沒過：${last}（用 railway deployment list --service <服務> 看狀態）`);
    await new Promise((res) => setTimeout(res, 5000));
  }
  console.log(`  gateway、資料庫、core 正常 ${last}`);
}
if (want.includes("web")) {
  const r = await fetch(CFG.web_url, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!r?.ok) fail(`網頁 ${CFG.web_url} 打不開`);
  console.log(`  網頁正常 ${CFG.web_url}`);
}
console.log(`\n✔ 部署完成：${want.join("、")}（commit ${head.slice(0, 7)}）`);
