/** 管理頁各卡片共用的元件與型別。 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { mdLabel, type Settings } from "../logic";

export interface Tag {
  id: number;
  name: string;
  color: string;
  n: number;
}
export interface Friend {
  id: number;
  display_name: string;
  alias: string;
  followed: boolean;
}
export const DAYS = ["一", "二", "三", "四", "五", "六", "日"];

export type Save = (values: Record<string, unknown>, msg: string) => Promise<Settings | null>;
export type Call = <T>(path: string, body?: unknown) => Promise<T>;

/** 管理頁卡片收合（2026-11-29 使用者要求「都收起來，有需要再點開」）。AdminPage 提供；沒有提供時卡片照舊全部顯示。 */
export interface Fold {
  isOpen: (id: string) => boolean;
  toggle: (id: string) => void;
  register: (id: string) => void;
  /** 全部展開（true）或全部收起（false） */
  all: (open: boolean) => void;
}

/** 展開了哪些卡片：記在這台電腦（預設全部收起）；存不進去時只在這次有效。 */
const OPEN_KEY = "daguanjia.adminOpen";
function readOpen(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(OPEN_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
function writeOpen(v: string[]): void {
  try {
    localStorage.setItem(OPEN_KEY, JSON.stringify(v));
  } catch {
    /* 略過 */
  }
}

export function useFoldState(): Fold {
  const [open, setOpen] = useState<string[]>(readOpen);
  const ids = useRef(new Set<string>());
  const save = useCallback((v: string[]) => {
    setOpen(v);
    writeOpen(v);
  }, []);
  return useMemo<Fold>(
    () => ({
      isOpen: (id) => open.includes(id),
      toggle: (id) => save(open.includes(id) ? open.filter((x) => x !== id) : [...open, id]),
      register: (id) => void ids.current.add(id),
      all: (o) => save(o ? [...ids.current] : []),
    }),
    [open, save],
  );
}

export function FoldAll({ fold }: { fold: Fold }) {
  return (
    <div className="btns adm-fold-all">
      <span className="muted small">點標題展開或收起</span>
      <button type="button" className="small" onClick={() => fold.all(true)}>
        全部展開
      </button>
      <button type="button" className="small" onClick={() => fold.all(false)}>
        全部收起
      </button>
    </div>
  );
}
export const FoldCtx = createContext<Fold | null>(null);
/** 這張卡片有沒有展開（稽核紀錄用來決定要不要讀資料）。 */
export const useCardOpen = (id: string) => useContext(FoldCtx)?.isOpen(id) ?? true;

/** 卡片：標題列可以點開／收起；summary 收起時也顯示在標題旁（例如「所有服務正常」）。
 * 收起時內容只是隱藏不卸載，打到一半的欄位不會不見。 */
export function Card({ title, id, summary, children }: { title: string; id?: string; summary?: ReactNode; children: ReactNode }) {
  const fold = useContext(FoldCtx);
  const key = id ?? title;
  useEffect(() => fold?.register(key), [fold, key]);
  if (!fold)
    return (
      <section className="card">
        <h2>{title}</h2>
        {children}
      </section>
    );
  const open = fold.isOpen(key);
  const body = `fold-${key}`;
  return (
    <section className={open ? "card fold open" : "card fold"}>
      <h2>
        <button type="button" className="fold-h" aria-expanded={open} aria-controls={body} onClick={() => fold.toggle(key)}>
          <span className="fold-t">{title}</span>
          {summary && <span className="fold-s">{summary}</span>}
          <span className="fold-c" aria-hidden="true">
            {open ? "收起" : "展開"}
          </span>
        </button>
      </h2>
      <div id={body} className="fold-b" hidden={!open}>
        {children}
      </div>
    </section>
  );
}

export function DayChip({ d, name, past, onDel }: { d: string; name: string; past: boolean; onDel: () => void }) {
  return (
    <span className={`h-day ${past ? "past" : ""}`}>
      {mdLabel(d)}
      <span className="nm">{name}</span>
      <button type="button" title="刪除" aria-label={`刪除 ${d}`} onClick={onDel}>
        ✕
      </button>
    </span>
  );
}
