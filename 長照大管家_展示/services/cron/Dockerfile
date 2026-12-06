# cron（Python）：Railway Cron 依排程啟動，跑完就結束。建置時的工作目錄是專案根目錄。
FROM python:3.12-slim
COPY --from=ghcr.io/astral-sh/uv:0.13.7 /uv /bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends tzdata && rm -rf /var/lib/apt/lists/*
ENV TZ=Asia/Taipei PYTHONUNBUFFERED=1 UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy
WORKDIR /app
COPY services/cron/pyproject.toml services/cron/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY services/cron/cron ./cron
# 每週法規同步（cron/kb_laws_sync.py）要用的匯入工具與範圍設定（docs/16）
COPY tools/kb_laws.py tools/kb_import.py tools/kb_sync.py tools/kb_tycg_laws.py ./tools/
COPY shared/kb_scope.json ./shared/
RUN useradd --create-home app
USER app
# 預設跑每日工作；reminders 服務在 Railway 用 startCommand 改成 python -m cron.reminders
CMD ["/app/.venv/bin/python", "-m", "cron.daily"]
