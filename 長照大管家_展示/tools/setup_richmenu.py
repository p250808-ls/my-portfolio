"""長照小幫手的 LINE 圖文選單：產生選單圖片，並（選擇性）透過 Messaging API 建立。

2026-11-28 改版（設計交接見 docs/ui-ux/圖文選單/給ClaudeCode的圖文選單交接.md）：
・風格改成「藍染」日系（色值同 apps/web/src/styles.css），標題用思源宋體粗體、圖示用 Lucide 線條。
  圖片改用 HTML 排版，再用電腦上的 Edge／Chrome（無頭模式）截圖；不再用 PIL 畫。
・民眾版（預設，所有好友，2500×843）：費用試算／問題詢問／家訪紀錄，內容和動作不變，只換風格。
・個管師版（綁定 LINE 的個管師個別套用，2500×1686，2 排 3 欄）：
  今日待辦／管理平台／行事曆／費用試算／法規查詢／通訊錄，順序和 core 的快速按鈕（menu_quick）相同。
  （第二格原本叫「個案對話」，2026-11-28 使用者要求改名「管理平台」，和快速按鈕一致。）
  今日待辦、管理平台兩格暫時連到現有頁面（行事曆的「本月工作」分頁、後台個案頁）。

用法（在 tools 目錄；LINE 金鑰從 Railway 注入，不落地）：
    uv run python setup_richmenu.py --image-only --out <資料夾>     # 只產生兩張圖片，先看看
    uv run python setup_richmenu.py --image-only --out richmenu      # 確認後更新 tools/richmenu/ 裡要上傳的圖
    railway run -e production -s core -- uv run python setup_richmenu.py --validate
        # 只用 LINE 的 richmenu/validate 檢查兩份 body，不建立選單
    railway run -e production -s core -- uv run python setup_richmenu.py --family
        # 重建民眾版並設為預設，刪掉舊的民眾版（個管師個別套用的選單不受影響）
    railway run -e production -s core -- uv run python setup_richmenu.py --staff --users U1,U2
    railway run -e production -s core -- uv run python setup_richmenu.py --staff --db "<臨時 tcp-proxy 連線字串>"
        # 重建個管師版：建立新選單 → 重新套用給每位已綁定的個管師 → 全部成功才刪舊的同名選單
        # 連線字串照 docs/07 臨時開 railway tcp-proxy，用完立刻刪；不要貼到別處

上傳（--family／--staff）一律用 tools/richmenu/ 裡已確認過的 PNG，不會重新產生。
需要環境變數：LINE_CHANNEL_ACCESS_TOKEN、LIFF_ID。
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
_MENU = json.loads((ROOT / "shared" / "rules.json").read_text(encoding="utf-8"))["line_menu"]
MENU_NAME = _MENU["family"]          # 民眾版（預設）；名稱定義在 shared/rules.json，和 core 共用
STAFF_MENU_NAME = _MENU["staff"]
RECORD_WORD = "家訪紀錄"                    # 和 core/linebot/flex.py 的 RECORD_WORD 相同
WEB_URL = "https://your-firebase-project.web.app"   # 後台網址，同 core/linebot/client.py 的 WEB_URL 預設值
SIZE = {False: (2500, 843), True: (2500, 1686)}   # 民眾版 1 排 3 格；個管師版 2 排 3 欄（LINE 的 large）
GRID = {False: (3, 1), True: (3, 2)}              # （欄, 排）
MENU_DIR = Path(__file__).resolve().parent / "richmenu"   # 已確認、要上傳的圖片
FILES = {False: "richmenu.png", True: "richmenu_staff.png"}
FONT_DIR = ROOT / "apps" / "web" / "public" / "fonts" / "noto-serif-tc"
FONT_CSS = ROOT / "apps" / "web" / "src" / "fonts.css"
LINE = "https://api.line.me/v2/bot"
MAX_BYTES = 1024 * 1024                    # LINE 圖文選單圖片上限 1MB

# 藍染配色（以 apps/web/src/styles.css 的 :root 為準）
AI, KINARI, CARD, INK, MUTED, RULE, SHU = "#24566e", "#f6f3ec", "#fdfcf8", "#24282b", "#5e6266", "#8d8a82", "#a8342a"

# Lucide 圖示（ISC 授權）的 SVG 路徑
ICONS = {
    "calculator": '<rect x="4" y="2" width="16" height="20" rx="2"/><line x1="8" x2="16" y1="6" y2="6"/><line x1="16" x2="16" y1="14" y2="18"/>'
                  '<path d="M16 10h.01M12 10h.01M8 10h.01M12 14h.01M8 14h.01M12 18h.01M8 18h.01"/>',
    "scale": '<path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/>'
             '<path d="M7 21h10"/><path d="M12 3v18"/><path d="M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2"/>',
    "book-user": '<path d="M15 13a3 3 0 1 0-6 0"/><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20"/>'
                 '<circle cx="12" cy="8" r="2"/>',
    "calendar-days": '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/>'
                     '<path d="M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01M16 18h.01"/>',
    "clipboard-check": '<rect width="8" height="4" x="8" y="2" rx="1"/>'
                       '<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="m9 14 2 2 4-4"/>',
    "messages-square": '<path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z"/>'
                       '<path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1"/>',
    "message-circle-question": '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
    "house": '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/>'
             '<path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
}

# (標題, 副標, 圖示, 樣式)；樣式 key＝藍染實心（最常用）、alt＝生成り、""＝卡片白。順序＝由左到右、由上到下
STAFF_PANELS = [
    ("今日待辦", "最急的事、預警", "clipboard-check", "key"),
    ("管理平台", "看訊息、回覆個案", "messages-square", ""),
    ("行事曆", "訪視與行程", "calendar-days", "alt"),
    ("費用試算", "改計畫前算額度", "calculator", "alt"),
    ("法規查詢", "法規、函釋、問答", "scale", ""),
    ("通訊錄", "同仁與合作單位", "book-user", "alt"),
]
FAMILY_PANELS = [
    ("費用試算", "算算每月自付多少", "calculator", "key"),
    ("問題詢問", "留言給個管師", "message-circle-question", ""),
    (RECORD_WORD, "看個管師來訪時間", "house", "alt"),
]
SEAL = {True: "個管師版", False: "民眾版"}       # 右上角朱色印章，一眼分得出兩套選單


def page_html(staff: bool) -> str:
    """選單圖片的 HTML（同設計稿 gen.js；字型用專案自帶的思源宋體，副標用微軟正黑體）。"""
    w, h = SIZE[staff]
    cols, rows = GRID[staff]
    big = not staff                                   # 民眾版字比較大，給長輩看
    ic, t, s, seal = (250, 124, 62, 60) if big else (200, 104, 52, 54)
    fonts = FONT_CSS.read_text(encoding="utf-8").replace("/fonts/noto-serif-tc/", FONT_DIR.as_uri() + "/")
    cells = []
    for title, sub, icon, cls in (STAFF_PANELS if staff else FAMILY_PANELS):
        color = CARD if cls == "key" else AI
        svg = (f'<svg width="{ic}" height="{ic}" viewBox="0 0 24 24" fill="none" stroke="{color}" stroke-width="1.6" '
               f'stroke-linecap="round" stroke-linejoin="round">{ICONS[icon]}</svg>')
        cells.append(f'<div class="c {cls}">{svg}<div class="t">{title}</div><div class="s">{sub}</div></div>')
    return f"""<!doctype html><meta charset="utf-8"><style>{fonts}
