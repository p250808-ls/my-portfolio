"""虛擬測試資料（⑦）：100 位個案 × 最近 7 個月（含本月）的對話、記事、電訪、家訪／複評、照顧計畫、流程與備忘錄。

**移植自舊專案 demo_data.py**（2026-11-27 版）：常數、亂數抽取的順序、規則原樣保留（同一個 seed、同一個「現在」
產生的資料和舊系統相同，見 tests/test_demo_data.py），只把 SQLite 換成 Postgres。

・全部標記為虛擬（cases.demo=1、staff.demo=2），姓名、暱稱都是隨機組合，不對應真人。
・虛擬個案的 LINE 代碼以 demo- 開頭，不會真的送 LINE 訊息；行程也不設提醒。
・標籤只用示範標籤（DEMO_TAGS）：舊系統是從現有的全部標籤抽，會把真實標籤貼到虛擬個案、被展示帳號看到（2026-12-01 改）。
・後台「⚙️ 管理 → 展示帳號與測試資料」可以一鍵產生或刪除（gateway → core /internal/demo_data）。
"""
import json
import random
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from psycopg import errors
from psycopg_pool import ConnectionPool

from . import admin

TZ = ZoneInfo("Asia/Taipei")
DEMO_USERNAME = "demo-account"          # 含「-」，一般建帳號不允許，不會和真人帳號撞名
HOME_EVERY_MONTHS = 6
# 「現在」：台灣時間、不帶時區（同舊系統 datetime.now()）；測試可以換掉
clock = {"now": lambda: datetime.now(TZ).replace(tzinfo=None)}

SURNAMES = "陳林黃張李王吳劉蔡楊許鄭謝郭洪曾邱廖賴徐周葉蘇莊呂江何蕭羅高潘簡朱鍾彭游詹胡施沈余盧梁趙顏柯翁魏孫戴"
GIVEN_OLD = ["阿嬌", "金枝", "秀英", "玉蘭", "春美", "美雲", "麗華", "淑貞", "月娥", "碧霞", "素珍", "寶珠", "阿土", "火旺",
             "金水", "清山", "文雄", "國良", "正雄", "添福", "榮輝", "志明", "建國", "萬益", "明德", "天賜", "坤成", "進財"]
NICK = ["小芳", "阿傑", "Amy", "Kevin", "雅婷", "怡君", "家豪", "宗翰", "佩珊", "Jenny", "志偉", "淑芬", "Ted", "小雯",
        "美玲", "冠宇", "欣怡", "Leo", "思妤", "建宏", "Vicky", "柏翰", "郁婷", "阿明", "Annie", "俊傑"]
REL = ["女兒", "兒子", "媳婦", "孫女", "孫子", "女婿", "配偶", "外籍看護"]
STAFF = [("示範個管師・陳怡安", "manager"), ("示範個管師・林志豪", "manager")]
# 示範標籤（2026-12-01 新系統新增）：名稱以「示範：」開頭；照名稱排序建立，亂數抽樣的順序和舊系統抽「名稱排序的標籤」一致
DEMO_TAGS = sorted(["示範：重點追蹤", "示範：需回電", "示範：新案評估"])
DEMO_SHARE = 40                      # 展示帳號自己名下的個案數，其餘分給虛擬個管師，少數不指派
UNASSIGNED = 4

ASK = ["請問居家服務一週最多可以用幾次？", "我媽媽最近跌倒，可以申請輔具嗎？", "喘息服務要怎麼預約？",
       "交通接送的費用怎麼算？", "照顧計畫什麼時候會寄來？", "下次家訪是哪一天？", "可以改成下午來嗎？",
       "爸爸出院了，需要重新評估嗎？", "日照中心有沒有名額？", "長照的自付額是多少？", "請問低收入戶可以減免嗎？",
       "居服員這週可以多來一次嗎？", "需要準備什麼文件？", "電話一直打不進去，請回電", "謝謝你們上次的協助！"]
BOT = ["您好，居家照顧服務的額度依長照需要等級（CMS）而定，個管師會再跟您確認細節。",
       "輔具購買與租賃補助需要先評估，我們會請個管師聯絡您安排。",
       "喘息服務可以選擇居家喘息或機構喘息，額度一年依等級計算。",
       "已收到您的訊息，個管師上班時間會盡快回覆您。"]
