"""法規查詢的文字處理（移植自舊專案 line_bot.py，邏輯不變）。"""
import json
import re

from ..care import IDENTITY
from .prompts import LAW_TYPE_WORDS


def cited_sources(text: str, sources: list) -> list:
    """法規查詢頁的「出處」：只列答案裡真的引用到的文件（比對文件名稱前 12 字，忽略空白標點）；
    一筆都對不上時列相關度最高的 3 筆。"""
    squash = lambda s: re.sub(r"[\s（）()「」『』，、：:；;。.．\-－_｜|]", "", s)  # noqa: E731
    body = squash(text)
    out = []
    for s in sorted(sources, key=lambda x: -x.get("score", 0)):
        title = re.sub(r"\s*第\s*[\d\-–～、,，\s]+頁\s*$", "", s["source"])
        if squash(title)[:12] and squash(title)[:12] in body:
            out.append(s)
    return out or sorted(sources, key=lambda x: -x.get("score", 0))[:3]


# 新系統新增（2026-11-29，見 docs/16「法規查詢回答調整」）：回答不寫出處，出處改列在答案下方的「參考資料」。
# 模型有時仍會在句尾加（文件名稱 第 N 頁）或最後一行「參考資料：…」，回答後由程式拿掉。
_IN = r"(?:[^（）()\n]|[（(][^（）()\n]{1,6}[）)])"           # 出處裡可能有短的內層括號，例如「服務中心(A)」
_CITE = re.compile(rf"[（(]{_IN}*?(第\s*[\d０-９、，,～~\-－–至\s]+\s*[頁條點]|[字號]第?\s*\d+\s*號|函){_IN}*?[）)]")


def strip_citations(text: str) -> str:
    """拿掉答案裡的出處括號與「參考資料：」「出處：」開頭的行；其他文字不動。"""
    text = _CITE.sub("", text)
    text = re.sub(r"^\s*(參考資料|出處|資料來源)\s*[:：].*$", "", text, flags=re.M)
    text = re.sub(r"[ \t]+([。，；、！？])", r"\1", text)
    text = re.sub(r"[ \t]+$", "", text, flags=re.M)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def law_codes(text: str) -> set:
    """服務代碼（GA05、BA13…）。改寫時有時會補上代碼、有時不會，所以只在兩邊都有寫而且不同時才算不同。"""
    return set(re.findall(r"(?<![A-Z])[A-G][A-Z]\d{2}(?!\d)", text.upper()))


def law_keys(text: str) -> str:
    """比對用的關鍵詞：服務類型、年度、等級。關鍵詞不同就不算相似（例如居家喘息 vs 住宿式喘息）。"""
    keys = {w for w in LAW_TYPE_WORDS if w in text}
    keys |= {f"{y}年" for y in re.findall(r"(1[01]\d)\s*年", text)}
    keys |= {f"第{g}級" for g in re.findall(r"第\s*([2-8])\s*級", text)}
    return json.dumps(sorted(keys), ensure_ascii=False)


def cosine(a, b) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = sum(x * x for x in a) ** 0.5
    nb = sum(y * y for y in b) ** 0.5
    return dot / (na * nb) if na and nb else 0.0


def describe_profile(p: dict) -> str:
    if not p:
        return "無"
    parts = []
    if p.get("county"):
        parts.append(f"居住地 {p['county']}{p.get('district') or ''}")
    if p.get("level"):
        parts.append(f"長照需要等級第 {p['level']} 級")
    if p.get("identity"):
        parts.append(f"身分別 {IDENTITY.get(p['identity'], p['identity'])}")
    return "、".join(parts) or "無"


def to_plain(text: str) -> str:
    """LINE 不顯示 Markdown：移除粗體、標題、程式碼區塊，條列改成「・」。"""
    text = re.sub(r"```.*?```", lambda m: m.group(0).strip("`"), text, flags=re.S)
    text = re.sub(r"\*\*(.+?)\*\*|__(.+?)__", lambda m: m.group(1) or m.group(2), text)
    text = re.sub(r"^\s{0,3}#{1,6}\s*", "", text, flags=re.M)
    text = re.sub(r"^\s*[-*]\s+", "・", text, flags=re.M)
    text = re.sub(r"\[([^\]]+)\]\((https?://[^)]+)\)", r"\1 \2", text)
    text = re.sub(r"[ \t]+$", "", text, flags=re.M)
    return re.sub(r"\n{3,}", "\n\n", text).strip()
