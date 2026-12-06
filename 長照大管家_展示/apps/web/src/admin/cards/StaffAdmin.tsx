/** ⚙️ 管理頁：人員帳號（docs/15 C3 從 AdminPage 拆出）。 */
import { useCallback, useEffect, useState } from "react";
import { ApiError } from "../../api";
import { useFeedback } from "../../ui/feedback";
import { friendLabel, type StaffRow } from "../logic";
import { Card, type Call, type Friend } from "./shared";

export function StaffAdmin({ call, onChanged }: { call: Call; onChanged: () => void }) {
  const fb = useFeedback();
  const [rows, setRows] = useState<StaffRow[] | null>(null);
  const [friends, setFriends] = useState<Friend[]>([]);
  const [method, setMethod] = useState<"google" | "password">("google");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<"manager" | "admin">("manager");
  const [bindQ, setBindQ] = useState<Record<number, string>>({});
  const load = useCallback(async () => {
    try {
      setRows((await call<{ staff: StaffRow[] }>("/api/staff")).staff);
    } catch (e) {
      fb.toast(e instanceof ApiError ? e.message : "讀取人員失敗");
    }
  }, [call, fb]);
  useEffect(() => {
    void load();
    void call<{ cases: Friend[] }>("/api/cases?scope=all").then(
      (r) => setFriends(r.cases.filter((c) => c.followed)),
      () => setFriends([]),
    );
  }, [load, call]);
  const act = async (body: Record<string, unknown>, ok: string) => {
    try {
      const r = await call<{ menu?: string; sent_to?: string }>("/api/staff", body);
      fb.toast(r.menu || (r.sent_to ? `已寄「設定密碼」信到 ${r.sent_to}` : ok));
      await load();
      onChanged();
      return true;
    } catch (e) {
      fb.toast(e instanceof ApiError ? e.message : "失敗");
      await load();
      return false;
    }
  };
  const add = async () => {
    const ok = await act(
      { method, email: email.trim(), display_name: name, role },
      method === "password" ? "已新增" : "已新增，對方用這個 Google 帳號登入即可",
    );
    if (ok) {
      setEmail("");
      setName("");
    }
  };
  const login = (u: StaffRow) =>
    u.demo === 1 ? "展示帳號" : u.demo === 2 ? "虛擬人員（不能登入）" : u.login_bound ? "已登入過（已綁定）" : "尚未登入";

  return (
    <Card title="人員帳號">
      <div className="adm-form">
        <label>
          登入方式
          <select value={method} onChange={(e) => setMethod(e.target.value as "google" | "password")}>
            <option value="google">Google 帳號</option>
            <option value="password">Email＋密碼</option>
          </select>
        </label>
        <label>
          {method === "google" ? "Google Email" : "Email"}
          {/* autoComplete="off"：不讓瀏覽器把自己存的登入帳密自動填進來（2026-11-29 實測顯示名稱被填成密碼） */}
          <input type="email" name="new-staff-email" autoComplete="off" maxLength={120} value={email} placeholder="name@gmail.com" onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          顯示名稱
          <input name="new-staff-name" autoComplete="off" maxLength={30} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          角色
          <select value={role} onChange={(e) => setRole(e.target.value as "manager" | "admin")}>
            <option value="manager">個管師</option>
            <option value="admin">管理員</option>
          </select>
        </label>
        <button type="button" className="primary" onClick={() => void add()}>
          新增人員
        </button>
      </div>
      <p className="muted small">
        {method === "google"
          ? "對方用這個 Google 帳號登入，第一次登入時自動對應；不在名單上的帳號會被擋下。"
          : "系統會寄一封「設定密碼」信到這個 Email，由本人自己設定密碼（不會產生或顯示臨時密碼）。"}
      </p>
      <p className="muted small">綁定 LINE 帳號的人員，手機上會換成「個管師版」圖文選單，行事曆顯示自己負責的個案、可查通訊錄；沒綁定的 LINE 好友一律是家屬版。</p>
      <datalist id="lineFriends">
        {friends.map((c) => (
          <option key={c.id} value={friendLabel(c)} />
        ))}
      </datalist>
      <div className="table-wrap">
        <table className="db">
          <thead>
            <tr>
              <th>顯示名稱</th>
              <th>Email</th>
              <th>登入</th>
              <th>角色</th>
              <th>LINE（手機個管師版）</th>
              <th>狀態</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(rows ?? []).filter((u) => !u.deleted).map((u) => (
              <tr key={u.id} className={u.active ? "" : "demo"}>
                <td>
                  {u.display_name}
                  <span className="muted small"> #{u.id}</span>{" "}
                  {!u.demo && (
                    <button
                      type="button"
                      className="small"
                      aria-label={`修改「${u.display_name}」的顯示名稱`}
                      onClick={async () => {
                        const v = window.prompt(`「${u.display_name}」的顯示名稱（最多 30 字）`, u.display_name);
                        if (v === null) return;
                        const n = v.trim().slice(0, 30);
                        if (!n) return fb.toast("顯示名稱不能空白");
                        if (n === u.display_name) return;
                        await act({ id: u.id, display_name: n }, "已更新顯示名稱");
                      }}
                    >
                      修改
                    </button>
                  )}
                </td>
                <td>
                  {u.email || "—"}{" "}
                  {!u.demo && (
                    <button
                      type="button"
                      className="small"
                      onClick={async () => {
                        const v = window.prompt(`「${u.display_name}」的 Email（修改後要用新 Email 重新登入）`, u.email ?? "");
                        if (v === null || v.trim() === (u.email ?? "")) return;
                        await act({ id: u.id, email: v.trim() }, "已更新 Email");
                      }}
                    >
                      修改
                    </button>
                  )}
                </td>
                <td className="small">
                  {login(u)}
                  {!u.demo && u.login_bound && (
                    <button
                      type="button"
                      className="small link"
                      onClick={async () => {
                        if (!(await fb.confirm(`解除「${u.display_name}」的登入綁定？對方換了 Google 帳號時使用；下次用名單上的 Email 登入會重新綁定。`, "解除綁定", true))) return;
                        await act({ id: u.id, unbind_login: 1 }, "已解除登入綁定");
                      }}
                    >
                      解除綁定
                    </button>
                  )}
                </td>
                <td>
                  <select value={u.role} disabled={!!u.demo} onChange={(e) => void act({ id: u.id, role: e.target.value }, "已更新角色")} aria-label={`${u.display_name} 的角色`}>
                    <option value="manager">個管師</option>
                    <option value="admin">管理員</option>
                  </select>
                </td>
                <td>
                  {u.line_case_id ? (
                    <>
                      💬 {u.line_name || `#${u.line_case_id}`}{" "}
                      <button
                        type="button"
                        className="small"
                        onClick={async () => {
                          if (!(await fb.confirm(`解除「${u.display_name}」的 LINE 綁定？對方手機會換回家屬版選單。`, "解除", true))) return;
                          await act({ id: u.id, line_case_id: null }, "已解除，換回家屬版選單");
                        }}
                      >
                        解除
                      </button>
                    </>
                  ) : u.demo ? (
                    "—"
                  ) : (
                    <span className="bindrow">
                      <input list="lineFriends" size={12} placeholder="輸入 LINE 名稱" value={bindQ[u.id] ?? ""} onChange={(e) => setBindQ((x) => ({ ...x, [u.id]: e.target.value }))} aria-label={`${u.display_name} 要綁定的 LINE`} />
                      <button
                        type="button"
                        className="small"
                        onClick={async () => {
                          const q = (bindQ[u.id] ?? "").trim();
                          const c = friends.find((x) => friendLabel(x) === q) ?? friends.find((x) => friendLabel(x).includes(q));
                          if (!q || !c) return fb.toast("找不到這位 LINE 好友（對方要先加官方帳號好友並傳過訊息）");
                          if (!(await fb.confirm(`把 LINE「${friendLabel(c)}」綁定給「${u.display_name}」？\n對方手機的圖文選單會換成個管師版，可在 LINE 看到自己負責的個案行程。`, "綁定"))) return;
                          await act({ id: u.id, line_case_id: c.id }, "已綁定，個管師版選單已套用");
                        }}
                      >
                        綁定
                      </button>
                    </span>
                  )}
                </td>
                <td>{u.active ? "啟用" : <span className="err">停用</span>}</td>
                <td>
                  {!u.demo && (
                    <button
                      type="button"
                      className="small"
                      onClick={async () => {
                        if (!(await fb.confirm(`寄「設定密碼」信給「${u.display_name}」（${u.email}）？對方可以用 Email＋密碼登入。`, "寄信"))) return;
                        await act({ id: u.id, reset_password: true }, "已寄出");
                      }}
                    >
                      寄設定密碼信
                    </button>
                  )}{" "}
                  <button
                    type="button"
                    className={u.active ? "danger-text" : ""}
                    onClick={async () => {
                      if (!(await fb.confirm(`確定${u.active ? "停用" : "啟用"}「${u.display_name}」？`, u.active ? "停用" : "啟用", u.active))) return;
                      await act({ id: u.id, active: !u.active }, "已更新");
                    }}
                  >
                    {u.active ? "停用" : "啟用"}
                  </button>
                  {/* 刪除（2026-11-29 使用者要求）：先停用才能刪；過去的稽核、記事仍保留姓名 */}
                  {!u.active && !u.demo && " "}
                  {!u.active && !u.demo && (
                    <button
                      type="button"
                      className="danger"
                      onClick={async () => {
                        if (
                          !(await fb.confirm(
                            `刪除「${u.display_name}」？
從人員清單移除，之後不能再登入；過去的稽核、記事、行程仍保留這個名字。刪除後無法復原（要用同一個 Email 可以重新新增）。`,
                            "刪除",
                            true,
                          ))
                        )
                          return;
                        await act({ id: u.id, delete: true }, "已刪除");
                      }}
                    >
                      刪除
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