STAFF_REPLY = ["好的，我這週會打電話跟您確認。", "已幫您安排，詳細時間會再通知。", "文件請準備身分證影本與診斷證明。",
               "家訪時間確定了，請留意行事曆通知。", "收到，我跟居服單位聯繫後回覆您。", "計畫已經送出，生效後會通知您。"]
NOTES = ["家屬希望增加居服時數，下次家訪評估。", "個案行動力下降，建議申請助行器。", "主要照顧者為女兒，白天上班。",
         "已轉介營養師，追蹤體重變化。", "家中浴室需加裝扶手，已建議無障礙改善。", "個案拒絕日照，家屬仍在溝通。",
         "失智症狀加重，夜間遊走，建議喘息服務。", "外籍看護下個月到期，需重新安排照顧資源。"]
PLACES = ["個案住家", "個案住家（二樓，無電梯）", "個案住家（巷內，車停巷口）"]
CALL_NOTES = {"done": ["近況穩定", "居服使用正常", "家屬反映需要增加交通接送", "個案血壓偏高，已提醒回診", ""],
              "no_answer": ["", "響很久沒人接"], "busy": ["家屬在開會，約下午再打"], "wrong": ["號碼已停用，需更新聯絡電話"],
              "other": ["改由女兒回電"]}
PLAN_ITEMS = ["居家照顧服務（BA01、BA07）每週 3 次", "交通接送服務（就醫）每月 4 趟", "輔具租賃：輪椅、氣墊床",
              "居家無障礙改善：浴室扶手", "喘息服務：居家喘息每年 14 天", "專業服務：居家復能（CA07）6 次", "營養餐飲服務"]
MEMO_TPL = [("家訪前準備", ["列印照顧計畫", "帶血壓計", "確認停車位置"]), ("本週電訪", ["陳○○ 下午再打", "林○○ 更新電話"]),
            ("跨單位聯繫", ["居服單位：排班異動", "輔具中心：評估時間"]), ("月底結算", ["核對服務紀錄", "交給督導簽核"]),
            ("教育訓練", ["失智照護課程 14:00", "繳交心得"]), ("個案會議", ["準備 3 位個案摘要", "確認出院準備名單"])]


# ---------------- 工作日（同舊系統 crm_store 的 is_workday、add_workdays、add_months、holiday_set、wp） ----------------
class _Days(set):
    makeup = frozenset()


def holiday_set(pool) -> set:
    s = admin.get_settings(pool)
    hs = _Days(s.get("holidays") or [])
    hs.makeup = frozenset(s.get("makeup_days") or [])
    return hs


def is_workday(d: date, hs: set) -> bool:
    iso = d.isoformat()
    if iso in getattr(hs, "makeup", ()):
        return True
    return d.weekday() < 5 and iso not in hs


def add_months(d: date, n: int) -> date:
    y, m = divmod(d.month - 1 + n, 12)
    y, m = d.year + y, m + 1
    last = (date(y + (m == 12), m % 12 + 1, 1) - timedelta(days=1)).day
    return date(y, m, min(d.day, last))


def add_workdays(d: date, n: int, hs: set) -> date:
    while n > 0:
        d += timedelta(days=1)
        if is_workday(d, hs):
            n -= 1
    return d


def wp(pool, key: str) -> int:
    stored = admin.get_settings(pool).get("work_params") or {}
    return int(stored.get(key, admin.WORK_PARAMS[key][0]))


def _rnd_time(d: date, h0=9, h1=17) -> datetime:
    return datetime(d.year, d.month, d.day, random.randint(h0, h1 - 1), random.choice([0, 10, 15, 20, 30, 40, 45, 50]))


def _workday(d: date, hs: set) -> date:
    while not is_workday(d, hs):
        d += timedelta(days=1)
    return d


def _ts(t: datetime) -> datetime:
    """舊系統存台灣時間的字串（到秒）；新系統存 timestamptz。"""
    return t.replace(microsecond=0, tzinfo=TZ)


def counts(pool: ConnectionPool) -> dict:
    with pool.connection() as c:
        return {"cases": c.execute("SELECT count(*) AS n FROM app.cases WHERE demo = 1").fetchone()["n"],
                "staff": c.execute("SELECT count(*) AS n FROM app.staff WHERE demo = 2").fetchone()["n"]}


