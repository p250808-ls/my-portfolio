# core（Python／FastAPI），只在 Railway 內網提供服務。建置時的工作目錄是專案根目錄。
FROM python:3.12-slim
COPY --from=ghcr.io/astral-sh/uv:0.13.7 /uv /bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends tzdata && rm -rf /var/lib/apt/lists/*
ENV TZ=Asia/Taipei PYTHONUNBUFFERED=1 UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy
WORKDIR /app
COPY services/core/pyproject.toml services/core/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY services/core/core ./core
COPY shared ./shared
RUN useradd --create-home app
USER app
# 同時接 IPv4（Railway 健康檢查）與 IPv6（Railway 內網）；uvicorn --host :: 只收 IPv6，見 core/serve.py
CMD ["/app/.venv/bin/python", "-m", "core.serve"]
