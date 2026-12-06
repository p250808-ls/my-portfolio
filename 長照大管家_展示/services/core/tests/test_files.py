"""個案圖片／檔案：存放介面、LINE 下載存檔（和舊系統命名相同）、保存期限清理、GCS 請求格式。"""
import base64
import hashlib
import hmac
import json
from datetime import datetime, timedelta

import httpx
import pytest

from core.care import CareDB
from core.files import GcsFiles, LocalFiles, check_name, line_content_saver, object_name, parse_service_account
from core.linebot.bot import Bot
from core.linebot.client import LineClient, LineConfig
from core.linebot.store import TZ, Store
from core.retention import purge_old

UID = "U" + "4" * 32
JPEG = b"\xff\xd8\xff\xe0fake-jpeg"


def ev(n, **m):
    return {"type": "message", "source": {"type": "user", "userId": UID}, "replyToken": f"rt-f{n}",
            "webhookEventId": f"ev-f{n}", "timestamp": 1764000000000 + n, "mode": "active",
            "message": {"id": str(700000 + n), **m}}


EVENTS = [
    (ev(1, type="image", contentProvider={"type": "line"}), (JPEG, "image/jpeg")),
    (ev(2, type="file", fileName="診斷書.PDF", fileSize=9), (b"%PDF-1.4", "application/pdf")),
    (ev(3, type="file", fileName="清單.xlsx", fileSize=9), (b"PK..", "application/octet-stream")),
    (ev(4, type="audio", duration=1000), (b"m4a", "audio/x-m4a; charset=binary")),
    (ev(5, type="image", contentProvider={"type": "external", "originalContentUrl": "https://x"}), None),
]


def reset(c):
    """只用在本機測試資料庫：清掉個案與相關資料（含其他測試留下的行程、人員綁定）。"""
    c.execute("TRUNCATE app.cases, app.messages, app.appointments, app.audit, app.settings RESTART IDENTITY CASCADE")


def test_check_name_blocks_traversal():
    assert check_name("cases/12/700001.jpg") == "cases/12/700001.jpg"
    for bad in ("cases/12/../x.jpg", "../cases/1/a", "cases/x/1.jpg", "other/1/a.jpg", "cases/1/a/b.jpg", "cases/1/.."):
        with pytest.raises(ValueError):
            check_name(bad)


def test_local_files_roundtrip(tmp_path):
    f = LocalFiles(tmp_path)
    f.put("cases/3/1.jpg", JPEG, "image/jpeg")
    assert f.get("cases/3/1.jpg") == (JPEG, "image/jpeg")
    assert f.delete("cases/3/1.jpg") is True
    assert f.delete("cases/3/1.jpg") is False
    with pytest.raises(FileNotFoundError):
        f.get("cases/3/1.jpg")


def test_parse_service_account_accepts_json_or_base64():
    info = {"type": "service_account", "private_key": "k", "client_email": "a@b"}
    raw = json.dumps(info)
    assert parse_service_account(raw) == info
    assert parse_service_account(base64.b64encode(raw.encode()).decode()) == info
    with pytest.raises(ValueError):
        parse_service_account(json.dumps({"type": "authorized_user"}))


def test_gcs_request_shapes():
    seen = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append((req.method, str(req.url), req.headers.get("authorization"), req.headers.get("content-type"),
                     req.content))
        if req.method == "GET" and "missing" in str(req.url):
            return httpx.Response(404)
        if req.method == "GET":
            return httpx.Response(200, content=JPEG, headers={"content-type": "image/jpeg"})
        return httpx.Response(200 if req.method == "POST" else 204, json={} if req.method == "POST" else None)

    g = GcsFiles.__new__(GcsFiles)
    g.bucket, g.http = "b.firebasestorage.app", httpx.Client(transport=httpx.MockTransport(handler))
    g._headers = lambda: {"Authorization": "Bearer t"}
    g.put("cases/1/7.jpg", JPEG, "image/jpeg")
    assert g.get("cases/1/7.jpg") == (JPEG, "image/jpeg")
    assert g.delete("cases/1/7.jpg") is True
    with pytest.raises(FileNotFoundError):
        g.get("cases/1/missing.jpg")
    assert seen[0] == ("POST", "https://storage.googleapis.com/upload/storage/v1/b/b.firebasestorage.app/o"
                       "?uploadType=media&name=cases%2F1%2F7.jpg", "Bearer t", "image/jpeg", JPEG)
    assert seen[1][:2] == ("GET", "https://storage.googleapis.com/storage/v1/b/b.firebasestorage.app/o/"
                           "cases%2F1%2F7.jpg?alt=media")
    assert seen[2][:2] == ("DELETE", "https://storage.googleapis.com/storage/v1/b/b.firebasestorage.app/o/"
                           "cases%2F1%2F7.jpg")


