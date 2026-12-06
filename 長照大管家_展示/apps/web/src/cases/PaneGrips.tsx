/** 個案頁三欄之間的拖曳把手：拖曳調整寬度、連點兩下恢復預設；也可以用鍵盤（左右鍵每次 16px、Home 恢復預設）。 */
import { useCallback, useEffect, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { clampPanes, isDefaultPanes, loadPanes, PANE_DEFAULT, savePanes, type PaneWidths } from "./panes";

export function usePanes(box: RefObject<HTMLElement | null>, hasSide: boolean) {
  const [w, setW] = useState<PaneWidths>(loadPanes);
  const fit = useCallback(
    (v: PaneWidths) => {
      const el = box.current;
      if (!el) return v;
      const cs = getComputedStyle(el); // clientWidth 含左右 padding，要扣掉才是三欄實際能用的寬度
      return clampPanes(v, el.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0), hasSide);
    },
    [box, hasSide],
  );
  // 視窗變窄時跟著縮，但不改掉使用者存的寬度
  const [, setTick] = useState(0);
  useEffect(() => {
    const on = () => setTick((n) => n + 1);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const set = (v: PaneWidths | null) => {
    const next = v ? fit(v) : { ...PANE_DEFAULT };
    setW(next);
    savePanes(v && !isDefaultPanes(next) ? next : null);
  };
  return { w: fit(w), saved: w, set };
}

type Edge = "list" | "side";
export function PaneGrips({ box, w, hasSide, onChange }: { box: RefObject<HTMLElement | null>; w: PaneWidths; hasSide: boolean; onChange: (v: PaneWidths | null) => void }) {
  const [drag, setDrag] = useState<Edge | null>(null);
  const move = (edge: Edge, e: PointerEvent<HTMLDivElement>) => {
    const el = box.current;
    if (drag !== edge || !el) return;
    const r = el.getBoundingClientRect();
    const padL = parseFloat(getComputedStyle(el).paddingLeft) || 0;
    const padR = parseFloat(getComputedStyle(el).paddingRight) || 0;
    if (edge === "list") onChange({ ...w, list: e.clientX - r.left - padL - 8 });
    else onChange({ ...w, side: r.right - padR - e.clientX - 8 });
  };
  const key = (edge: Edge, e: KeyboardEvent<HTMLDivElement>) => {
    const d = e.key === "ArrowLeft" ? -16 : e.key === "ArrowRight" ? 16 : 0;
    if (e.key === "Home") {
      e.preventDefault();
      onChange(null);
    } else if (d) {
      e.preventDefault();
      onChange(edge === "list" ? { ...w, list: w.list + d } : { ...w, side: w.side - d });
    }
  };
  const grip = (edge: Edge) => (
    <div
      className={`cs-grip ${edge === "list" ? "l" : "r"} ${drag === edge ? "on" : ""}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={edge === "list" ? "調整個案列表寬度" : "調整右側工作區寬度"}
      aria-valuenow={edge === "list" ? w.list : w.side}
      tabIndex={0}
      title="拖曳調整寬度；連點兩下恢復預設"
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        setDrag(edge);
      }}
      onPointerMove={(e) => move(edge, e)}
      onPointerUp={() => setDrag(null)}
      onPointerCancel={() => setDrag(null)}
      onDoubleClick={() => onChange(null)}
      onKeyDown={(e) => key(edge, e)}
    />
  );
  return (
    <>
      {grip("list")}
      {hasSide && grip("side")}
      {!isDefaultPanes(w) && (
        <button type="button" className="cs-grip-reset small" title="恢復預設寬度" aria-label="恢復預設寬度" onClick={() => onChange(null)}>
          ↺
        </button>
      )}
    </>
  );
}
