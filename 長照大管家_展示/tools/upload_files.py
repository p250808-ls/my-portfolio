r"""把舊系統的個案圖片／檔案（crm_files/ 的本機副本）上傳到 Firebase Storage，成功後回寫 app.messages.file_object。

清單由 migrate_sqlite.py --files-manifest 產生。存放程式和 core 共用（services/core/core/files.py）。
可重複執行：已經有 file_object 的訊息會略過；找不到本機檔案的列出來，不中斷。

    uv run --directory tools python upload_files.py --manifest <暫存>\files.json --files-dir <暫存>\crm_files --dry-run
    uv run --directory tools python upload_files.py --manifest <暫存>\files.json --files-dir <暫存>\crm_files

需要 DATABASE_URL、STORAGE_BUCKET、GCS_SERVICE_ACCOUNT_JSON（或測試用 --local-target 資料夾）。
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import os
import sys
from pathlib import Path

import psycopg

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "services" / "core"))
from core.files import FileStore, GcsFiles, LocalFiles, check_name, parse_service_account  # noqa: E402

from migrate_sqlite import load_dotenv, masked  # noqa: E402

CTYPE = {".jpg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".mp4": "video/mp4", ".m4a": "audio/x-m4a",
         ".pdf": "application/pdf"}


def content_type(name: str) -> str:
    ext = Path(name).suffix.lower()
    return CTYPE.get(ext) or mimetypes.guess_type(name)[0] or "application/octet-stream"


def upload(conn: psycopg.Connection, store: FileStore | None, manifest: list[dict], files_dir: Path) -> dict:
    """store=None 是試跑：只檢查檔案在不在、會傳哪些。"""
    out = {"uploaded": 0, "skipped": 0, "missing": [], "would_upload": 0, "bytes": 0}
    for f in manifest:
        obj = check_name(f["object"])
        row = conn.execute("SELECT case_id, file_object, file_expired FROM app.messages WHERE id=%s",
                           (f["message_id"],)).fetchone()
        if not row or row[0] != f["case_id"]:
            raise SystemExit(f"訊息 {f['message_id']} 不在資料庫或個案不符：請先用同一份快照執行 migrate_sqlite.py")
        if row[1] or row[2]:
            out["skipped"] += 1
            continue
        local = files_dir / str(f["old_path"]).replace("\\", "/")
        if files_dir.resolve() not in local.resolve().parents or not local.is_file():
            out["missing"].append(f["old_path"])
            continue
        data = local.read_bytes()
        out["bytes"] += len(data)
        if store is None:
            out["would_upload"] += 1
            continue
        store.put(obj, data, content_type(obj))
        conn.execute("UPDATE app.messages SET file_object=%s WHERE id=%s AND file_object IS NULL", (obj, f["message_id"]))
        conn.commit()                                   # 一個檔一個交易：中途失敗，已傳的不必重傳
        out["uploaded"] += 1
    return out


def main() -> int:
    load_dotenv()
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--manifest", required=True, type=Path)
    ap.add_argument("--files-dir", required=True, type=Path, help="舊系統 crm_files/ 的本機副本")
    ap.add_argument("--dsn", default=os.getenv("DATABASE_URL"))
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--local-target", type=Path, help="測試用：上傳到本機資料夾而不是 Storage")
    a = ap.parse_args()
    for p in (a.manifest, a.files_dir, a.local_target):
        if p and ROOT in p.resolve().parents:
            raise SystemExit(f"{p} 在新專案資料夾裡；個資檔案請放在專案以外的暫存資料夾")
    manifest = json.loads(a.manifest.read_text(encoding="utf-8"))
    store: FileStore | None = None
    if not a.dry_run:
        if a.local_target:
            store = LocalFiles(a.local_target)
        else:
            bucket, sa = os.getenv("STORAGE_BUCKET", ""), os.getenv("GCS_SERVICE_ACCOUNT_JSON", "")
            if not (bucket and sa):
                raise SystemExit("沒有 STORAGE_BUCKET／GCS_SERVICE_ACCOUNT_JSON")
            store = GcsFiles(bucket, parse_service_account(sa))
    print(f"目標資料庫：{masked(a.dsn)}；清單 {len(manifest)} 個檔案{'（試跑）' if a.dry_run else ''}")
    with psycopg.connect(a.dsn) as conn:
        r = upload(conn, store, manifest, a.files_dir)
    print(json.dumps({**r, "missing": len(r["missing"])}, ensure_ascii=False))
    for m in r["missing"][:20]:
        print(f"  找不到本機檔案：{m}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
