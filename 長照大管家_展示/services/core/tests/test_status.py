"""管理頁「系統服務狀態」（2026-11-29，取代重啟服務）：要內部金鑰；沒有設定的項目回 ok=None，不往外丟錯誤。"""
from dataclasses import replace
from types import SimpleNamespace

from fastapi.testclient import TestClient

from core import main
from core.config import Settings


def test_status_requires_token_and_reports_each_service(monkeypatch):
    s = replace(Settings.from_env(), internal_token="tok", database_url="", supabase_db_url="")
    monkeypatch.setattr(main.state, "settings", s, raising=False)
    monkeypatch.setattr(main.state, "app_pool", None, raising=False)
    monkeypatch.setattr(main.state, "kb_pool", None, raising=False)
    monkeypatch.setattr(main.state, "line", None, raising=False)
    client = TestClient(main.app)
    assert client.get("/internal/status").status_code == 404                      # 沒有內部金鑰
    r = client.get("/internal/status", headers={"x-internal-token": "tok"}).json()
    assert r["app_db"]["ok"] is False and r["app_db"]["error"] == "未設定" and "ms" in r["app_db"]
    assert r["kb_db"]["ok"] is False
    assert r["line"] == {"ok": None, "error": "沒有設定 LINE", "ms": r["line"]["ms"]}
    assert r["uptime_s"] >= 0

    def boom(method, path):
        raise RuntimeError("401")
    line = SimpleNamespace(cfg=SimpleNamespace(dry_run=False), _call=boom)
    monkeypatch.setattr(main.state, "line", line, raising=False)
    assert client.get("/internal/status", headers={"x-internal-token": "tok"}).json()["line"]["ok"] is False
    line._call = lambda method, path: {"totalUsage": 11}
    assert client.get("/internal/status", headers={"x-internal-token": "tok"}).json()["line"]["used"] == 11
    line.cfg.dry_run = True
    assert client.get("/internal/status", headers={"x-internal-token": "tok"}).json()["line"]["ok"] is None
