/** 📇 通訊錄（⑦）：所有人可查（依單位、職稱篩選；一個搜尋框同時找姓名、職稱、負責業務、單位，空白分開的關鍵字都要符合；電話可直接撥），管理員維護（新增、修改、刪除、勾選批次刪除、
 * 從 Excel／CSV 檔或 Excel 複製貼上匯入：先預覽逐筆檢查，按「確定匯入」才寫入）。行為同舊系統 static/crm.js 的通訊錄段落。 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { bytesToBase64, CT_KEYS, CT_LABEL, ctMarks, ctMatch, ctWords, telHref, type Contact, type CtKey, type Preview } from "../admin/logic";
import { useFeedback } from "../ui/feedback";
import { useReview } from "../ui/ReviewDialog";

const emptyForm = (): Record<CtKey, string> => ({ unit: "", name: "", title: "", phone: "", ext: "", mobile: "", note: "" });
const ACT: Record<string, [string, string]> = { add: ["新增", "add"], update: ["更新", "update"], same: ["不變", "same"], error: ["錯誤", "error"] };
const HEAD = ["單位", "姓名", "職稱／負責", "電話", "手機", "備註"];
/** 標出符合搜尋的字。 */
const Hl = ({ text, words }: { text: string; words: string[] }) =>
  words.length ? <>{ctMarks(text ?? "", words).map((p, i) => (p.hit ? <mark key={i}>{p.t}</mark> : p.t))}</> : <>{text}</>;
const personCells = (c: Contact) => [c.unit, <b key="n">{c.name}</b>, c.title, c.phone + (c.ext ? ` 分機 ${c.ext}` : ""), c.mobile, c.note];

