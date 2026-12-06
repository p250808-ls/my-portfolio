"""core 的內部 API：試算（同舊系統）、問題詢問、LIFF 身分、LINE 事件去重。"""
import base64
import json
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from core import main
from core.care import CareDB
from core.config import Settings
from core.files import LocalFiles
from core.linebot.bot import Bot
from core.linebot.client import LineClient, LineConfig
from core.linebot.store import Store

U1, STAFF_U = "U" + "a" * 32, "U" + "b" * 32
H = {"x-internal-token": "tok"}


@pytest.fixture()
def client(app_pool, monkeypatch):
    with app_pool.connection() as c:
        c.execute("TRUNCATE app.staff, app.cases, app.messages RESTART IDENTITY CASCADE")
        cid = c.execute("INSERT INTO app.cases (line_user_id, display_name) VALUES (%s,'個管師') RETURNING id",
                        (STAFF_U,)).fetchone()["id"]
        c.execute("INSERT INTO app.staff (username, display_name, role, line_case_id) VALUES ('cm','甲','manager',%s)", (cid,))
    s = replace(Settings.from_env(), internal_token="tok", database_url="", supabase_db_url="")
    monkeypatch.setattr(main.state, "settings", s, raising=False)
    monkeypatch.setattr(main.state, "app_pool", app_pool)
    line = LineClient(LineConfig("sec", "t", "123-abc", True))
    monkeypatch.setattr(main.state, "bot", Bot(Store(app_pool), CareDB(app_pool), line))
    main.state.seen.clear()
    # 不用 with：不跑 lifespan（lifespan 會讀 .env、連到真正的資料庫與 Supabase）
    yield TestClient(main.app)


def test_requires_internal_token(client):
    assert client.get("/internal/calc/options").status_code == 404
    assert client.get("/internal/calc/options", headers={"x-internal-token": "wrong"}).status_code == 404


def test_calc_matches_care(client, app_pool, old_care):
    body = {"level": 5, "identity": 3, "county": "新北市", "district": "烏來區",
            "items": [{"code": "BA07", "times": 8}], "ef_group": 2, "ef_items": [{"code": "FA22", "qty": 30}]}
    r = client.post("/internal/calc/estimate", json=body, headers=H)
    assert r.status_code == 200
    as_web = lambda v: json.loads(json.dumps(v, ensure_ascii=False))   # 舊系統也是經 JSON 送到網頁  # noqa: E731
    assert r.json() == as_web(old_care.calculate(**{**{"foreign": False, "remote": False}, **body}))
    assert client.get("/internal/calc/options", headers=H).json() == as_web(old_care.catalog())


def test_liff_whoami_and_asks(client):
    assert client.post("/internal/liff/whoami", json={"line_user_id": U1}, headers=H).json() == {"staff": None}
    me = client.post("/internal/liff/whoami", json={"line_user_id": STAFF_U}, headers=H).json()["staff"]
    assert me["display_name"] == "甲"
    assert client.post("/internal/liff/whoami", json={"line_user_id": "bad"}, headers=H).status_code == 422
    assert client.post("/internal/liff/asks", json={"line_user_id": U1}, headers=H).json() == {"asks": []}
    r = client.post("/internal/liff/ask", json={"line_user_id": U1, "text": "  下週  可以改時間嗎？ "}, headers=H).json()
    assert [a["text"] for a in r["asks"]] == ["下週 可以改時間嗎？"]
    assert client.post("/internal/liff/ask", json={"line_user_id": U1, "text": " "}, headers=H).status_code == 400
    assert client.post("/internal/liff/ask", json={"line_user_id": U1, "text": "長" * 1001}, headers=H).status_code == 400


JPG = b"\xff\xd8\xff\xe0" + b"0" * 100
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 100
PDF = b"%PDF-1.7\n" + b"0" * 100
HEIC = b"\x00\x00\x00\x18ftypheic" + b"0" * 100


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def ask(client, text="", files=()):
    body = {"line_user_id": U1, "text": text, "files": [{"name": n, "data": b64(d)} for n, d in files]}
    return client.post("/internal/liff/ask", json=body, headers=H)


@pytest.fixture()
def files(client, tmp_path, monkeypatch):
    store = LocalFiles(tmp_path)
    monkeypatch.setattr(main.state, "files", store)
    return tmp_path


def saved(root):
    return sorted(p.name for p in root.rglob("*") if p.is_file() and not p.name.endswith(".type"))