*{{margin:0;box-sizing:border-box}}
html,body{{width:{w}px;height:{h}px;overflow:hidden;background:{KINARI};font-family:"Microsoft JhengHei","微軟正黑體","Noto Sans TC",sans-serif}}
.m{{position:relative;display:grid;width:{w}px;height:{h}px;grid-template-columns:repeat({cols},1fr);grid-template-rows:repeat({rows},1fr);
  background:{RULE};gap:4px;border-top:14px solid {AI}}}
.c{{display:flex;flex-direction:column;align-items:center;justify-content:center;background:{CARD};color:{INK};position:relative}}
.c.alt{{background:{KINARI}}}.c.key{{background:{AI};color:{CARD}}}
.c .t{{font-family:"Noto Serif TC Web",serif;font-weight:700;letter-spacing:.08em;margin-top:.35em;font-size:{t}px}}
.c .s{{color:{MUTED};margin-top:.5em;font-size:{s}px}}.c.key .s{{color:#d7e3e8}}
.c::after{{content:"";position:absolute;inset:22px;border:2px solid rgba(36,86,110,.18);pointer-events:none}}
.c.key::after{{border-color:rgba(253,252,248,.35)}}
.seal{{position:absolute;top:44px;right:48px;font-family:"Noto Serif TC Web",serif;font-weight:700;color:{SHU};border:5px solid {SHU};
  padding:6px 20px;border-radius:4px;letter-spacing:.12em;background:{CARD};transform:rotate(-3deg);z-index:2;font-size:{seal}px}}
</style><div class="m"><div class="seal">{SEAL[staff]}</div>{"".join(cells)}</div>"""


def browser() -> str:
    """找電腦上的 Chrome 或 Edge（Windows 都有 Edge）；也可用環境變數 RICHMENU_BROWSER 指定。"""
    cands = [os.environ.get("RICHMENU_BROWSER", "")]
    for base in (os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)"), os.environ.get("PROGRAMFILES", r"C:\Program Files"),
                 os.environ.get("LOCALAPPDATA", "")):
        cands += [rf"{base}\Google\Chrome\Application\chrome.exe", rf"{base}\Microsoft\Edge\Application\msedge.exe"]
    cands += [shutil.which(n) or "" for n in ("google-chrome", "chromium", "chrome", "msedge")]
    for c in cands:
        if c and Path(c).is_file():
            return c
    sys.exit("找不到 Edge／Chrome，請用環境變數 RICHMENU_BROWSER 指定瀏覽器執行檔")


def render(staff: bool, out_dir: Path) -> Path:
    """HTML → 無頭瀏覽器截圖 → 檢查尺寸、壓縮成 ≤1MB 的 PNG。"""
    w, h = SIZE[staff]
    out = out_dir / FILES[staff]
    with tempfile.TemporaryDirectory(prefix="richmenu_html_") as tmp:
        html, shot = Path(tmp) / "menu.html", Path(tmp) / "shot.png"
        html.write_text(page_html(staff), encoding="utf-8")
        subprocess.run([browser(), "--headless=new", "--no-first-run", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1",
                        "--allow-file-access-from-files", f"--user-data-dir={Path(tmp) / 'profile'}",
                        f"--window-size={w},{h + 400}", "--virtual-time-budget=8000", f"--screenshot={shot}", html.as_uri()],
                       check=True, capture_output=True, timeout=120)
        for _ in range(60):                 # Edge 在 Windows 會交給背景程序截圖、指令先結束，等檔案出現
            if shot.exists() and shot.stat().st_size:
                time.sleep(1)
                break
            time.sleep(1)
        else:
            sys.exit("瀏覽器沒有產生截圖")
        with Image.open(shot) as im:     # 視窗開得比選單高再裁切：無頭模式視窗剛好等高時，底部偶爾沒畫完
            if im.width != w or im.height < h:
                sys.exit(f"截圖尺寸 {im.size} 小於 {w}×{h}")
            im.convert("RGB").crop((0, 0, w, h)).save(out, optimize=True)
    return out


def check_image(p: Path, staff: bool) -> None:
    with Image.open(p) as im:
        if im.format != "PNG" or im.size != SIZE[staff]:
            sys.exit(f"{p} 必須是 {SIZE[staff][0]}×{SIZE[staff][1]} 的 PNG（目前 {im.format} {im.size}）")
    if p.stat().st_size > MAX_BYTES:
        sys.exit(f"{p} 超過 1MB（{p.stat().st_size // 1024} KB）")


def areas(w: int, h: int, cols: int, rows: int, actions: list) -> list:
    """把選單切成 cols×rows 格，剛好拼滿：最後一欄、最後一排吃掉除不盡的像素。"""
    cw, rh = w // cols, h // rows
    out = []
    for i, a in enumerate(actions):
        r, c = divmod(i, cols)
        x, y = c * cw, r * rh
        out.append({"bounds": {"x": x, "y": y, "width": (w - x) if c == cols - 1 else cw, "height": (h - y) if r == rows - 1 else rh},
                    "action": a})
    return out


def menu_body(staff: bool, liff_id: str) -> dict:
    liff = f"https://liff.line.me/{liff_id}"

    def uri(label, u):
        return {"type": "uri", "label": label, "uri": u}

    # 今日待辦、管理平台是暫時的連結（之後做好 /liff/today、手機版個案對話再換）；
    # 後台用 openExternalBrowser=1 改在手機的預設瀏覽器開，LINE 內建瀏覽器不能用 Google 登入
    if staff:
        actions = [uri("今日待辦", f"{liff}/schedule?pane=work"), uri("管理平台", f"{WEB_URL}/?openExternalBrowser=1#cases"), uri("行事曆", f"{liff}/schedule"),
                   uri("費用試算", liff), uri("法規查詢", f"{liff}/law"), uri("通訊錄", f"{liff}/contacts")]
    else:
        actions = [uri("費用試算", liff), uri("問題詢問", f"{liff}/ask"), {"type": "message", "label": RECORD_WORD, "text": RECORD_WORD}]
    w, h = SIZE[staff]
    return {
        "size": {"width": w, "height": h}, "selected": True,
        "name": STAFF_MENU_NAME if staff else MENU_NAME,
        "chatBarText": "個管師選單" if staff else "選單｜費用試算",
        "areas": areas(w, h, *GRID[staff], actions),
    }


class ApiError(Exception):
    pass


def api(method, url, token, body=None, data=None, ctype="application/json"):
    payload = data if data is not None else (json.dumps(body, ensure_ascii=False).encode() if body is not None else None)
    req = urllib.request.Request(url, data=payload, method=method,
                                 headers={"Authorization": f"Bearer {token}", "Content-Type": ctype})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read().decode()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        raise ApiError(f"{method} {url} → HTTP {e.code}：{e.read().decode()[:300]}") from None


def validate(token: str, liff_id: str) -> None:
    """只檢查格式，不建立選單。"""
    for staff in (False, True):
        api("POST", f"{LINE}/richmenu/validate", token, menu_body(staff, liff_id))
        print(f"✔ {'個管師版' if staff else '民眾版'} body 通過 richmenu/validate")


def create(staff: bool, token: str, liff_id: str, image: Path) -> tuple[str, list[str]]:
    """建立新選單、上傳圖片。回傳（新選單 id, 同名的舊選單 id）。"""
    body = menu_body(staff, liff_id)
    api("POST", f"{LINE}/richmenu/validate", token, body)
    old = [m["richMenuId"] for m in api("GET", f"{LINE}/richmenu/list", token).get("richmenus", []) if m["name"] == body["name"]]
    rid = api("POST", f"{LINE}/richmenu", token, body)["richMenuId"]
    api("POST", f"https://api-data.line.me/v2/bot/richmenu/{rid}/content", token, data=image.read_bytes(), ctype="image/png")
    return rid, old


def rebuild_family(token: str, liff_id: str, image: Path) -> None:
    rid, old = create(False, token, liff_id, image)
    api("POST", f"{LINE}/user/all/richmenu/{rid}", token)
    for o in old:                                   # 重跑時把舊版刪掉，避免堆積
        api("DELETE", f"{LINE}/richmenu/{o}", token)
    print(f"✔ 民眾版（預設）：已建立新選單 {rid}，刪除舊版 {len(old)} 個")


def staff_users(users: str, db: str) -> list[str]:
    """已綁定 LINE 的在職個管師 userId：--users 手動提供，或 --db 從業務資料庫查。"""
    ids = [u.strip() for u in users.split(",") if u.strip()] if users else []
    if db:
        import psycopg
        with psycopg.connect(db, connect_timeout=10) as c:
            ids += [r[0] for r in c.execute("SELECT c.line_user_id FROM app.staff s JOIN app.cases c ON c.id = s.line_case_id "
                                            "WHERE s.active AND c.line_user_id <> ''").fetchall()]
    return list(dict.fromkeys(ids))


def rebuild_staff(token: str, liff_id: str, image: Path, uids: list[str]) -> None:
    """建立新的個管師版 → 逐一重新套用給每位個管師 → 全部成功才刪掉舊的同名選單。"""
    rid, old = create(True, token, liff_id, image)
    print(f"已建立個管師版新選單 {rid}，重新套用給 {len(uids)} 位個管師…")
    failed = []
    for uid in uids:
        try:
            api("POST", f"{LINE}/user/{uid}/richmenu/{rid}", token)
        except ApiError as e:
            failed.append(uid)
            print(f"✘ 套用失敗（…{uid[-4:]}）：{e}")
    if failed:
        print(f"有 {len(failed)} 位套用失敗，舊的同名選單 {len(old)} 個先保留（core 仍可能找到舊選單）。"
              f"處理後可重跑，或手動刪除新選單 {rid}。")
        sys.exit(1)
    for o in old:
        api("DELETE", f"{LINE}/richmenu/{o}", token)
    print(f"✔ 個管師版：{len(uids)} 位都已套用新選單，刪除舊版 {len(old)} 個。"
          "core 快取最多 10 分鐘還會指著舊 id：這段時間不要在後台綁定 LINE，或重啟 core。")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--image-only", action="store_true", help="只產生圖片（用 HTML 排版＋無頭瀏覽器截圖）")
    ap.add_argument("--out", type=Path, default=None, help="--image-only 的輸出資料夾（預設暫存資料夾）")
    ap.add_argument("--validate", action="store_true", help="只用 LINE richmenu/validate 檢查兩份 body，不建立選單")
    ap.add_argument("--family", action="store_true", help="重建民眾版並設為預設")
    ap.add_argument("--staff", action="store_true", help="重建個管師版並重新套用給已綁定的個管師")
    ap.add_argument("--users", default="", help="--staff：個管師的 LINE userId，逗號分隔")
    ap.add_argument("--db", default="", help="--staff：業務資料庫連線字串（臨時 tcp-proxy），從 app.staff 查已綁定的個管師")
    a = ap.parse_args()
    if a.image_only:
        out_dir = a.out or Path(tempfile.mkdtemp(prefix="richmenu_"))
        out_dir.mkdir(parents=True, exist_ok=True)
        for staff in (False, True):
            p = render(staff, out_dir)
            check_image(p, staff)
            print(f"已產生 {p}（{SIZE[staff][0]}×{SIZE[staff][1]}，{p.stat().st_size // 1024} KB）")
        return
    if not (a.validate or a.family or a.staff):
        ap.print_help()
        return
    token, liff_id = os.getenv("LINE_CHANNEL_ACCESS_TOKEN", ""), os.getenv("LIFF_ID", "")
    if not token or not liff_id:
        sys.exit("需要環境變數 LINE_CHANNEL_ACCESS_TOKEN 與 LIFF_ID（用 railway run 注入）")
    try:
        if a.validate:
            validate(token, liff_id)
        if a.family:
            image = MENU_DIR / FILES[False]
            check_image(image, False)
            rebuild_family(token, liff_id, image)
        if a.staff:
            image = MENU_DIR / FILES[True]
            check_image(image, True)
            uids = staff_users(a.users, a.db)
            if not uids:
                sys.exit("沒有任何個管師 userId（用 --users 或 --db 提供）；不重建，免得舊選單被刪後沒人套用新的")
            rebuild_staff(token, liff_id, image, uids)
    except ApiError as e:
        sys.exit(f"✘ {e}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
