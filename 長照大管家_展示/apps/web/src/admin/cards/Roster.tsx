/** ⚙️ 管理頁：照管名冊（比對、匯入、匯出；2026-11-29 新系統新增，只有管理員）。
 * 名冊＝政府照管系統匯出的 Excel（姓名、主責個管師、出生日期、身分證字號）。比對不改資料；匯入以名冊為準，只寫勾選的列。
 * 身分證字號在畫面上只看得到遮蔽字；匯出的 Excel 才有完整字號（給外部比對用，請妥善保管）。 */
import { useMemo, useState, type ReactNode } from "react";
import { ApiError, BASE, type GetToken } from "../../api";
import { useFeedback } from "../../ui/feedback";
import { buildDecisions, initialChoices, STATUS_LABEL, type Choice, type CompareResult, type Item, type Status } from "../roster";
import { Card, type Call } from "./shared";

const ORDER: Status[] = ["diff", "new", "ambiguous", "problem", "same"];

async function download(getToken: GetToken, path: string, body?: FormData): Promise<void> {
  const tok = await getToken();
  const r = await fetch(BASE + path, {
    method: body ? "POST" : "GET",
    headers: tok ? { authorization: `Bearer ${tok}` } : {},
    body,
  });
  if (!r.ok) {
    const d = (await r.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(d.error ?? `錯誤 ${r.status}`, r.status);
  }
  const cd = r.headers.get("content-disposition") ?? "";
  const m = /filename\*=UTF-8''([^;]+)/.exec(cd);
  const name = m ? decodeURIComponent(m[1]!) : "roster.xlsx";
  const u = URL.createObjectURL(await r.blob());
  const a = document.createElement("a");
  a.href = u;
  a.download = name;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(u), 10_000);
}

function Notes({ it }: { it: Item }) {
  const list = [...it.errors.map((t) => ["err", t]), ...it.warnings.map((t) => ["warn", t]), ...(it.note ? [["warn", it.note]] : [])];
  if (!list.length) return null;
  return (
    <ul className="rs-notes">
      {list.map(([k, t], i) => (
        <li key={i} className={k === "err" ? "cs-err" : "muted"}>
          {k === "err" ? "✕ " : "・"}
          {t}
        </li>
      ))}
    </ul>
  );
}

const who = (it: Item) => (
  <>
    <b>{it.name || "（沒有姓名）"}</b>
    <span className="muted small">
      {" "}
      第 {it.row} 列・{it.birth || "—"}・{it.id_mask || "沒有身分證"}・{it.owner_text || "沒有主責"}
    </span>
  </>
);