def ensure_demo_account(c) -> int:
    row = c.execute("SELECT id FROM app.staff WHERE demo = 1 ORDER BY id LIMIT 1").fetchone()
    if row:
        return row["id"]
    return c.execute("INSERT INTO app.staff (username, display_name, role, demo, created_at) VALUES (%s, %s, %s, 1, %s) "
                     "RETURNING id", (DEMO_USERNAME, "展示帳號", "manager", _ts(clock["now"]()))).fetchone()["id"]


def delete(pool: ConnectionPool) -> dict:
    """刪除全部虛擬個案與相關資料（展示帳號本身保留，只清掉它的備忘錄等資料）。"""
    with pool.connection() as c:
        ids = [r["id"] for r in c.execute("SELECT id FROM app.cases WHERE demo = 1")]
        n = len(ids)
        if ids:
            c.execute("DELETE FROM app.plan_revisions WHERE plan_id IN (SELECT id FROM app.plans WHERE case_id = ANY(%s))", (ids,))
            c.execute("DELETE FROM app.flow_logs WHERE flow_id IN (SELECT id FROM app.flows WHERE case_id = ANY(%s))", (ids,))
            for t in ("plans", "calls", "appointments", "notes", "case_tags", "messages", "flows", "case_episodes"):
                c.execute(f"DELETE FROM app.{t} WHERE case_id = ANY(%s)", (ids,))
            c.execute("UPDATE app.audit SET case_id = NULL WHERE case_id = ANY(%s)", (ids,))
            # Postgres 有外鍵：真人的備忘錄連到虛擬個案、人員綁到虛擬個案的 LINE，先解開（舊系統 SQLite 沒擋）
            c.execute("UPDATE app.memos SET case_id = NULL, notice = false WHERE case_id = ANY(%s)", (ids,))
            c.execute("UPDATE app.staff SET line_case_id = NULL WHERE line_case_id = ANY(%s)", (ids,))
            c.execute("DELETE FROM app.cases WHERE id = ANY(%s)", (ids,))
        # 示範標籤：沒有真實個案在用就一起刪掉（有人拿去貼真實個案就留著）
        c.execute("DELETE FROM app.tags t WHERE t.name = ANY(%s) "
                  "AND NOT EXISTS (SELECT 1 FROM app.case_tags ct WHERE ct.tag_id = t.id)", (DEMO_TAGS,))
        fake = [r["id"] for r in c.execute("SELECT id FROM app.staff WHERE demo > 0")]
        if fake:
            c.execute("DELETE FROM app.memos WHERE staff_id = ANY(%s)", (fake,))
            c.execute("DELETE FROM app.flow_logs WHERE flow_id IN "
                      "(SELECT id FROM app.flows WHERE case_id IS NULL AND staff_id = ANY(%s))", (fake,))
            c.execute("DELETE FROM app.flows WHERE case_id IS NULL AND staff_id = ANY(%s)", (fake,))
            c.execute("DELETE FROM app.delegations WHERE from_staff = ANY(%s) OR to_staff = ANY(%s)", (fake, fake))
            c.execute("UPDATE app.appointments SET staff_id = NULL WHERE staff_id = ANY(%s)", (fake,))
        # 虛擬個管師沒有別的關聯就整個刪掉（有稽核紀錄或其他關聯就改成停用，留下紀錄）
        for sid in [r["id"] for r in c.execute("SELECT id FROM app.staff WHERE demo = 2")]:
            if c.execute("SELECT 1 FROM app.audit WHERE staff_id = %s LIMIT 1", (sid,)).fetchone():
                c.execute("UPDATE app.staff SET active = false WHERE id = %s", (sid,))
                continue
            try:
                with c.transaction():
                    c.execute("DELETE FROM app.staff WHERE id = %s", (sid,))
            except errors.ForeignKeyViolation:
                c.execute("UPDATE app.staff SET active = false WHERE id = %s", (sid,))
    return {"deleted_cases": n}


