/** 工作管理的資料來源：後台（Firebase 登入）與 LINE 手機版個管師（LIFF 登入）。規則相同、網址不同；
 * 手機版沒有「個案本月工作」「刪除電訪」「上次計畫生效日」（同舊系統，這些在電腦後台做）。 */
import { caller, type GetToken } from "../api";
import type { CaseWork, Deadline, Flow, FlowsPayload, Overview, Params } from "./logic";

type Body = Record<string, unknown>;

export interface CaseWorkPayload {
  work: CaseWork;
  call_results: Record<string, string>;
  params: Params;
  /** 自己記在備忘錄、連結這位個案而且標記「電話通知」的（近 30 天；⑦） */
  notices?: { id: number; memo_date: string; title: string; items: string[] }[];
}
export interface WorkSource {
  mobile: boolean;
  overview(month?: string, owner?: number): Promise<Overview>;
  caseWork?(caseId: number): Promise<CaseWorkPayload>;
  addCall(caseId: number, body: Body): Promise<unknown>;
  deleteCall?(callId: number): Promise<unknown>;
  keyin(callId: number, body: Body): Promise<unknown>;
  plan(apptId: number, body: Body): Promise<unknown>;
  planBase?(caseId: number, value: string | null): Promise<unknown>;
  flows(q?: { caseId?: number; done?: boolean; owner?: number }): Promise<FlowsPayload>;
  createFlow(body: Body): Promise<{ flow: Flow }>;
  updateFlow(id: number, body: Body): Promise<{ flow: Flow }>;
  deadlines(start: string, end: string): Promise<Deadline[]>;
}

export function backofficeWork(getToken: GetToken): WorkSource {
  const call = caller(getToken);
  return {
    mobile: false,
    overview: (month = "", owner = 0) => call(`/api/work?month=${encodeURIComponent(month)}${owner ? `&owner=${owner}` : ""}`),
    caseWork: (id) => call(`/api/cases/${id}/work`),
    addCall: (id, b) => call(`/api/cases/${id}/calls`, b),
    deleteCall: (id) => call(`/api/calls/${id}/delete`, {}),
    keyin: (id, b) => call(`/api/calls/${id}/keyin`, b),
    plan: (id, b) => call(`/api/appointments/${id}/plan`, b),
    planBase: (id, v) => call(`/api/cases/${id}/plan_base`, { plan_base: v }),
    flows: (q = {}) => {
      const p = new URLSearchParams();
      if (q.caseId) p.set("case", String(q.caseId));
      if (q.done) p.set("done", "1");
      if (q.owner) p.set("owner", String(q.owner));
      return call(`/api/flows?${p}`);
    },
    createFlow: (b) => call("/api/flows", b),
    updateFlow: (id, b) => call(`/api/flows/${id}`, b),
    deadlines: async (s, e) => (await call<{ items: Deadline[] }>(`/api/deadlines?start=${s}&end=${e}`)).items,
  };
}

export function liffWork(getToken: GetToken): WorkSource {
  const base = "/api/liff/schedule/staff";
  const call = caller(getToken, base);
  return {
    mobile: true,
    overview: (month = "") => call(`/work?month=${encodeURIComponent(month)}`),
    addCall: (id, b) => call(`/cases/${id}/calls`, b),
    keyin: (id, b) => call(`/calls/${id}/keyin`, b),
    plan: (id, b) => call(`/appointments/${id}/plan`, b),
    flows: () => call("/flows"),
    createFlow: (b) => call("/flows", b),
    updateFlow: (id, b) => call(`/flows/${id}`, b),
    deadlines: async (s, e) => (await call<{ items: Deadline[] }>(`/deadlines?start=${s}&end=${e}`)).items,
  };
}