def test_ask_with_attachments(client, files, app_pool):
    """問題詢問附件（2026-11-28 使用者要求）：每個附件另存一則訊息，接在問題後面；類型依檔頭判斷。"""
    r = ask(client, "這是診斷證明", [("C:\\fake\\診斷證明.png", PDF), ("IMG_1.HEIC", HEIC), ("", JPG)])
    assert r.status_code == 200, r.text
    assert r.json()["asks"][0]["text"] == "這是診斷證明\n（附 3 個檔案）"
    with app_pool.connection() as c:
        rows = c.execute("SELECT kind, text, file_object FROM app.messages WHERE direction='in' ORDER BY id").fetchall()
        unread = c.execute("SELECT unread FROM app.cases WHERE line_user_id=%s", (U1,)).fetchone()["unread"]
    assert [(m["kind"], m["text"]) for m in rows] == [
        ("text", "【問題詢問】這是診斷證明\n（附 3 個檔案）"), ("file", "診斷證明.pdf"), ("file", "IMG_1.heic"), ("image", "附件.jpg")]
    objs = [m["file_object"] for m in rows[1:]]
    assert all(o.startswith("cases/") and "/ask-" in o for o in objs) and objs[0].endswith(".pdf") and objs[2].endswith(".jpg")
    assert len(saved(files)) == 3 and unread == 4
    assert LocalFiles(files).get(objs[2]) == (JPG, "image/jpeg")
    # 只傳附件、不打字也可以
    r = ask(client, " ", [("a.png", PNG)])
    assert r.status_code == 200 and r.json()["asks"][0]["text"] == "（附 1 個檔案）"


def test_ask_attachment_limits(client, files, app_pool, monkeypatch):
    assert ask(client, " ").status_code == 400                                           # 沒字也沒附件
    assert ask(client, "q", [("a.txt", b"hello")]).json()["detail"] == "只能附加照片（JPG、PNG、HEIC）或 PDF"
    assert ask(client, "q", [("a.jpg", JPG)] * 4).status_code == 400                       # 最多 3 個
    big = JPG + b"0" * 10_000_000
    assert ask(client, "q", [("a.jpg", big)]).status_code == 400                           # 每個最多 10 MB
    bad = client.post("/internal/liff/ask", json={"line_user_id": U1, "text": "q", "files": [{"data": "@@@"}]}, headers=H)
    assert bad.status_code == 400
    assert ask(client, "長" * 1001, [("a.jpg", JPG)]).status_code == 400                    # 字數超過：附件不留
    assert saved(files) == []
    with app_pool.connection() as c:
        assert c.execute("SELECT count(*) AS n FROM app.messages").fetchone()["n"] == 0
    monkeypatch.setattr(main.state, "files", None)                                         # 沒設定檔案存放
    assert ask(client, "q", [("a.jpg", JPG)]).status_code == 503
    assert ask(client, "只有文字照常").status_code == 200


def test_ask_attachment_daily_limit_cleans_up(client, files):
    for i in range(20):
        assert ask(client, f"第 {i} 則").status_code == 200
    r = ask(client, "第 21 則", [("a.jpg", JPG)])
    assert r.status_code == 400 and "今天已經送出" in r.json()["detail"]
    assert saved(files) == []                                                              # 已上傳的附件刪掉


def test_ask_attachment_storage_failure(client, files, monkeypatch):
    def boom(*a):
        raise RuntimeError("storage down")
    monkeypatch.setattr(main.state.files, "put", boom)
    assert ask(client, "q", [("a.jpg", JPG)]).status_code == 503


def test_line_events_dedup(client, monkeypatch):
    handled = []
    monkeypatch.setattr(main.state.bot, "handle", lambda ev: handled.append(ev["webhookEventId"]))

    class Now:
        def submit(self, fn, *a):
            fn(*a)
    monkeypatch.setattr(main.state, "pool", Now())
    evs = [{"type": "message", "webhookEventId": "e1"}, {"type": "message", "webhookEventId": "e1"},
           {"type": "message", "webhookEventId": "e2"}]
    assert client.post("/internal/line/events", json={"events": evs}, headers=H).json() == {"ok": True, "queued": 2}
    assert client.post("/internal/line/events", json={"events": evs[:1]}, headers=H).json()["queued"] == 0
    assert handled == ["e1", "e2"]
