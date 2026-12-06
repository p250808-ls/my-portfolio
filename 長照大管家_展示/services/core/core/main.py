"""core 服務（FastAPI）。只在 Railway 內網提供服務；所有 /internal/* 都要 X-Internal-Token。

    uv run uvicorn core.main:app --port 8000

路由依領域分在 core/routers/（docs/15 C2）；共用狀態與相依在 core/deps.py。
"""
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI

from .config import Settings
from .deps import build, state  # noqa: F401  （測試與比對腳本用 main.state、main.build）
from .routers import admin, appts, files, law, liff, line, ops, roster

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    build(Settings.from_env())
    yield
    for p in (state.app_pool, state.kb_pool):
        if p:
            p.close()


app = FastAPI(title="daguanjia-core", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
for r in (ops, law, line, liff, appts, admin, files, roster):
    app.include_router(r.router)
