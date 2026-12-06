"""設定：一律從環境變數讀（Railway Variables；本機用 `npm run local:core` 由 Railway development 環境注入；仍相容專案根目錄的 .env）。"""
import os
from dataclasses import dataclass
from pathlib import Path

def _find_dotenv() -> Path | None:
    """本機開發：從這個檔案往上找專案根目錄的 .env。雲端（Railway）沒有 .env，變數由平台提供。"""
    for d in Path(__file__).resolve().parents:
        if (d / ".env").is_file():
            return d / ".env"
    return None


def load_dotenv(path: Path | None = None) -> None:
    """讀簡單的 KEY=VALUE（不覆蓋已存在的環境變數）；沒有 .env 就略過。"""
    path = path or _find_dotenv()
    if path is None or not path.is_file():
        return
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


@dataclass(frozen=True)
class Settings:
    database_url: str
    supabase_db_url: str
    internal_token: str
    openai_model: str
    reasoning_effort: str
    embed_model: str          # 知識庫檢索用（決定查 kb.chunks 的哪一欄）
    law_embed_model: str      # 法規查詢相似問題快取用（同舊系統 text-embedding-3-small）
    kb_hybrid: bool           # 檢索是否加上關鍵字（語意＋關鍵字合併）
    kb_top_n: int
    kb_threshold: float
    law_sim: float
    default_county: str
    default_district: str
    liff_id: str
    line_secret: str
    line_token: str
    line_dry_run: bool
    reminders_enabled: bool   # 訪談提醒：1 才送（新舊並行期間舊系統還在送，先關著）
    storage_bucket: str       # 個案檔案：Firebase Storage bucket（例如 your-firebase-project.firebasestorage.app）
    gcs_service_account: str  # 服務帳戶金鑰 JSON（或其 base64）
    local_files_dir: str      # 本機開發：沒有 Storage 時存在這個資料夾
    id_secret_key: str = ""   # 身分證字號加密與比對用的金鑰（base64 的 32 bytes；照管名冊，見 core/roster.py）

    @classmethod
    def from_env(cls) -> "Settings":
        load_dotenv()
        e = os.environ.get
        return cls(
            database_url=e("DATABASE_URL", ""),
            supabase_db_url=e("SUPABASE_DB_URL", ""),
            internal_token=e("INTERNAL_TOKEN", ""),
            openai_model=e("BOT_MODEL") or e("OPENAI_MODEL") or "gpt-4.1-mini",
            reasoning_effort=e("BOT_REASONING_EFFORT", "low"),
            embed_model=e("KB_EMBED_MODEL", "text-embedding-3-small"),
            law_embed_model=e("LAW_EMBED_MODEL", "text-embedding-3-small"),
            kb_hybrid=e("KB_HYBRID", "1") != "0",
            kb_top_n=int(e("KB_TOP_N", "8")),
            kb_threshold=float(e("KB_THRESHOLD", "0.25")),
            law_sim=float(e("LAW_SIM", "0.86")),
            default_county=e("BOT_DEFAULT_COUNTY", "").replace("台", "臺"),
            default_district=e("BOT_DEFAULT_DISTRICT", ""),
            liff_id=e("LIFF_ID", ""),
            line_secret=e("LINE_CHANNEL_SECRET", ""),
            line_token=e("LINE_CHANNEL_ACCESS_TOKEN", ""),
            line_dry_run=e("LINE_DRY_RUN", "") == "1",
            reminders_enabled=e("REMINDERS_ENABLED", "") == "1",
            storage_bucket=e("STORAGE_BUCKET", ""),
            gcs_service_account=e("GCS_SERVICE_ACCOUNT_JSON", ""),
            local_files_dir=e("LOCAL_FILES_DIR", ""),
            id_secret_key=e("ID_SECRET_KEY", ""),
        )
