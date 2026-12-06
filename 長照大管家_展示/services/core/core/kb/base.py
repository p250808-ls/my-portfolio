"""知識庫介面與共用工具。"""
import re
from dataclasses import dataclass
from typing import Protocol


@dataclass(frozen=True)
class Passage:
    source: str      # 「文件名稱 第 N 頁」
    score: float
    text: str        # 已去掉【文件】【頁碼】標頭，保留【位置】


@dataclass(frozen=True)
class Hit:
    line: str        # 含關鍵字的那一行原文
    source: str


class KnowledgeBase(Protocol):
    def search(self, query: str, top_n: int, threshold: float, audiences: tuple[str, ...] | None = None,
               origins: tuple[str, ...] | None = None) -> list[Passage]:
        """語意檢索。audiences：只查哪些對象的文件（None＝全部；民眾使用的功能傳 ("public",)）；
        origins：只查哪些來源（None＝全部；見 pg.DOC_ORIGINS、LAW_ORIGINS）。"""

    def search_many(self, query: str, threshold: float, groups: list[tuple[int, tuple[str, ...] | None]],
                    audiences: tuple[str, ...] | None = None) -> list[list[Passage]]:
        """同一個問題查好幾組來源，groups＝[(top_n, origins), …]，回傳每組的結果（順序同 groups）。
        實作可以只算一次問題向量、各組同時查。"""

    def keyword(self, keywords: list[str], limit: int = 12, audiences: tuple[str, ...] | None = None) -> list[Hit]:
        """在原文中找同時含有所有關鍵字的行（台／臺視為相同）。"""

    def version(self) -> str:
        """知識庫版本（段數與最後匯入時間）；版本變了，法規查詢的舊快取就不再推薦。"""

    def probe(self) -> dict:
        """讀一筆真實資料（每日喚醒 Cron 用），回傳 {"id", "source", "chunks"}。"""


def strip_header(text: str) -> str:
    """去掉 chunk 開頭的【文件】【頁碼】（出處另外由 source 提供）；【位置】（章節）留給模型參考。
    行為同舊專案 kb_openai.strip_header。"""
    lines = text.splitlines()
    head = 0
    while head < len(lines) and lines[head].startswith(("【文件：", "【頁碼：", "【位置：")):
        head += 1
    keep = [ln for ln in lines[:head] if ln.startswith("【位置：")]
    return "\n".join(keep + lines[head:]).strip()


_WS = re.compile(r"\s+")


def normalize_keyword(text: str) -> str:
    """字串查詢的正規化：去空白、台→臺、轉小寫（同舊專案 KeywordIndex.norm）。"""
    return _WS.sub("", text).replace("台", "臺").lower()
