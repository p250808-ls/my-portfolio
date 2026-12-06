"""知識庫存取層：法規查詢只依賴 KnowledgeBase 介面，不直接碰向量庫。"""
from .base import Hit, KnowledgeBase, Passage, normalize_keyword, strip_header

__all__ = ["Hit", "KnowledgeBase", "Passage", "normalize_keyword", "strip_header"]