def test_saver_skips_external_too_big_and_failed_download(tmp_path):
    files = LocalFiles(tmp_path)

    class Line:
        def __init__(self, result):
            self.result = result

        def content(self, mid):
            if isinstance(self.result, Exception):
                raise self.result
            return self.result

    assert line_content_saver(Line((JPEG, "image/jpeg")), files)(1, {"id": "5", "contentProvider": {"type": "external"}}) is None
    assert line_content_saver(Line((b"x" * 25_000_001, "image/jpeg")), files)(1, {"id": "5"}) is None
    assert line_content_saver(Line(OSError("網路錯誤")), files)(1, {"id": "5"}) is None
    assert line_content_saver(Line((JPEG, "image/jpeg")), files)(1, {"id": "5"}) == "cases/1/5.jpg"


# ---------------------------------------------------------------- 和舊系統比對：檔名、內容
@pytest.fixture(scope="module")
def old_saved(old_line_bot):
    """舊系統收到同樣事件時，crm_files/ 底下的檔名與內容（DATA_DIR 是暫存目錄）。"""
    lb = old_line_bot
    import crm_store as crm
    cfg = lb.Config()
    line = lb.Line(cfg)
    line._post = lambda path, body: {}
    line._call = lambda method, path, body=None: {}
    line.profile = lambda uid: {}
    contents = {e["message"]["id"]: c for e, c in EVENTS if c}
    line.content = lambda mid: contents[mid]
    app = lb.create_app(lb.Bot(cfg), line)

    class Now:
        def submit(self, fn, *a):
            fn(*a)
    app.state.pool = Now()
    from fastapi.testclient import TestClient
    client = TestClient(app)
    crm.save_settings({"bot_mode": "record_only"})
    body = json.dumps({"destination": "x", "events": [e for e, _ in EVENTS]}, ensure_ascii=False).encode()
    sig = base64.b64encode(hmac.new(cfg.secret.encode(), body, hashlib.sha256).digest()).decode()
    assert client.post("/callback", content=body, headers={"x-line-signature": sig}).status_code == 200
    with crm.db() as c:
        cid = c.execute("SELECT id FROM cases WHERE line_user_id=?", (UID,)).fetchone()["id"]
        rows = c.execute("SELECT kind, file_path FROM messages WHERE case_id=? AND direction='in' ORDER BY id",
                         (cid,)).fetchall()
    return [(r["kind"], r["file_path"] and r["file_path"].replace("\\", "/").split("/", 1)[1],
             r["file_path"] and (crm.FILES_DIR / r["file_path"]).read_bytes()) for r in rows]


@pytest.fixture
def new_bot(app_pool, tmp_path):
    with app_pool.connection() as c:
        reset(c)
        c.execute("INSERT INTO app.settings (key, value) VALUES ('bot_mode', '\"record_only\"')")
    line = LineClient(LineConfig("secret", "t", "", dry_run=True))
    contents = {e["message"]["id"]: c for e, c in EVENTS if c}
    line.content = lambda mid: contents[mid]
    files = LocalFiles(tmp_path)
    return Bot(Store(app_pool), CareDB(app_pool), line, save_content=line_content_saver(line, files)), files


def test_saved_files_match_old_system(old_saved, new_bot, app_pool):
    bot, files = new_bot
    for e, _ in EVENTS:
        bot.handle(e)
    with app_pool.connection() as c:
        cid = c.execute("SELECT id FROM app.cases WHERE line_user_id=%s", (UID,)).fetchone()["id"]
        rows = c.execute("SELECT kind, file_object FROM app.messages WHERE case_id=%s AND direction='in' ORDER BY id",
                         (cid,)).fetchall()
    new = [(r["kind"], r["file_object"] and r["file_object"].split("/", 2)[2],
            r["file_object"] and files.get(r["file_object"])[0]) for r in rows]
    assert new == old_saved
    assert [r["file_object"] for r in rows][:4] == [f"cases/{cid}/700001.jpg", f"cases/{cid}/700002.pdf",
                                                    f"cases/{cid}/700003.xlsx", f"cases/{cid}/700004.m4a"]
    assert files.get(f"cases/{cid}/700004.m4a")[1] == "audio/x-m4a"


def test_object_name_rules():
    assert object_name(3, {"id": "123"}, "image/png") == "cases/3/123.png"
    assert object_name(3, {"id": "123", "fileName": "a.TXT"}, "text/plain") == "cases/3/123.txt"
    assert object_name(3, {"id": "123"}, "") == "cases/3/123.bin"


