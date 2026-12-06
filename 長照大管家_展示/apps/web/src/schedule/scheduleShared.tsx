/** 行事曆共用：資料來源介面、預設設定、行程的儲存與刪除（行事曆、週行事曆都用；docs/15 C3 從 SchedulePage 拆出）。 */
import { ApiError } from "../api";
import { useFeedback } from "../ui/feedback";
import { apptName, overlapText, savedText, type Appt, type CaseOpt, type Conflict, type Meta } from "./logic";
import { type Deadline } from "../work/logic";

export interface SchedSource {
  list(start: string, end: string, caseId: number | null): Promise<{ appointments: Appt[]; meta?: Partial<Meta> }>;
  cases(): Promise<CaseOpt[]>;
  save(id: number | null, data: Record<string, unknown>): Promise<{ notified?: string }>;
  remove(id: number): Promise<unknown>;
  /** 有期限的工作（照顧計畫送出、AA02 登打、流程；⑤） */
  deadlines?(start: string, end: string): Promise<Deadline[]>;
}

export const HOUR_PX = 56;
export const REFRESH = 30_000;
export const EMPTY_META: Meta = {
  status: { requested: "待確認", confirmed: "已確認", cancelled: "已取消", done: "已完成" },
  kinds: { new: "新案", home: "家訪", review: "複評", other: "其他" },
  places: ["到府訪視"],
  hours: ["08:00", "20:00"],
  remind_options: {},
  remind_window: ["08:00", "20:00"],
  holidays: {},
  makeup_days: {},
};

export function loadMode(): "month" | "day" {
  try {
    return localStorage.getItem("sched_mode") === "day" ? "day" : "month";
  } catch {
    return "month";
  }
}


/** 行程的儲存與刪除（行事曆、週行事曆共用）：時段重疊時問要不要仍然儲存；刪除前確認。 */
export function useApptSave(source: SchedSource) {
  const { confirm, toast } = useFeedback();
  /** 儲存；時段重疊時問要不要仍然儲存。回傳 true＝存好了（含「已儲存但通知失敗」）。 */
  const save = async (id: number | null, data: Record<string, unknown>): Promise<boolean> => {
    try {
      let r;
      try {
        r = await source.save(id, data);
      } catch (e) {
        const conflicts = e instanceof ApiError && e.status === 409 ? (e.data.conflicts as Conflict[] | undefined) : undefined;
        if (!conflicts) throw e;
        if (!(await confirm(overlapText(conflicts), "仍要儲存"))) {
          toast("已取消儲存（時段重疊）");
          return false;
        }
        r = await source.save(id, { ...data, allow_overlap: true });
      }
      toast(savedText(r.notified ?? ""));
      return true;
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : "儲存失敗";
      toast(msg);
      return /已儲存/.test(msg);
    }
  };

  const remove = async (a: Appt): Promise<boolean> => {
    const ok = await confirm(
      `刪除這筆行程？\n\n${a.label}　${apptName(a)}（${a.status_label}）\n\n刪除後無法復原，也不會通知個案；要通知個案請改用「修改」把狀態改成已取消。`,
      "確定刪除",
      true,
    );
    if (!ok) return false;
    try {
      await source.remove(a.id);
      toast("已刪除");
      return true;
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "刪除失敗");
      return false;
    }
  };
  return { save, remove };
}
