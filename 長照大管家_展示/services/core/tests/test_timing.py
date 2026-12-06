"""各階段耗時（core/timing.py）：沒有 track() 時不做事、巢狀函式與執行緒池都記到同一個計時器、摘要格式。"""
import time
from concurrent.futures import ThreadPoolExecutor

from core import timing


def work(name: str):
    with timing.stage(name):
        time.sleep(0.01)
    return name


def test_stage_without_track_is_noop():
    assert work("x") == "x"
    timing.since("y", time.perf_counter())


def test_track_collects_stages_and_threads():
    with timing.track() as t:
        work("改寫")
        t0 = time.perf_counter()
        work("回答模型")
        work("回答模型")
        timing.since("相似問題比對", t0)
        with ThreadPoolExecutor(max_workers=2) as pool:
            assert list(pool.map(timing.run_in_context(work), ["知識庫.向量查詢"] * 4)) == ["知識庫.向量查詢"] * 4
    assert {k: v[0] for k, v in t.stages.items()} == {"改寫": 1, "回答模型": 2, "相似問題比對": 1, "知識庫.向量查詢": 4}
    assert all(v[1] >= 9 for v in t.stages.values())
    s = t.summary()
    assert s.startswith("合計 ") and "改寫 " in s and "回答模型 2 次 " in s and "知識庫.向量查詢 4 次 " in s
    # 離開 track() 後不再記錄
    work("之後")
    assert "之後" not in t.stages
