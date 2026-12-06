/** 個案計畫的 HTML 清理：移植自舊專案 crm_store.py 的 `_Clean`／`clean_html`，輸出要和舊系統逐字相同。
 *
 * 舊系統用 Python 內建的 html.parser.HTMLParser（convert_charrefs=True）切標籤，它對寫壞的 HTML 有自己的處理方式，
 * 現成的 JS 解析器（htmlparser2、parse5）在邊界情況會切得不一樣。所以這裡直接照 CPython 3.12.13 的
 * Lib/html/parser.py 移植切標籤的部分（只移植 convert_charrefs=True 用得到的分支），實體表由 tools/gen/html_entities.py 從 Python 匯出。
 * 新舊比對見 eval/compare_plans.py（手寫案例＋快照內文＋隨機產生的 HTML）。
 *
 * 這是安全防線：計畫內容會用 innerHTML 顯示在其他人的瀏覽器，只能留下白名單內的標籤、不留任何屬性（span 只留字級 class）。 */
import { HTML5, INVALID_CHARREFS, INVALID_CODEPOINTS } from "./entities.js";

// ---------------- Python 字串工具 ----------------
/** Python str.isspace() 的字元（JS 的 trim 範圍不同：不含 \x1c-\x1f、\x85，卻多了 ﻿）。 */
const PY_WS = "\t\n\x0b\x0c\r\x1c\x1d\x1e\x1f \x85\xa0                　";
export function pyStrip(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && PY_WS.includes(s[a]!)) a++;
  while (b > a && PY_WS.includes(s[b - 1]!)) b--;
  return s.slice(a, b);
}

/** html.unescape（HTML5 規則：命名實體找最長前綴、無效的數字參照換成指定字元或拿掉）。 */
const CHARREF = /&(#[0-9]+;?|#[xX][0-9a-fA-F]+;?|[^\t\n\f <&#;]{1,32};?)/gu;
export function unescape(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(CHARREF, (_m, g: string) => {
    if (g[0] === "#") {
      const num = g[1] === "x" || g[1] === "X" ? parseInt(g.slice(2).replace(/;$/, ""), 16) : parseInt(g.slice(1).replace(/;$/, ""), 10);
      const key = String(num);
      if (Number.isSafeInteger(num) && Object.hasOwn(INVALID_CHARREFS, key)) return INVALID_CHARREFS[key]!;
      if ((num >= 0xd800 && num <= 0xdfff) || num > 0x10ffff) return "�";
      if (INVALID_CODEPOINTS.has(num)) return "";
      return String.fromCodePoint(num);
    }
    if (Object.hasOwn(HTML5, g)) return HTML5[g]!;
    const cp = Array.from(g); // Python 以字元（code point）切
    for (let x = cp.length - 1; x > 1; x--) {
      const k = cp.slice(0, x).join("");
      if (Object.hasOwn(HTML5, k)) return HTML5[k]! + cp.slice(x).join("");
    }
    return "&" + g;
  });
}

/** html.escape(s, quote=False) */
const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// ---------------- html.parser.HTMLParser（convert_charrefs=True）----------------
const STARTTAGOPEN = /<[a-zA-Z]/y;
const ENDTAGOPEN = /<\/[a-zA-Z]/y;
const COMMENTCLOSE = /--!?>/g;
const COMMENTABRUPTCLOSE = /-?>/y;
const TAGFIND = /([a-zA-Z][^\t\n\r\f />]*)(?:[\t\n\r\f ]|\/(?!>))*/y;
const ATTRFIND =
  /((?<=['"\t\n\r\f /])[^\t\n\r\f />][^\t\n\r\f /=>]*)([\t\n\r\f ]*=[\t\n\r\f ]*('[^']*'|"[^"]*"|(?!['"])[^>\t\n\r\f ]*))?(?:[\t\n\r\f ]|\/(?!>))*/y;
const LOCATETAGEND =
  /[a-zA-Z][^\t\n\r\f />]*[\t\n\r\f /]*(?:(?<=['"\t\n\r\f /])[^\t\n\r\f />][^\t\n\r\f /=>]*(?:[\t\n\r\f ]*=[\t\n\r\f ]*(?:'[^']*'|"[^"]*"|(?!['"])[^>\t\n\r\f ]*))?[\t\n\r\f /]*)*>?/y;
const CDATA_CONTENT = new Set(["script", "style", "xmp", "iframe", "noembed", "noframes"]);
const RCDATA_CONTENT = new Set(["textarea", "title"]);
const AMP_TAIL = /[\t\n\r\f ;]/;

function at(re: RegExp, s: string, pos: number): RegExpExecArray | null {
  re.lastIndex = pos;
  return re.exec(s);
}
const endOf = (m: RegExpExecArray) => m.index + m[0].length;

type Attrs = [string, string | null][];

