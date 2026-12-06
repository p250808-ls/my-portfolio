/** 行事曆的資料來源：後台（Firebase 登入）與 LINE 手機版個管師（LIFF 登入），API 規則相同、網址不同。 */
import { caller, type GetToken } from "../api";
import type { Appt, CaseOpt, Meta } from "./logic";
import type { SchedSource } from "./scheduleShared";
import type { Deadline } from "../work/logic";

export function backofficeSource(getToken: GetToken): SchedSource {
  const call = caller(getToken);
  return {
    async list(start, end, caseId) {
      const { appointments, ...meta } = await call<{ appointments: Appt[] } & Partial<Meta>>(
        `/api/appointments?start=${start}&end=${end}${caseId ? `&case=${caseId}` : ""}`,
      );
      return { appointments, meta };
    },
    async cases() {
      return (await call<{ cases: CaseOpt[] }>("/api/cases?scope=all")).cases;
    },
    save: (id, data) => call(id ? `/api/appointments/${id}` : "/api/appointments", data),
    remove: (id) => call(`/api/appointments/${id}/delete`, {}),
    deadlines: async (s, e) => (await call<{ items: Deadline[] }>(`/api/deadlines?start=${s}&end=${e}`)).items,
  };
}

export function liffStaffSource(getToken: GetToken): SchedSource {
  const base = "/api/liff/schedule/staff";
  const call = caller(getToken, base);
  return {
    async list(start, end) {
      return { appointments: (await call<{ appointments: Appt[] }>(`/appointments?start=${start}&end=${end}`)).appointments };
    },
    async cases() {
      return (await call<{ cases: CaseOpt[] }>("/cases")).cases;
    },
    save: (id, data) => call(id ? `/appointments/${id}` : "/appointments", data),
    remove: (id) => call(`/appointments/${id}/delete`, {}),
    deadlines: async (s, e) => (await call<{ items: Deadline[] }>(`/deadlines?start=${s}&end=${e}`)).items,
  };
}
