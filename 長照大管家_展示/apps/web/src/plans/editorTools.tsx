/** 個案計畫編輯器的格式工具（docs/15 C3 從 PlansPage 拆出）：粗體、段落樣式、字級，以及比照 Word 的條列／編號鍵盤行為。
 *  內文 div 由瀏覽器的 contenteditable＋execCommand 編輯（docs/11 決定 1），這裡只操作 DOM，不經過 React state。 */
import { useCallback, useEffect, useState, type KeyboardEvent as RKeyboardEvent, type RefObject } from "react";
import { BLOCKS, CMDS, FONTS } from "./planParts";

export interface ToolState {
  on: Set<string>;
  block: string;
  font: string;
}

/** edited：內文改了之後要呼叫（存草稿、排程存檔）；toast：提示訊息。 */
export function useEditorTools(bodyRef: RefObject<HTMLDivElement | null>, edited: () => void, toast: (msg: string) => void) {
  const [tools, setTools] = useState<ToolState>({ on: new Set(), block: "", font: "" });
  const toolState = useCallback(() => {
    const body = bodyRef.current;
    const s = window.getSelection();
    if (!body || !s || !s.anchorNode || !body.contains(s.anchorNode)) return;
    const on = new Set<string>();
    for (const c of ["bold", "italic", "underline", "insertUnorderedList", "insertOrderedList"])
      try {
        if (document.queryCommandState(c)) on.add(c);
      } catch {
        /* 舊瀏覽器 */
      }
    const block = String(document.queryCommandValue("formatBlock") || "").toUpperCase().replace(/[<>]/g, "");
    const n = s.anchorNode.nodeType === 1 ? (s.anchorNode as Element) : s.anchorNode.parentElement;
    const fs = n?.closest("span[class^='fs-']");
    setTools({ on, block, font: fs && body.contains(fs) ? fs.className : "" });
  }, []);
  useEffect(() => {
    document.addEventListener("selectionchange", toolState);
    return () => document.removeEventListener("selectionchange", toolState);
  }, [toolState]);

  const exec = (cmd: string) => {
    bodyRef.current?.focus();
    document.execCommand(cmd, false);
    edited();
    toolState();
  };
  const block = (tag: string) => {
    bodyRef.current?.focus();
    // 像 Word：已經是這個段落樣式再按一次，就回到內文
    const c = String(document.queryCommandValue("formatBlock") || "").toUpperCase().replace(/[<>]/g, "");
    document.execCommand("formatBlock", false, `<${c === tag && tag !== "P" ? "P" : tag}>`);
    edited();
    toolState();
  };
  // 字級：先用 fontSize 包住選取的文字，再換成 <span class="fs-…">（伺服器只保留這幾種 class）
  const font = (v: string) => {
    if (!v) return;
    const body = bodyRef.current!;
    body.focus();
    const s = window.getSelection();
    if (!s || s.isCollapsed) {
      toast("請先選取要改字級的文字");
      setTools((t) => ({ ...t, font: "" }));
      return;
    }
    document.execCommand("styleWithCSS", false, "false");
    document.execCommand("fontSize", false, "7");
    body.querySelectorAll('font[size="7"]').forEach((f) => {
      f.querySelectorAll("span[class^='fs-']").forEach((x) => x.replaceWith(...Array.from(x.childNodes))); // 裡面舊的字級拿掉
      const par = f.parentElement;
      if (par && par.matches("span[class^='fs-']") && par.childNodes.length === 1) par.replaceWith(f);
      if (v === "normal") f.replaceWith(...Array.from(f.childNodes));
      else {
        const sp = document.createElement("span");
        sp.className = v;
        sp.append(...Array.from(f.childNodes));
        f.replaceWith(sp);
      }
    });
    edited();
    toolState();
  };

  // ---- 編輯器行為比照 Word ----
  const caretLi = (): HTMLLIElement | null => {
    const s = window.getSelection();
    if (!s || !s.rangeCount || !s.isCollapsed || !s.anchorNode) return null;
    const n = s.anchorNode.nodeType === 1 ? (s.anchorNode as Element) : s.anchorNode.parentElement;
    const li = n?.closest("li");
    return li && bodyRef.current?.contains(li) ? (li as HTMLLIElement) : null;
  };
  const atStart = (li: HTMLElement) => {
    // 游標是否在這個項目的最前面
    const s = window.getSelection();
    if (!s || !s.anchorNode) return false;
    const r = document.createRange();
    r.selectNodeContents(li);
    r.setEnd(s.anchorNode, s.anchorOffset);
    return r.toString().length === 0;
  };
  const unlist = (li: HTMLElement, listCmd: string) => {
    const gp = li.parentElement!.parentElement!;
    const nested = !!gp.closest("li") || ["OL", "UL"].includes(gp.tagName);
    document.execCommand(nested ? "outdent" : listCmd, false);
    if (!nested && !caretLi()) document.execCommand("formatBlock", false, "<P>"); // 離開編號後變成一般內文段落
    edited();
    toolState();
  };
  const onKeyDown = (e: RKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;
    const li = caretLi();
    if (!li) return;
    const listCmd = li.parentElement!.tagName === "OL" ? "insertOrderedList" : "insertUnorderedList";
    const empty = (li.textContent ?? "").replace(/​/g, "").trim() === "" && !li.querySelector("li");
    if (e.key === "Enter" && !e.shiftKey && empty) {
      // 空白的項目按 Enter：結束編號／條列（Word 的習慣），巢狀時先回到上一層
      e.preventDefault();
      unlist(li, listCmd);
    } else if (e.key === "Backspace" && atStart(li)) {
      // 項目最前面按 Backspace：先拿掉編號，變回一般段落（文字保留）
      e.preventDefault();
      unlist(li, listCmd);
    } else if (e.key === "Tab") {
      // Tab／Shift+Tab：項目縮排／取消縮排（變成下一層編號）
      e.preventDefault();
      document.execCommand(e.shiftKey ? "outdent" : "indent", false);
      edited();
    }
  };
  return { tools, exec, block, font, onKeyDown };
}

/** 工具列上的格式按鈕（粗體…字級）。 */
export function FormatButtons({ tools, exec, block, font }: { tools: ToolState; exec: (c: string) => void; block: (t: string) => void; font: (v: string) => void }) {
  return (
    <>
        {CMDS.map(([c, title, label]) => (
          <button type="button" key={c} data-keep title={title} className={tools.on.has(c) ? "on" : ""} onClick={() => exec(c)}>
            {label}
          </button>
        ))}
        <span className="sep" />
        {BLOCKS.map(([b, label]) => (
          <button type="button" key={b} data-keep className={tools.block === b && b !== "P" ? "on" : ""} onClick={() => block(b)}>
            {label}
          </button>
        ))}
        <span className="sep" />
        <button type="button" data-keep title="項目符號" className={tools.on.has("insertUnorderedList") ? "on" : ""} onClick={() => exec("insertUnorderedList")}>
          • 條列
        </button>
        <button type="button" data-keep title="編號" className={tools.on.has("insertOrderedList") ? "on" : ""} onClick={() => exec("insertOrderedList")}>
          1. 編號
        </button>
        <button type="button" data-keep className={tools.block === "BLOCKQUOTE" ? "on" : ""} onClick={() => block("BLOCKQUOTE")}>
          引言
        </button>
        <button type="button" data-keep title="清除格式" onClick={() => exec("removeFormat")}>
          清除格式
        </button>
        <span className="sep" />
        <label className="pl-fs" title="選取文字後改字級">
          字級
          <select value={tools.font} onChange={(e) => font(e.target.value)}>
            {FONTS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </label>
    </>
  );
}