abstract class HTMLParser {
  private raw = "";
  private cdataElem: string | null = null;
  private escapable = true;
  private interesting: RegExp | null = null; // 只在 cdata 模式用

  protected abstract handleStarttag(tag: string, attrs: Attrs): void;
  protected abstract handleStartendtag(tag: string, attrs: Attrs): void;
  protected abstract handleEndtag(tag: string): void;
  protected abstract handleData(data: string): void;

  feed(data: string): void {
    this.raw += data;
    this.goahead(false);
  }
  close(): void {
    this.goahead(true);
  }

  private setCdataMode(elem: string, escapable: boolean) {
    this.cdataElem = elem;
    this.escapable = escapable;
    this.interesting = elem === "plaintext" ? null : new RegExp(`</${elem}(?=[\\t\\n\\r\\f />])`, "gi");
  }
  private clearCdataMode() {
    this.cdataElem = null;
    this.escapable = true;
    this.interesting = null;
  }

  private goahead(end: boolean) {
    const raw = this.raw;
    let i = 0;
    const n = raw.length;
    while (i < n) {
      let j: number;
      if (!this.cdataElem) {
        j = raw.indexOf("<", i);
        if (j < 0) {
          // 後面可能還有被切一半的字元參照：先等（end 時由迴圈外處理）
          const last = raw.lastIndexOf("&");
          const amppos = last >= Math.max(i, n - 34) ? last : -1;
          if (amppos >= 0 && !AMP_TAIL.test(raw.slice(amppos))) break;
          j = n;
        }
      } else if (this.interesting === null) {
        j = n; // plaintext：\Z
      } else {
        const m = at(this.interesting, raw, i);
        if (!m) break;
        j = m.index;
      }
      if (i < j) this.handleData(this.escapable ? unescape(raw.slice(i, j)) : raw.slice(i, j));
      i = j;
      if (i === n) break;
      // 走到這裡 raw[i] 一定是 "<"（convert_charrefs=True 時不會停在 &）
      let k: number;
      if (at(STARTTAGOPEN, raw, i)) k = this.parseStarttag(i);
      else if (raw.startsWith("</", i)) k = this.parseEndtag(i);
      else if (raw.startsWith("<!--", i)) k = this.parseComment(i);
      else if (raw.startsWith("<?", i)) k = this.parsePi(i);
      else if (raw.startsWith("<!", i)) k = this.parseHtmlDeclaration(i);
      else if (i + 1 < n || end) {
        this.handleData("<");
        k = i + 1;
      } else break;
      if (k < 0) {
        if (!end) break;
        // 沒有結尾的標籤、註解、宣告：都丟掉；只有剩下單獨的 "</" 當文字
        if (!at(STARTTAGOPEN, raw, i) && raw.startsWith("</", i) && i + 2 === n) this.handleData("</");
        k = n;
      }
      i = k;
    }
    if (end && i < n) {
      this.handleData(this.escapable ? unescape(raw.slice(i, n)) : raw.slice(i, n));
      i = n;
    }
    this.raw = raw.slice(i);
  }

  private parseHtmlDeclaration(i: number): number {
    const raw = this.raw;
    if (raw.startsWith("<!--", i)) return this.parseComment(i);
    if (raw.startsWith("<![CDATA[", i)) {
      const j = raw.indexOf("]]>", i + 9);
      return j < 0 ? -1 : j + 3;
    }
    if (raw.slice(i, i + 9).toLowerCase() === "<!doctype") {
      const gt = raw.indexOf(">", i + 9);
      return gt < 0 ? -1 : gt + 1;
    }
    if (raw.startsWith("<![", i)) {
      const j = raw.indexOf(">", i + 3);
      return j < 0 ? -1 : j + 1;
    }
    return this.parseBogusComment(i);
  }
  private parseComment(i: number): number {
    const m = at(COMMENTCLOSE, this.raw, i + 4) ?? at(COMMENTABRUPTCLOSE, this.raw, i + 4);
    return m ? endOf(m) : -1;
  }
  private parseBogusComment(i: number): number {
    const pos = this.raw.indexOf(">", i + 2);
    return pos < 0 ? -1 : pos + 1;
  }
  private parsePi(i: number): number {
    const j = this.raw.indexOf(">", i + 2);
    return j < 0 ? -1 : j + 1;
  }