def create(pool: ConnectionPool, n_cases=100, months=7, seed=None) -> dict:
    """產生虛擬資料；已有虛擬資料會先刪除再重建。"""
    delete(pool)
    rnd = random.Random(seed)
    random.seed(rnd.random())
    t_now = clock["now"]()
    today = t_now.date()
    start = date(today.year, today.month, 1)
    for _ in range(months - 1):
        start = add_months(start, -1)
    hs = holiday_set(pool)
    keyin_days = wp(pool, "keyin_days")
    stats = {"cases": 0, "messages": 0, "notes": 0, "calls": 0, "appointments": 0, "plans": 0, "memos": 0}
    with pool.connection() as c:
        demo_id = ensure_demo_account(c)
        c.execute("UPDATE app.staff SET active = true WHERE id = %s", (demo_id,))
        staff_ids = [demo_id]
        for i, (name, role) in enumerate(STAFF):
            uname = f"demo-staff-{i + 1}"      # 含「-」，不會和真人帳號撞名
            row = c.execute("SELECT id FROM app.staff WHERE username = %s", (uname,)).fetchone()
            if row:
                c.execute("UPDATE app.staff SET active = true, demo = 2, display_name = %s WHERE id = %s", (name, row["id"]))
                staff_ids.append(row["id"])
            else:
                staff_ids.append(c.execute(
                    "INSERT INTO app.staff (username, display_name, role, demo, created_at) VALUES (%s, %s, %s, 2, %s) "
                    "RETURNING id", (uname, name, role, _ts(t_now))).fetchone()["id"])
        # 只用示範標籤（沒有就建立），不抽真實標籤；照名稱排序（同舊系統 SELECT id FROM tags 的名稱順序）
        for name in DEMO_TAGS:
            c.execute("INSERT INTO app.tags (name) VALUES (%s) ON CONFLICT (name) DO NOTHING", (name,))
        tags = [r["id"] for r in c.execute("SELECT id FROM app.tags WHERE name = ANY(%s) ORDER BY name COLLATE \"C\"",
                                           (DEMO_TAGS,))]
        used = set()
        rest = n_cases - DEMO_SHARE - UNASSIGNED
        owners = ([demo_id] * DEMO_SHARE + [staff_ids[1 + i % (len(staff_ids) - 1)] for i in range(rest)]
                  + [None] * UNASSIGNED)
        random.shuffle(owners)
        for k in range(n_cases):
            while True:
                elder = random.choice(SURNAMES) + random.choice(GIVEN_OLD)
                if elder not in used:
                    used.add(elder)
                    break
            owner = owners[k]
            new_case = random.random() < 0.15                       # 15% 是這 7 個月內才開的新案
            if new_case:
                created = start + timedelta(days=random.randint(20, (today - start).days - 5))
            else:
                created = start - timedelta(days=random.randint(30, 400))
            nick = random.choice(NICK)
            rel = random.choice(REL)
            status = "done" if random.random() < 0.06 else "open"
            cid = c.execute(
                "INSERT INTO app.cases (line_user_id, display_name, alias, status, owner_id, followed, created_at, demo) "
                "VALUES (%s, %s, %s, %s, %s, true, %s, 1) RETURNING id",
                (f"demo-{k + 1:03d}-{random.randrange(16 ** 6):06x}", f"{nick}（{rel}）", elder, status, owner,
                 _ts(_rnd_time(created)))).fetchone()["id"]
            stats["cases"] += 1
            if tags and random.random() < 0.5:
                for tid in random.sample(tags, min(len(tags), random.randint(1, 2))):
                    c.execute("INSERT INTO app.case_tags (case_id, tag_id) VALUES (%s, %s) ON CONFLICT DO NOTHING", (cid, tid))
            staff_of = owner or random.choice(staff_ids)
            first_day = max(start, created)

            # ---- 對話：每月 0～3 段 ----
            last_at, preview, unread = None, "", 0
            d = first_day
            while d <= today:
                for _ in range(random.choice([0, 1, 1, 2, 3])):
                    day = d + timedelta(days=random.randint(0, 27))
                    if day > today or day < first_day:
                        continue
                    t = _rnd_time(day, 7, 22)
                    if t > t_now:
                        continue
                    q = random.choice(ASK)
                    c.execute("INSERT INTO app.messages (case_id, direction, kind, text, created_at) VALUES (%s, %s, %s, %s, %s)",
                              (cid, "in", "text", q, _ts(t)))
                    stats["messages"] += 1
                    off = not is_workday(day, hs) or not 8 <= t.hour < 17
                    rt = t + timedelta(minutes=random.randint(1, 240))
                    if rt <= t_now and random.random() < 0.9:
                        if off:
                            c.execute("INSERT INTO app.messages (case_id, direction, kind, text, created_at) "
                                      "VALUES (%s, %s, %s, %s, %s)",
                                      (cid, "bot", "text", random.choice(BOT), _ts(t + timedelta(seconds=5))))
                        else:
                            c.execute("INSERT INTO app.messages (case_id, direction, staff_id, kind, text, created_at) "
                                      "VALUES (%s, %s, %s, %s, %s, %s)",
                                      (cid, "staff", staff_of, "text", random.choice(STAFF_REPLY), _ts(rt)))
                        stats["messages"] += 1
                        last_at, preview, unread = max(last_at or rt, rt), q, 0
                    else:
                        last_at, preview, unread = t, q, unread + 1
                d = add_months(d.replace(day=1), 1)
            if last_at:
                c.execute("UPDATE app.cases SET last_at = %s, last_preview = %s, unread = %s WHERE id = %s",
                          (_ts(last_at), preview[:60], unread if last_at > t_now - timedelta(days=10) else 0, cid))

            # ---- 記事 ----
            for _ in range(random.randint(0, 3)):
                t = _rnd_time(first_day + timedelta(days=random.randint(0, max(1, (today - first_day).days - 1))))
                if t <= t_now:
                    c.execute("INSERT INTO app.notes (case_id, staff_id, body, created_at, updated_at) VALUES (%s, %s, %s, %s, %s)",
                              (cid, staff_of, random.choice(NOTES), _ts(t), _ts(t)))
                    stats["notes"] += 1

            if status == "done" and random.random() < 0.5:
                continue                                              # 部分結案個案沒有後續工作紀錄

            # ---- 每月電訪：每通都記錄，有一通「完成」才算 ----
            m = first_day.replace(day=1)
            while m <= today:
                nxt = add_months(m, 1)
                this_month = m.year == today.year and m.month == today.month
                if this_month and random.random() < 0.35:
                    m = nxt
                    continue                                          # 本月還沒打
                tries = random.choices([1, 2, 3], [70, 22, 8])[0]
                day = _workday(m + timedelta(days=random.randint(1, 18)), hs)
                for i in range(tries):
                    if day >= nxt or day > today:
                        break
                    t = _rnd_time(day)
                    if t > t_now:
                        break
                    last = i == tries - 1
                    res = ("done" if random.random() < 0.95 else "other") if last else random.choice(
                        ["no_answer", "no_answer", "busy", "wrong"])
                    if this_month and last and random.random() < 0.15:
                        res = "no_answer"
                    keyed, late = None, None                          # AA02 登打照管系統：多數準時，近幾天有待登打，少數逾期
                    if res == "done":
                        k = add_workdays(day, random.choices([0, 1, 2, 3, 4, 5], [25, 35, 22, 10, 5, 3])[0], hs)
                        k = max(k, day)
                        if k <= today and not (day > today - timedelta(days=5) and random.random() < 0.5):
                            keyed = k.isoformat()
                            if k > add_workdays(day, keyin_days, hs):
                                late = random.choice(["個管師請假，回來後補登", "照管系統當天無法登入", "個案資料待確認後才登打"])
                    c.execute("INSERT INTO app.calls (case_id, staff_id, called_at, result, note, created_at, keyed_on, "
                              "keyin_late_reason) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                              (cid, staff_of, _ts(t), res, random.choice(CALL_NOTES[res]), _ts(t), keyed, late))
                    stats["calls"] += 1
                    day = _workday(day + timedelta(days=random.randint(1, 3)), hs)
                m = nxt

            # ---- 家訪／複評：每 6 個月一次 ----
            last_appt = {"id": None}                                  # 舊系統用 last_insert_rowid()

            def appt(kind, d0, status, plan_sent=None, plan_eff=None, created_by="staff", note="", place=None, person=""):
                t = _rnd_time(_workday(d0, hs), 9, 16).replace(minute=random.choice([0, 30]))
                last_appt["id"] = c.execute(
                    "INSERT INTO app.appointments (case_id, kind, person, starts_at, duration, place, note, staff_note, "
                    "status, created_by, staff_id, created_at, updated_at, plan_sent_on, plan_effective) "
                    "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id",
                    (cid, kind, person, _ts(t), 60 if kind != "review" else 90,
                     place or random.choice(PLACES), note, "", status, created_by, staff_of,
                     _ts(min(t, t_now) - timedelta(days=random.randint(3, 14))), _ts(min(t, t_now)),
                     plan_sent, plan_eff)).fetchone()["id"]
                stats["appointments"] += 1
                return t.date()

            def plan_dates(visit: date):
                late = random.random()
                if visit > today - timedelta(days=4) and late < 0.5:
                    return None, None                                 # 最近才家訪，計畫還沒送
                if visit > today - timedelta(days=20) and late < 0.12:
                    return None, None                                 # 逾期沒送（測試提醒）
                sent = add_workdays(visit, random.choices([1, 2, 3, 4, 5], [30, 35, 25, 7, 3])[0], hs)
                if sent > today:
                    return None, None
                eff = sent + timedelta(days=random.randint(3, 10)) if random.random() < 0.7 else None
                return sent.isoformat(), eff.isoformat() if eff and eff <= today + timedelta(days=10) else None

            def set_plan(ps, pe):
                c.execute("UPDATE app.appointments SET plan_sent_on = %s, plan_effective = %s WHERE id = %s",
                          (ps, pe, last_appt["id"]))

            visits = []
            if new_case:
                v = appt("new", created + timedelta(days=random.randint(2, 7)), "done", place="到府訪視",
                         note="新案首次訪視")
                ps, pe = plan_dates(v)
                set_plan(ps, pe)
                visits.append((v, pe))
                base = date.fromisoformat(pe) if pe else v
            else:
                r = random.random()
                if r < 0.08:
                    base = None                                       # 無前期資料
                else:
                    base = start - timedelta(days=random.randint(0, 180))
                    if r < 0.45:
                        c.execute("UPDATE app.cases SET plan_base = %s WHERE id = %s", (base.isoformat(), cid))
                    else:                                             # 7 個月前的家訪紀錄
                        kind = "review" if random.random() < 0.3 else "home"
                        ps = add_workdays(base, random.randint(1, 3), hs)
                        v = appt(kind, base, "done", plan_sent=ps.isoformat(),
                                 plan_eff=(ps + timedelta(days=5)).isoformat(),
                                 person="長照管理中心照專" if kind == "review" else "")
                        base = ps + timedelta(days=5)
            while base:
                due = add_months(base, HOME_EVERY_MONTHS)
                if due > today + timedelta(days=45):
                    break
                kind = "review" if random.random() < 0.3 else "home"
                person = "長照管理中心照專" if kind == "review" else ""
                note = "照管中心複評（算一次家訪）" if kind == "review" else "半年家訪"
                visit_day = due + timedelta(days=random.randint(-12, 10))
                if visit_day > today:
                    if random.random() < 0.6:                       # 已約訪
                        appt(kind, visit_day, "confirmed", person=person, note=note)
                    break
                if random.random() < 0.12:                            # 逾期還沒去
                    break
                v = appt(kind, visit_day, "done", person=person, note=note)
                ps, pe = plan_dates(v)
                set_plan(ps, pe)
                visits.append((v, pe))
                base = date.fromisoformat(pe) if pe else v
            # 其他行程：家屬申請、取消的
            if random.random() < 0.2:
                d0 = today + timedelta(days=random.randint(1, 25))
                appt("other", d0, "requested", created_by="user", note="家屬想當面討論照顧安排", place="機構辦公室")
            if random.random() < 0.1:
                d0 = start + timedelta(days=random.randint(10, 150))
                if d0 < today:
                    appt("other", d0, "cancelled", note="家屬臨時有事取消")

            # ---- 照顧計畫 ----
            for v, pe in visits[-2:]:
                items = random.sample(PLAN_ITEMS, random.randint(3, 5))
                body = (f"<h2>照顧計畫（{v.isoformat()} 訪視）</h2><h3>一、個案概況</h3>"
                        f"<p>{elder}，主要照顧者為{rel}。{random.choice(NOTES)}</p><h3>二、服務項目</h3><ol>"
                        + "".join(f"<li>{x}</li>" for x in items) + "</ol><h3>三、追蹤事項</h3><ul>"
                        f"<li>每月電訪確認服務使用狀況</li><li>下次家訪：{add_months(v, 6).isoformat()[:7]}</li></ul>")
                t = _ts(datetime.combine(v, datetime.min.time()) + timedelta(hours=16))
                c.execute("INSERT INTO app.plans (case_id, title, body, version, created_by, updated_by, created_at, updated_at) "
                          "VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                          (cid, f"{elder} 照顧計畫 {v.isoformat()[:7]}", body, 1, staff_of, staff_of, t, t))
                stats["plans"] += 1

        # ---- 流程待辦：新案、出院準備、派案 B單位、計畫異動、事件（各種倒數狀態都有）----
        demo_cases = [r["id"] for r in c.execute("SELECT id FROM app.cases WHERE demo = 1 AND owner_id IS NOT NULL ORDER BY id")]
        random.shuffle(demo_cases)

        def wd_back(n):
            d0 = today
            while n > 0:
                d0 -= timedelta(days=1)
                n -= is_workday(d0, hs)
            return d0.isoformat()

        def flow(kind, cid, start=None, data=None, person="", sid=None, logs=()):
            owner = sid or c.execute("SELECT owner_id FROM app.cases WHERE id = %s", (cid,)).fetchone()["owner_id"]
            fid = c.execute("INSERT INTO app.flows (kind, case_id, person, staff_id, start_on, data, note, created_by, "
                            "created_at, updated_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id",
                            (kind, cid, person, owner, start, json.dumps(data or {}, ensure_ascii=False),
                             "", owner, _ts(t_now), _ts(t_now))).fetchone()["id"]
            for at, who, planned, text in logs:
                c.execute("INSERT INTO app.flow_logs (flow_id, staff_id, at, who, planned_on, text, created_at) "
                          "VALUES (%s, %s, %s, %s, %s, %s, %s)",
                          (fid, owner, _ts(datetime.strptime(at, "%Y-%m-%d %H:%M")), who, planned, text, _ts(t_now)))
            stats["flows"] = stats.get("flows", 0) + 1
        if len(demo_cases) >= 9:
            k = iter(demo_cases)
            flow("new_case", None, wd_back(1), person="林阿明（新案）", sid=demo_id)
            flow("new_case", None, wd_back(2), person="黃秀英（新案）", sid=staff_ids[1 % len(staff_ids)])
            p1 = (today + timedelta(days=2)).isoformat()
            flow("discharge", next(k), data={"hospital": "桃園醫院", "planned_on": p1},
                 logs=[(f"{(today - timedelta(days=3)).isoformat()} 10:20", "出備護理師", (today - timedelta(days=1)).isoformat(), "預計出院"),
                       (f"{(today - timedelta(days=1)).isoformat()} 15:05", "出備護理師", p1, "病情變化，延後兩天出院")])
            a1 = (today - timedelta(days=1)).isoformat()
            flow("discharge", next(k), data={"hospital": "林口長庚", "planned_on": a1, "actual_on": a1},
                 logs=[(f"{(today - timedelta(days=4)).isoformat()} 09:40", "社工", a1, "")])
            flow("discharge", next(k), data={"hospital": "聖保祿醫院", "planned_on": (today - timedelta(days=1)).isoformat()})
            flow("refer_b", next(k), wd_back(3), {"items": [{"name": "居家服務 B單位", "done_on": today.isoformat()},
                                                          {"name": "交通接送 B單位", "done_on": None}]})
            flow("refer_b", next(k), wd_back(1), {"items": [{"name": "居家服務 B單位", "done_on": None}]})
            flow("plan_change", next(k), wd_back(2), {"items": [{"name": "通知居服 B單位", "done_on": None},
                                                              {"name": "通知個案家屬", "done_on": None}]})
            flow("event", next(k), today.isoformat(), {"type": "condition"})
            flow("event", next(k), today.isoformat(), {"type": "special"})

        # ---- 展示帳號與虛擬個管師的備忘錄 ----
        for sid in staff_ids:
            for _ in range(12 if sid == demo_id else 5):
                d0 = start + timedelta(days=random.randint(0, (today - start).days))
                title, items = random.choice(MEMO_TPL)
                t = _ts(_rnd_time(d0))
                c.execute("INSERT INTO app.memos (staff_id, memo_date, title, items, created_at, updated_at) "
                          "VALUES (%s, %s, %s, %s, %s, %s)", (sid, d0.isoformat(), title, json.dumps(items, ensure_ascii=False), t, t))
                stats["memos"] += 1
    stats["from"] = start.isoformat()
    return stats
