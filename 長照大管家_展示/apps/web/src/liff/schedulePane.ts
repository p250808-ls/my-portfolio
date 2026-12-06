/** 手機行事曆一打開要顯示哪個分頁：網址 ?pane=work →「本月工作」、?pane=memo →「備忘錄」，其他都是行事曆。
 *  個管師版圖文選單的「今日待辦」連到 /schedule?pane=work（暫時的，之後做好 /liff/today 再換）。 */
export type SchedulePane = "sched" | "work" | "memo";

export function paneOf(search: string): SchedulePane {
  const p = new URLSearchParams(search).get("pane");
  return p === "work" || p === "memo" ? p : "sched";
}