# ---------------------------------------------------------------- 保存期限
def test_purge_old(app_pool, tmp_path):
    files = LocalFiles(tmp_path)
    now = datetime(2026, 11, 26, 3, 5, tzinfo=TZ)
    with app_pool.connection() as c:
        reset(c)
        c.execute("INSERT INTO app.settings (key, value) VALUES ('keep_files_days', '30'), ('keep_text_days', '365')")
        cid = c.execute("INSERT INTO app.cases (line_user_id) VALUES (%s) RETURNING id", (UID,)).fetchone()["id"]

        def msg(days, obj=None, text="x"):
            return c.execute("INSERT INTO app.messages (case_id, direction, kind, text, file_object, created_at) "
                             "VALUES (%s,'in',%s,%s,%s,%s) RETURNING id",
                             (cid, "image" if obj else "text", text, obj, now - timedelta(days=days))).fetchone()["id"]
        for name in ("cases/1/1.jpg", "cases/1/2.jpg", "cases/1/4.jpg"):
            files.put(name, JPEG, "image/jpeg")
        old_img = msg(31, "cases/1/1.jpg")
        new_img = msg(29, "cases/1/2.jpg")
        gone_img = msg(40, "cases/1/3.jpg")            # Storage 裡已經沒有：也算刪除成功
        ancient = msg(400, "cases/1/4.jpg")            # 超過文字保存期限：整則刪掉
        old_text, new_text = msg(366), msg(364)

    r = purge_old(app_pool, files, now)
    assert r == {"at": "2026-11-26 03:05", "files": 3, "messages": 2, "keep_files_days": 30, "keep_text_days": 365}
    with app_pool.connection() as c:
        left = {x["id"]: (x["file_object"], x["file_expired"]) for x in
                c.execute("SELECT id, file_object, file_expired FROM app.messages").fetchall()}
        assert left == {old_img: (None, True), new_img: ("cases/1/2.jpg", False), gone_img: (None, True),
                        new_text: (None, False)}
        assert ancient not in left and old_text not in left
        assert c.execute("SELECT value FROM app.job_state WHERE key='retention_last'").fetchone()["value"] == r
        assert c.execute("SELECT detail FROM app.audit WHERE action='retention'").fetchone()["detail"] == \
            "刪除圖片／檔案 3 個、訊息 2 則（保存 30／365 天）"
    with pytest.raises(FileNotFoundError):
        files.get("cases/1/1.jpg")
    assert files.get("cases/1/2.jpg")[0] == JPEG


def test_purge_keeps_closed_case_messages(app_pool, tmp_path):
    """結案個案（2026-11-28 使用者要求）：文字訊息永久保留；圖片／檔案仍照保存期限刪除。"""
    files = LocalFiles(tmp_path)
    now = datetime(2026, 11, 26, 3, 5, tzinfo=TZ)
    with app_pool.connection() as c:
        reset(c)
        c.execute("INSERT INTO app.settings (key, value) VALUES ('keep_files_days', '30'), ('keep_text_days', '365')")
        closed = c.execute("INSERT INTO app.cases (line_user_id, closed_at, close_reason) VALUES (%s, %s, 'death') RETURNING id",
                           (UID, now - timedelta(days=10))).fetchone()["id"]
        open_ = c.execute("INSERT INTO app.cases (line_user_id) VALUES (%s) RETURNING id", ("U" + "c" * 32,)).fetchone()["id"]
        files.put("cases/1/5.jpg", JPEG, "image/jpeg")

        def msg(cid, days, obj=None):
            return c.execute("INSERT INTO app.messages (case_id, direction, kind, text, file_object, created_at) "
                             "VALUES (%s,'in',%s,'x',%s,%s) RETURNING id",
                             (cid, "image" if obj else "text", obj, now - timedelta(days=days))).fetchone()["id"]
        kept_text = msg(closed, 400)
        kept_img = msg(closed, 400, "cases/1/5.jpg")
        gone_text = msg(open_, 400)
    r = purge_old(app_pool, files, now)
    assert (r["files"], r["messages"]) == (1, 1)
    with app_pool.connection() as c:
        left = {x["id"]: (x["file_object"], x["file_expired"]) for x in
                c.execute("SELECT id, file_object, file_expired FROM app.messages").fetchall()}
    assert left == {kept_text: (None, False), kept_img: (None, True)}
    assert gone_text not in left


def test_purge_keeps_rows_when_storage_delete_fails(app_pool):
    class Broken:
        def delete(self, name):
            raise httpx.ConnectError("down")

    now = datetime(2026, 11, 26, 3, 5, tzinfo=TZ)
    with app_pool.connection() as c:
        reset(c)
        cid = c.execute("INSERT INTO app.cases (line_user_id) VALUES (%s) RETURNING id", (UID,)).fetchone()["id"]
        mid = c.execute("INSERT INTO app.messages (case_id, direction, kind, file_object, created_at) "
                        "VALUES (%s,'in','image','cases/1/9.jpg',%s) RETURNING id",
                        (cid, now - timedelta(days=400))).fetchone()["id"]
    r = purge_old(app_pool, Broken(), now)
    assert (r["files"], r["files_failed"], r["messages"]) == (0, 1, 0)
    with app_pool.connection() as c:
        assert c.execute("SELECT file_object, file_expired FROM app.messages WHERE id=%s", (mid,)).fetchone() == \
            {"file_object": "cases/1/9.jpg", "file_expired": False}