export function Roster({ call, getToken }: { call: Call; getToken: GetToken }) {
  const fb = useFeedback();
  const [file, setFile] = useState<File | null>(null);
  const [res, setRes] = useState<CompareResult | null>(null);
  const [choices, setChoices] = useState<Record<number, Choice>>({});
  const [other, setOther] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState("");
  const [open, setOpen] = useState<Status | "platform_only">("diff");
  const form = (extra: Record<string, string> = {}) => {
    const fd = new FormData();
    if (file) fd.append("file", file);
    for (const [k, v] of Object.entries(extra)) fd.append(k, v);
    return fd;
  };
  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      fb.toast(e instanceof ApiError ? e.message : `${label}失敗`);
    } finally {
      setBusy("");
    }
  };
  const compare = () =>
    run("比對", async () => {
      const r = await call<CompareResult>("/api/roster/compare", form());
      setRes(r);
      setChoices(initialChoices(r.items));
      setOther({});
      setOpen(ORDER.find((s) => r.counts[s]) ?? "platform_only");
    });
  const decisions = useMemo(() => (res ? buildDecisions(res.items, choices, other) : []), [res, choices, other]);
  const doImport = () =>
    run("匯入", async () => {
      if (typeof decisions === "string") return fb.toast(decisions);
      if (!decisions.length) return fb.toast("沒有勾選要匯入的列");
      const n = { update: 0, link: 0, create: 0 };
      for (const d of decisions) n[d.action]++;
      const ok = await fb.confirm(
        `以照管名冊為準寫入：更新 ${n.update} 位、對應現有個案 ${n.link} 位、建立未加 LINE 的個案 ${n.create} 位。確定要匯入嗎？`,
        "匯入",
      );
      if (!ok) return;
      const r = await call<{ updated: number; linked: number; created: number }>("/api/roster/import", form({ decisions: JSON.stringify(decisions) }));
      fb.toast(`已匯入：更新 ${r.updated}、對應 ${r.linked}、新增 ${r.created}`);
      const again = await call<CompareResult>("/api/roster/compare", form());
      setRes(again);
      setChoices(initialChoices(again.items));
      setOther({});
    });

  const items = res ? res.items.filter((x) => x.status === open) : [];
  const tab = (k: Status | "platform_only", text: string) =>
    res && (
      <button type="button" key={k} className={`rs-tab ${open === k ? "on" : ""}`} aria-pressed={open === k} onClick={() => setOpen(k)}>
        {text} <span className="rs-n">{res.counts[k]}</span>
      </button>
    );
  const s = res?.summary;
  let list: ReactNode = null;
  if (res && open === "platform_only")
    list = res.platform_only.length ? (
      <table className="db">
        <thead>
          <tr>
            <th>個案</th>
            <th>長者姓名</th>
            <th>出生日期</th>
            <th>身分證</th>
            <th>主責</th>
          </tr>
        </thead>
        <tbody>
          {res.platform_only.map((x) => (
            <tr key={x.id}>
              <td>
                <a href={`#cases:${x.id}`}>#{x.id} {x.label}</a>
                {x.no_line && <span className="cs-st noline">未加 LINE</span>}
              </td>
              <td>{x.elder_name || <span className="muted">未填</span>}</td>
              <td>{x.birth || "—"}</td>
              <td>{x.id_mask || "—"}</td>
              <td>{x.owner_name ?? "未指派"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    ) : (
      <div className="muted">沒有</div>
    );
  else if (res)
    list = items.length ? (
      <ul className="rs-list">
        {items.map((it) => (
          <li key={it.row} className={`rs-item ${it.status}`}>
            <div className="rs-who">
              {it.status === "diff" && (
                <label className="chk">
                  <input
                    type="checkbox"
                    checked={choices[it.row] === true}
                    onChange={(e) => setChoices({ ...choices, [it.row]: e.target.checked })}
                    aria-label={`套用第 ${it.row} 列`}
                  />
                </label>
              )}
              <div>{who(it)}</div>
            </div>
            {it.case && (
              <div className="small">
                平台：<a href={`#cases:${it.case.id}`}>#{it.case.id} {it.case.label}</a>
                <span className="muted">（{it.how === "id" ? "身分證相同" : "姓名＋出生日期相同"}）</span>
              </div>
            )}
            {it.diffs.length > 0 && (
              <table className="rs-diff">
                <tbody>
                  {it.diffs.map((d) => (
                    <tr key={d.field}>
                      <th>{d.label}</th>
                      <td className="muted">{d.from}</td>
                      <td>→</td>
                      <td>
                        <b>{d.to}</b>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {it.status === "new" && (
              <div className="rs-act">
                <select
                  value={String(choices[it.row] ?? "create")}
                  onChange={(e) => setChoices({ ...choices, [it.row]: e.target.value })}
                  aria-label={`第 ${it.row} 列要怎麼處理`}
                >
                  <option value="create">建立「未加 LINE」的個案</option>
                  {it.suggestions.map((g) => (
                    <option key={g.id} value={`case:${g.id}`}>
                      對應到 #{g.id} {g.label}（{g.owner_name ?? "未指派"}）
                    </option>
                  ))}
                  <option value="other">對應到其他個案（輸入編號）…</option>
                  <option value="skip">這次不處理</option>
                </select>
                {choices[it.row] === "other" && (
                  <input
                    className="rs-other"
                    placeholder="個案編號，例：#12"
                    value={other[it.row] ?? ""}
                    onChange={(e) => setOther({ ...other, [it.row]: e.target.value })}
                    aria-label={`第 ${it.row} 列對應的個案編號`}
                  />
                )}
              </div>
            )}
            <Notes it={it} />
          </li>
        ))}
      </ul>
    ) : (
      <div className="muted">沒有</div>
    );

  return (
    <Card title="照管名冊（比對、匯入、匯出）">
      <p className="small muted">
        上傳照管系統匯出的 Excel（.xlsx／.xls，欄位：姓名、主責個管師、出生日期如 057/03/11、身分證字號）。
        「比對」只列出差異、不改資料；「匯入」以名冊為準，只寫入勾選的列。名冊有、平台沒有的長者可以建成「未加 LINE」的個案，追蹤工作照做。
      </p>
      <div className="adm-form">
        <label>
          照管名冊
          <input
            type="file"
            accept=".xlsx,.xls,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            onChange={(e) => {
              setFile(e.target.files?.[0] ?? null);
              setRes(null);
            }}
          />
        </label>
        <button type="button" className="primary" disabled={!file || !!busy} onClick={() => void compare()}>
          {busy === "比對" ? "比對中…" : "比對"}
        </button>
        <button
          type="button"
          disabled={!file || !!busy}
          onClick={() => void run("下載比對結果", () => download(getToken, "/api/roster/compare.xlsx", form()))}
        >
          下載比對結果
        </button>
      </div>
      <div className="adm-form">
        <span className="small muted">匯出平台個案（姓名、主責個管師、出生日期、身分證字號）給外部比對：</span>
        <button type="button" disabled={!!busy} onClick={() => void run("匯出", () => download(getToken, "/api/roster/export"))}>
          匯出開案中
        </button>
        <button type="button" disabled={!!busy} onClick={() => void run("匯出", () => download(getToken, "/api/roster/export?scope=all"))}>
          匯出全部（含結案）
        </button>
      </div>
      <p className="small muted">匯出的 Excel 有完整身分證字號，用完請刪除，不要寄到外部信箱或放在共用資料夾。</p>

      {res && s && (
        <>
          <div className="msg">
            資料清理：可用 {s.ok} 列、有提醒 {s.warning} 列、有錯誤 {s.error} 列
            {s.skipped_blank + s.skipped_header + s.skipped_duplicate > 0 &&
              `；略過空白列 ${s.skipped_blank}、重複表頭 ${s.skipped_header}、完全重複 ${s.skipped_duplicate}`}
          </div>
          {res.missing.length > 0 && <div className="msg warn">名冊沒有這些欄位：{res.missing.join("、")}（這幾欄不比對）</div>}
          <div className="rs-tabs" role="group" aria-label="比對結果">
            {ORDER.map((k) => tab(k, STATUS_LABEL[k]))}
            {tab("platform_only", "平台有、名冊沒有")}
          </div>
          {open === "ambiguous" && <p className="small muted">無法判斷的不會匯入：請到個案頁確認是不是同一位（可用「併入舊個案」），再重新比對。</p>}
          {open === "problem" && <p className="small muted">有錯誤的列不會匯入：請在照管系統或 Excel 修正後重新上傳。</p>}
          {open === "platform_only" && <p className="small muted">只列出來、不會自動結案；請確認是不是已經結案或轉出。</p>}
          {list}
          <div className="btns rs-go">
            <button type="button" className="primary" disabled={!!busy || typeof decisions === "string" || !decisions.length} onClick={() => void doImport()}>
              {busy === "匯入" ? "匯入中…" : `匯入勾選的 ${typeof decisions === "string" ? 0 : decisions.length} 筆`}
            </button>
            {typeof decisions === "string" && <span className="cs-err small">{decisions}</span>}
          </div>
        </>
      )}
    </Card>
  );
}