  private parseStarttag(i: number): number {
    const raw = this.raw;
    const loc = at(LOCATETAGEND, raw, i + 1)!;
    const endpos = endOf(loc);
    if (raw[endpos - 1] !== ">") return -1;
    const tm = at(TAGFIND, raw, i + 1)!;
    let k = endOf(tm);
    const tag = tm[1]!.toLowerCase();
    const attrs: Attrs = [];
    while (k < endpos) {
      const m = at(ATTRFIND, raw, k);
      if (!m) break;
      const name = m[1]!;
      let value: string | null = m[3] ?? null;
      if (!m[2]) value = null;
      else if (value !== null && value.length >= 1 && ((value[0] === "'" && value.at(-1) === "'") || (value[0] === '"' && value.at(-1) === '"')))
        value = value.slice(1, -1);
      if (value) value = unescape(value);
      attrs.push([name.toLowerCase(), value]);
      k = endOf(m);
    }
    const tail = pyStrip(raw.slice(k, endpos));
    if (tail !== ">" && tail !== "/>") {
      this.handleData(raw.slice(i, endpos));
      return endpos;
    }
    if (tail.endsWith("/>")) this.handleStartendtag(tag, attrs);
    else {
      this.handleStarttag(tag, attrs);
      if (CDATA_CONTENT.has(tag) || tag === "plaintext") this.setCdataMode(tag, false);
      else if (RCDATA_CONTENT.has(tag)) this.setCdataMode(tag, true);
    }
    return endpos;
  }

  private parseEndtag(i: number): number {
    const raw = this.raw;
    if (raw.indexOf(">", i + 2) < 0) return -1;
    if (!at(ENDTAGOPEN, raw, i)) {
      if (raw[i + 2] === ">") return i + 3; // </> 忽略
      return this.parseBogusComment(i);
    }
    const loc = at(LOCATETAGEND, raw, i + 2)!;
    const j = endOf(loc);
    if (raw[j - 1] !== ">") return -1;
    const tag = at(TAGFIND, raw, i + 2)![1]!.toLowerCase();
    this.handleEndtag(tag);
    this.clearCdataMode();
    return j;
  }
}

// ---------------- 舊系統的 _Clean ----------------
const ALLOWED = new Set(["p", "div", "br", "b", "strong", "i", "em", "u", "s", "h2", "h3", "ul", "ol", "li", "blockquote", "hr", "span"]);
export const FONT_CLASSES = new Set(["fs-s", "fs-l", "fs-xl", "fs-xxl"]); // 字級（工具列「字級」），span 只保留這幾種 class
const VOID = new Set(["br", "hr"]);
const DROP = new Set(["script", "style", "iframe", "object", "embed", "template", "noscript", "svg", "math", "head", "title"]);
const RENAME: Record<string, string> = { h1: "h2", h4: "h3", h5: "h3", h6: "h3", strike: "s", del: "s" };
const rename = (t: string) => (Object.hasOwn(RENAME, t) ? RENAME[t]! : t);

class Clean extends HTMLParser {
  private out: string[] = [];
  private stack: string[] = [];
  private skip = 0;

  protected handleStarttag(t: string, attrs: Attrs) {
    const tag = rename(t);
    if (DROP.has(tag)) {
      this.skip += 1;
      return;
    }
    if (this.skip || !ALLOWED.has(tag)) return;
    if ((tag === "li" || tag === "p") && this.stack.at(-1) === tag) this.out.push(`</${this.stack.pop()}>`); // <li>a<li>b：前一個自動結束
    if (tag === "span") {
      let cls: string | null = null;
      for (const [k, v] of attrs) if (k === "class") cls = v; // dict(attrs)：同名屬性以最後一個為準
      const c = pyStrip(cls ?? "");
      this.out.push(FONT_CLASSES.has(c) ? `<span class="${c}">` : "<span>");
      this.stack.push(tag);
      return;
    }
    this.out.push(`<${tag}>`);
    if (!VOID.has(tag)) this.stack.push(tag);
  }
  protected handleStartendtag(t: string) {
    const tag = rename(t);
    if (!this.skip && VOID.has(tag)) this.out.push(`<${tag}>`);
  }
  protected handleEndtag(t: string) {
    const tag = rename(t);
    if (DROP.has(tag)) {
      this.skip = Math.max(0, this.skip - 1);
      return;
    }
    if (this.skip || !this.stack.includes(tag)) return;
    while (this.stack.length) {
      // 補齊沒關閉的標籤，保持結構正確
      const x = this.stack.pop()!;
      this.out.push(`</${x}>`);
      if (x === tag) break;
    }
  }
  protected handleData(data: string) {
    if (!this.skip) this.out.push(esc(data));
  }
  result(): string {
    this.close();
    return this.out.join("") + [...this.stack].reverse().map((t) => `</${t}>`).join("");
  }
}

/** 舊系統的 str(html or "")：JSON 送來的非字串值照 Python 的寫法轉成字串。 */
export function pyText(v: unknown): string {
  if (typeof v === "string") return v;
  if (!v) return ""; // None、False、0、空字串
  if (v === true) return "True";
  if (typeof v === "number") return String(v);
  return JSON.stringify(v);
}

export function cleanHtml(html: unknown): string {
  const p = new Clean();
  p.feed(pyText(html));
  return p.result();
}