/** path：手機（LIFF）用 /api/liff/schedule/staff/contacts，只能查。 */
export default function ContactsPage({ getToken, isAdmin, path = "/api/contacts" }: { getToken: () => Promise<string | null>; isAdmin: boolean; path?: string }) {
  const fb = useFeedback();
  const [dialog, review] = useReview();
  const [list, setList] = useState<Contact[] | null>(null);
  const [units, setUnits] = useState<string[]>([]);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  const [unit, setUnit] = useState("");
  const [title, setTitle] = useState("");
  const [form, setForm] = useState(emptyForm());
  const [editing, setEditing] = useState<number | null>(null);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [paste, setPaste] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLDivElement>(null);
  const call = useCallback(async <T,>(path: string, body?: unknown) => api<T>(path, await getToken(), body), [getToken]);

  const load = useCallback(async () => {
    try {
      const r = await call<{ contacts: Contact[]; units: string[] }>(path);
      setList(r.contacts);
      setUnits(r.units);
      setUnit((u) => (r.units.includes(u) ? u : ""));
      setErr("");
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "讀取失敗");
    }
  }, [call, path]);
  useEffect(() => void load(), [load]);

  const titles = useMemo(() => [...new Set((list ?? []).map((c) => c.title).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh-Hant")), [list]);
  const words = ctWords(q);
  const rows = (list ?? []).filter((c) => ctMatch(c, q, unit, title));
  const chips: [string, () => void][] = [
    ...words.map((w): [string, () => void] => [`關鍵字：${w}`, () => setQ(words.filter((x) => x !== w).join(" "))]),
    ...(unit ? [[`單位：${unit}`, () => setUnit("")] as [string, () => void]] : []),
    ...(title ? [[`職稱：${title}`, () => setTitle("")] as [string, () => void]] : []),
  ];
  const shownIds = new Set(rows.map((c) => c.id));
  const picked = [...sel].filter((id) => shownIds.has(id)); // 篩選後看不到的不算勾選
  const fail = (e: unknown, msg: string) => fb.toast(e instanceof ApiError ? e.message : msg);

  const startEdit = (c: Contact | null) => {
    setEditing(c ? c.id : null);
    setForm(c ? Object.fromEntries(CT_KEYS.map((k) => [k, c[k] ?? ""])) as Record<CtKey, string> : emptyForm());
    if (c) setTimeout(() => formRef.current?.scrollIntoView({ behavior: "smooth" }), 0);
  };
  const save = async () => {
    const data: Record<string, unknown> = Object.fromEntries(CT_KEYS.map((k) => [k, form[k].trim()]));
    if (editing) {
      const old = list?.find((c) => c.id === editing);
      const diff = CT_KEYS.filter((k) => (old?.[k] ?? "") !== data[k]);
      if (!diff.length) return fb.toast("沒有修改任何欄位");
      const ok = await review({
        title: `確認修改：${old?.name ?? ""}`,
        intro: <p>以下 {diff.length} 個欄位會被修改，確認沒問題再按「確定修改」。</p>,
        head: ["欄位", "原本", "改成"],
        rows: diff.map((k) => ({
          cells: [
            CT_LABEL[k],
            old?.[k] ? old[k] : <span className="muted">（空白）</span>,
            data[k] ? <b>{String(data[k])}</b> : <span className="err">（清空）</span>,
          ],
        })),
        okText: "確定修改",
      });
      if (!ok) return;
      data.id = editing;
    }
    try {
      await call("/api/contacts", data);
      fb.toast(editing ? "已儲存修改" : "已新增");
      startEdit(null);
      await load();
    } catch (e) {
      fail(e, "儲存失敗");
    }
  };
  const remove = async (c: Contact) => {
    const ok = await review({
      title: "確認刪除",
      intro: <p>以下這位聯絡人會被刪除，<b className="err">刪除後無法復原</b>。</p>,
      head: HEAD,
      rows: [{ cells: personCells(c) }],
      okText: "確定刪除",
      danger: true,
    });
    if (!ok) return;
    try {
      await call("/api/contacts", { delete: c.id });
      setSel((s) => new Set([...s].filter((x) => x !== c.id)));
      if (editing === c.id) startEdit(null);
      fb.toast("已刪除");
      await load();
    } catch (e) {
      fail(e, "刪除失敗");
    }
  };
  const removePicked = async () => {
    const people = (list ?? []).filter((c) => picked.includes(c.id));
    if (!people.length) return;
    const ok = await review({
      title: `確認刪除 ${people.length} 位聯絡人`,
      intro: (
        <p>
          以下 {people.length} 位聯絡人會被刪除，<b className="err">刪除後無法復原</b>。請確認名單沒問題再按「確定刪除」。
        </p>
      ),
      head: HEAD,
      rows: people.map((c) => ({ cells: personCells(c) })),
      okText: `確定刪除 ${people.length} 位`,
      danger: true,
    });
    if (!ok) return;
    try {
      const r = await call<{ deleted: number }>("/api/contacts", { delete_ids: people.map((c) => c.id) });
      setSel(new Set());
      if (editing && picked.includes(editing)) startEdit(null);
      fb.toast(`已刪除 ${r.deleted} 位`);
      await load();
    } catch (e) {
      fail(e, "刪除失敗");
    }
  };

  // 匯入：先送 preview 逐筆檢查，顯示預覽畫面；按「確定匯入」才真的寫入
  const importFlow = async (payload: Record<string, unknown>, label: string): Promise<boolean> => {
    let pv: Preview;
    try {
      pv = await call<Preview>("/api/contacts", { ...payload, preview: true });
    } catch (e) {
      fail(e, "預覽失敗");
      return false;
    }
    const todo = pv.add + pv.update;
    const cell = (it: Preview["items"][number], k: CtKey) => {
      const v = it.data[k] || "";
      if (!(it.changed ?? []).includes(k)) return v;
      const was = it.before?.[k];
      return (
        <>
          <b className="chg">{v}</b>
          {was && <div className="small muted">原本：{was}</div>}
        </>
      );
    };
    const ok = await review({
      title: "匯入預覽",
      intro: (
        <>
          <p>
            <b>{label}</b>
          </p>
          <p>
            共 {pv.total} 筆：<span className="tag add">新增 {pv.add}</span> <span className="tag update">更新 {pv.update}</span>
            {pv.same > 0 && <span className="tag same"> 內容相同 {pv.same}</span>}
            {pv.errors > 0 && <span className="tag error"> 錯誤 {pv.errors}</span>}
          </p>
          {pv.errors ? (
            <p className="err">有 {pv.errors} 筆資料有問題（紅色列），請修正檔案後重新匯入；修正前不會匯入任何資料。</p>
          ) : todo ? (
            <p>請確認下面的資料沒問題，再按「確定匯入」。「更新」的人，粗體是會被改掉的欄位（下面小字是原本的資料）；檔案裡空白的欄位會保留原本的資料。</p>
          ) : (
            <p>所有資料都和名單裡的一樣，不需要匯入。</p>
          )}
          {pv.ignored_columns > 0 && (
            <p className="small muted">有 {pv.ignored_columns} 個欄位的標題看不懂，已略過（可用的標題：單位、姓名、職稱、電話、分機、手機、備註）。</p>
          )}
        </>
      ),
      head: ["列", "動作", "單位", "姓名", "職稱／負責", "電話", "手機", "備註", "說明"],
      rows: pv.items.map((it) => ({
        cls: `rv-${it.action}`,
        cells: [
          String(it.row),
          <span key="a" className={`tag ${ACT[it.action]![1]}`}>{ACT[it.action]![0]}</span>,
          cell(it, "unit"),
          cell(it, "name"),
          cell(it, "title"),
          <>
            {cell(it, "phone")}
            {it.data.ext ? <> 分機 {cell(it, "ext")}</> : null}
          </>,
          cell(it, "mobile"),
          cell(it, "note"),
          it.error ? <span className="err">{it.error}</span> : "",
        ],
      })),
      okText: pv.errors ? "有錯誤，不能匯入" : todo ? `確定匯入 ${todo} 筆` : "不需要匯入",
      ok: !pv.errors && todo > 0,
      note: "按「取消」不會有任何變動。",
    });
    if (!ok) return false;
    try {
      const r = await call<{ added: number; updated: number }>("/api/contacts", payload);
      fb.toast(`已匯入：新增 ${r.added} 位、更新 ${r.updated} 位`);
      await load();
      return true;
    } catch (e) {
      fail(e, "匯入失敗");
      return false;
    }
  };
  const onFile = async (f: File | undefined) => {
    if (!f) return;
    if (!/\.(xlsx|csv)$/i.test(f.name)) return fb.toast(/\.xls$/i.test(f.name) ? "舊版 .xls 請在 Excel 另存成 .xlsx 或 .csv" : "只能匯入 .xlsx 或 .csv 檔");
    if (f.size > 2_000_000) return fb.toast("檔案太大（最多 2 MB）");
    const b64 = bytesToBase64(new Uint8Array(await f.arrayBuffer()));
    await importFlow({ import_file: b64, filename: f.name }, `檔案：${f.name}`);
  };

  const phoneCell = (c: Contact) =>
    c.phone ? (
      <>
        <a href={telHref(c.phone)}>{c.phone}</a>
        {c.ext ? ` 分機 ${c.ext}` : ""}
      </>
    ) : (
      ""
    );

  return (
    <main className="page">
      {dialog}
      <section className="card">
        <div className="ct-bar">
          <h2>📇 通訊錄</h2>
          <select value={unit} onChange={(e) => setUnit(e.target.value)} aria-label="單位">
            <option value="">全部單位</option>
            {units.map((u) => (
              <option key={u} value={u}>
                {u}
              </option>
            ))}
          </select>
          <select value={title} onChange={(e) => setTitle(e.target.value)} aria-label="職稱">
            <option value="">全部職稱</option>
            {titles.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          <input
            type="search"
            className="ct-q"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜尋姓名、職稱、負責業務（空格分開可找多個）"
            aria-label="搜尋姓名、職稱、負責業務"
          />
        </div>
        <div className="ct-chips">
          <span className="small muted">{list ? (rows.length === list.length ? `共 ${list.length} 位` : `找到 ${rows.length} 位（共 ${list.length} 位）`) : ""}</span>
          {chips.map(([label, clear]) => (
            <button key={label} type="button" className="ct-chip" onClick={clear} aria-label={`取消 ${label}`}>
              {label} ✕
            </button>
          ))}
        </div>
        {err && <div className="msg err">{err}</div>}
        {isAdmin && (
          <div className={`ct-bulk ${picked.length ? "armed" : ""}`}>
            <label className="chk">
              <input
                type="checkbox"
                aria-label="全選"
                disabled={!rows.length}
                checked={rows.length > 0 && picked.length === rows.length}
                ref={(el) => {
                  if (el) el.indeterminate = picked.length > 0 && picked.length < rows.length;
                }}
                onChange={(e) => setSel(e.target.checked ? new Set(rows.map((c) => c.id)) : new Set())}
              />{" "}
              全選
            </label>
            <button type="button" className={picked.length ? "danger" : ""} disabled={!picked.length} onClick={() => void removePicked()}>
              {picked.length ? `🗑 刪除這 ${picked.length} 位` : "🗑 刪除勾選的聯絡人"}
            </button>
            <span className="small muted">{picked.length ? `已勾選 ${picked.length} 位（會再跳出確認框）` : "勾選左邊的方框，可以一次刪除多位"}</span>
          </div>
        )}
        <div className="table-wrap">
          {list === null ? (
            <div className="muted pad">載入中…</div>
          ) : !rows.length ? (
            <div className="muted pad">
              {list.length ? "沒有符合的聯絡人，試試少一個條件" : `通訊錄還沒有資料${isAdmin ? "，請在下方新增或匯入" : ""}`}
            </div>
          ) : (
            <table className="db ct-table">
              <thead>
                <tr>
                  {isAdmin && <th aria-label="勾選" />}
                  <th>單位</th>
                  <th>姓名</th>
                  <th>職稱／負責</th>
                  <th>電話</th>
                  <th>手機</th>
                  <th>備註</th>
                  {isAdmin && <th>操作</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.id} className={editing === c.id ? "editing" : ""}>
                    {isAdmin && (
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`勾選 ${c.name}`}
                          checked={sel.has(c.id)}
                          onChange={(e) =>
                            setSel((s) => {
                              const n = new Set(s);
                              if (e.target.checked) n.add(c.id);
                              else n.delete(c.id);
                              return n;
                            })
                          }
                        />
                      </td>
                    )}
                    <td>
                      <Hl text={c.unit} words={words} />
                    </td>
                    <td>
                      <b>
                        <Hl text={c.name} words={words} />
                      </b>
                    </td>
                    <td>
                      <Hl text={c.title} words={words} />
                    </td>
                    <td>{phoneCell(c)}</td>
                    <td>{c.mobile ? <a href={telHref(c.mobile)}>{c.mobile}</a> : ""}</td>
                    <td className="small muted">
                      <Hl text={c.note} words={words} />
                    </td>
                    {isAdmin && (
                      <td className="ct-ops">
                        <button type="button" onClick={() => startEdit(c)}>
                          ✏️ 修改
                        </button>
                        <button type="button" className="danger-text" onClick={() => void remove(c)}>
                          🗑 刪除
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      {isAdmin && (
        <div className="ct-admin">
          <section className={`card ${editing ? "editing" : ""}`} ref={formRef}>
            <h3>{editing ? `✏️ 修改聯絡人：${list?.find((c) => c.id === editing)?.name ?? ""}` : "新增聯絡人"}</h3>
            <div className="ct-form">
              {CT_KEYS.map((k) => (
                <label key={k}>
                  {CT_LABEL[k]}
                  <input
                    value={form[k]}
                    list={k === "unit" ? "ct-units" : undefined}
                    maxLength={{ name: 30, unit: 40, title: 40, phone: 30, ext: 10, mobile: 20, note: 100 }[k]}
                    onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))}
                  />
                </label>
              ))}
              <datalist id="ct-units">
                {units.map((u) => (
                  <option key={u} value={u} />
                ))}
              </datalist>
            </div>
            <div className="btns">
              <button type="button" className="primary" onClick={() => void save()}>
                {editing ? "✔ 儲存修改" : "＋ 新增這位聯絡人"}
              </button>
              {editing && (
                <button type="button" onClick={() => startEdit(null)}>
                  取消修改
                </button>
              )}
            </div>
            <p className="small muted">
              {editing ? "改好後按「儲存修改」；不改了按「取消修改」。" : "填好上面的欄位後按「新增這位聯絡人」；要修改或刪除已有的聯絡人，請到上方清單操作。"}
            </p>
          </section>
          <section className="card">
            <h3>匯入</h3>
            <p className="small muted">
              用 Excel（.xlsx）或 CSV 檔匯入；第一列可以是標題（單位、姓名、職稱、電話、分機、手機、備註），沒有標題就照這個順序。
              同單位同姓名的人會更新資料（檔案裡空白的欄位保留原資料）。範例：
              <a href="/通訊錄匯入範例.xlsx" download>
                Excel
              </a>
              、
              <a href="/通訊錄匯入範例.csv" download>
                CSV
              </a>
            </p>
            <input ref={fileRef} type="file" accept=".xlsx,.csv" hidden onChange={(e) => void onFile(e.target.files?.[0]).finally(() => (e.target.value = ""))} />
            <button type="button" onClick={() => fileRef.current?.click()}>
              📄 選擇 Excel／CSV 檔…
            </button>
            <h4>或從 Excel 複製貼上</h4>
            <textarea rows={5} value={paste} onChange={(e) => setPaste(e.target.value)} placeholder="在 Excel 選取儲存格 → 複製 → 貼在這裡" aria-label="貼上通訊錄資料" />
            <button
              type="button"
              onClick={() => {
                if (!paste.trim()) return fb.toast("請先貼上資料");
                void importFlow({ import: paste }, "從 Excel 貼上的資料").then((ok) => ok && setPaste(""));
              }}
            >
              預覽並匯入
            </button>
          </section>
        </div>
      )}
    </main>
  );
}
