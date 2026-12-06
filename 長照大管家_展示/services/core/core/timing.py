"""各階段耗時（2026-11-29，量測法規查詢的時間花在哪，見 docs/16）。

用法：
    with timing.track() as t:          # 一次請求開始
        with timing.stage("改寫"):      # 任何地方（含更深層的函式）都可以記一段
            ...
    log.info("耗時 %s", t.summary())

- 沒有 track() 時 stage() 什麼都不做（測試、cron 不受影響）。
- 只記階段名稱、次數、毫秒數，不記問題或答案內容（CLAUDE.md：log 不記訊息內容）。
- 用 contextvars：同一個請求裡的執行緒要用 run_in_context() 包起來才會記到同一個計時器。
  平行執行的階段時間會重疊，所以各階段加總可能大於「合計」。
"""
import contextvars
import threading
import time
from contextlib import contextmanager

_current: contextvars.ContextVar["Timer | None"] = contextvars.ContextVar("timing", default=None)


class Timer:
    def __init__(self):
        self.t0 = time.perf_counter()
        self.stages: dict[str, list[float]] = {}     # 名稱 → [次數, 總毫秒]
        self._lock = threading.Lock()

    def add(self, name: str, ms: float) -> None:
        with self._lock:
            s = self.stages.setdefault(name, [0, 0.0])
            s[0] += 1
            s[1] += ms

    def total_ms(self) -> int:
        return round((time.perf_counter() - self.t0) * 1000)

    def summary(self) -> str:
        """例：合計 5321ms｜改寫 812ms、模型 2 次 3920ms、知識庫.向量查詢 4 次 210ms"""
        parts = [f"{k} {round(v[1])}ms" if v[0] == 1 else f"{k} {v[0]} 次 {round(v[1])}ms"
                 for k, v in self.stages.items()]
        return f"合計 {self.total_ms()}ms｜" + "、".join(parts)


@contextmanager
def track():
    t = Timer()
    token = _current.set(t)
    try:
        yield t
    finally:
        _current.reset(token)


@contextmanager
def stage(name: str):
    t = _current.get()
    if t is None:
        yield
        return
    t0 = time.perf_counter()
    try:
        yield
    finally:
        t.add(name, (time.perf_counter() - t0) * 1000)


def since(name: str, t0: float) -> None:
    """記一段從 t0（time.perf_counter()）到現在的時間；不方便用 with stage() 包起來時用。"""
    t = _current.get()
    if t is not None:
        t.add(name, (time.perf_counter() - t0) * 1000)


def run_in_context(fn):
    """包住要丟給執行緒池的函式：每次呼叫都在呼叫當下的 context 副本裡執行（計時器跟著過去）。"""
    ctx = contextvars.copy_context()

    def wrapped(*a, **kw):
        return ctx.copy().run(fn, *a, **kw)
    return wrapped
