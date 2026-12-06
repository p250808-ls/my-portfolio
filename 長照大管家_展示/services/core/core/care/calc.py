"""照顧服務查詢與費用試算。

移植自舊專案 care_calc.py（2026-11-25 版本），**計算規則、文字、回傳格式完全照舊**，只把資料來源從
output/care.sqlite 換成 Postgres 的 care schema（db/migrations/*_care_reference.sql）。
和 SQLite 的差異都在 SQL 裡處理：
- SQLite 的 LIKE 對英文不分大小寫 → 用 ILIKE
- SQLite 的 rowid 順序 → 用 ord 欄位
- 碼別排序用 COLLATE "C"（同 SQLite 的二進位排序，定義在欄位上）

計算都由程式完成，LLM 只負責判斷要用哪個函式、從問題中抽出參數。
"""
import math
import re
from datetime import date

from psycopg_pool import ConnectionPool

IDENTITY = {1: "第一類（低收入戶、中低收入戶）", 2: "第二類（中低收入老人生活津貼或身障生活補助）", 3: "第三類（一般戶）"}
QUOTA_NAME = {"BC": "照顧及專業服務", "D": "交通接送服務", "G": "喘息服務", "A": "照顧管理及政策鼓勵服務"}
ZONE_CN = {1: "第一區", 2: "第二區", 3: "第三區", 4: "第四區"}
# 口語 → 照顧組合名稱用詞，讓「洗澡」也能找到「協助沐浴及洗頭」
SYNONYMS = {"洗澡": "沐浴", "煮飯": "餐食", "做飯": "餐食", "送餐": "餐食", "打掃": "家務", "家事": "家務",
            "看醫生": "就醫", "看病": "就醫", "接送": "交通接送", "日照": "日間照顧", "復健": "復能",
            "翻身": "基本日常照顧", "喘息": "喘息", "散步": "陪同外出",
            "洗澡椅": "沐浴椅", "浴室": "浴", "電動床": "居家用照顧床", "病床": "居家用照顧床",
            "走路": "助行", "拐杖": "拐杖", "樓梯": "樓梯", "防滑": "防滑", "門檻": "門檻"}
GENERIC_WORDS = ("居家無障礙環境改善", "居家無障礙", "無障礙", "輔具", "補助", "給付", "多少錢", "多少", "價格",
                 "費用", "上限", "金額", "服務", "申請", "長照", "的")
DISCLAIMER = "試算僅供參考，實際給付以照管專員評估及核定的照顧計畫為準。"
_TABLES = {"services", "assistive"}


def _like(s: str) -> str:
    """SQLite 的 LIKE 沒有跳脫字元，% 與 _ 照樣是萬用字元；這裡保持相同語意，不做跳脫。"""
    return f"%{s}%"


class CareDB:
    def __init__(self, pool: ConnectionPool):
        self.pool = pool
        self.stale = False          # 舊系統比對 chunk 雜湊判斷是否要重建；新系統的資料由 migration 管理，不會過期

    # ---------- 內部 ----------
    def _one(self, sql: str, params=()):
        with self.pool.connection() as conn:
            return conn.execute(sql, params).fetchone()

    def _all(self, sql: str, params=()) -> list:
        with self.pool.connection() as conn:
            return conn.execute(sql, params).fetchall()

    def _warn(self, out: dict) -> dict:
        if self.stale:
            out["warning"] = "來源資料已更新但資料庫尚未重建，請執行 python build_care_db.py"
        return out

    @staticmethod
    def _source(row) -> str:
        return f"{row['doc']} 第 {row['page']} 頁"

    # ---------- 查詢 ----------
    def _find(self, table: str, kw: str) -> list:
        assert table in _TABLES
        row = self._one(f"SELECT * FROM care.{table} WHERE upper(code)=upper(%s)", (kw,))
        if row:
            return [row]
        terms = {kw} | {v for k, v in SYNONYMS.items() if k in kw}
        # 模型常把整句當關鍵字（如「居家無障礙扶手補助」），去掉泛用詞、拆開空白後再比對
        core = kw
        for g in GENERIC_WORDS:
            core = core.replace(g, " ")
        terms |= {t for t in re.split(r"[\s、，,/]+", core) if len(t) >= 2}
        rows, seen = [], set()
        for col in ("name", "content"):          # 名稱命中優先，其次才是說明文字命中
            for t in terms:                      # set 的走訪順序同舊程式（同一個 Python 版本、同樣的字串）
                for r in self._all(f"SELECT * FROM care.{table} WHERE {col} ILIKE %s ORDER BY code", (_like(t),)):
                    if r["code"] not in seen:
                        seen.add(r["code"])
                        rows.append(r)
        return rows

    def _service_info(self, r, full: bool) -> dict:
        return {"type": "照顧組合", "code": r["code"], "name": r["name"],
                "price": r["price"], "price_remote": r["price_remote"],
                **({"price_note": r["price_note"]} if r["price_note"] else {}),
                "unit": r["unit"] or "見說明", "quota": QUOTA_NAME.get(r["quota_type"], r["quota_type"]),
                "needs_zone": r["quota_type"] == "D", "effective_from": r["effective_from"],
                "content": r["content"] if full else r["content"][:200], "source": self._source(r)}

    def _assistive_info(self, r, full: bool) -> dict:
        groups = [g for g, ok in (("第一組", r["group1"]), ("第二組", r["group2"])) if ok]
        out = {"type": r["kind"], "code": r["code"], "name": r["name"], "pay_method": r["pay_method"],
               "buy_cap": r["buy_cap"], "rent_cap_per_month": r["rent_cap"],
               "unit": r["unit"] or ("每月" if r["rent_cap"] and not r["buy_cap"] else "每件"),
               "min_years": r["min_years"], "groups": groups, "effective_from": r["effective_from"],
               "content": r["content"] if full else r["content"][:200], "source": self._source(r),
               "note": "金額是政府給付的價格上限，不是售價；實際補助還要扣部分負擔，並受該組三年額度限制。"}
        if r["price_note"]:
            out["price_note"] = r["price_note"]
        if r["target"]:
            out["target"] = r["target"]
        return out

    def search_services(self, keyword: str, limit: int = 8) -> dict:
        """同時查照顧組合（A、B、C、D、G 碼）與輔具及居家無障礙（E、F 碼）。"""
        kw = keyword.strip()
        svc, ast = self._find("services", kw), self._find("assistive", kw)
        full = len(svc) + len(ast) == 1
        results = ([self._service_info(r, full) for r in svc] + [self._assistive_info(r, full) for r in ast])[:limit]
        return self._warn({"keyword": keyword, "count": len(svc) + len(ast), "results": results})

    def get_quota(self, level: int, identity: int | None = None) -> dict:
        if level == 1:
            return {"error": "長照需要等級第一級不符合長照服務給付資格（給付對象為第二級至第八級）。"}
        if not 2 <= level <= 8:
            return {"error": "長照需要等級應為 2 到 8。"}
        name = lambda r: QUOTA_NAME.get(r["quota_type"], "輔具及居家無障礙環境改善服務") + (f"（{r['sub']}）" if r["sub"] else "")
        quotas = [{"item": name(r), "amount": r["amount"], "period": r["period"], "source": self._source(r)}
                  for r in self._all("SELECT * FROM care.quotas WHERE level=%s ORDER BY ord", (level,))]
        out = {"level": level, "quotas": quotas}
        if identity:
            out["identity"] = IDENTITY.get(identity, identity)
            out["copay_rates"] = [{"item": name(r), "rate_percent": r["rate"], "source": self._source(r)}
                                  for r in self._all("SELECT * FROM care.copay_rates WHERE level=%s AND identity=%s "
                                                     "ORDER BY ord", (level, identity))]
        return self._warn(out)

    def zone_of(self, county: str, district: str = "") -> dict:
        county = county.replace("台", "臺").strip()
        district = district.strip()
        rows = self._all("SELECT * FROM care.transport_zones WHERE county=%s AND district IN (%s, '') "
                         "ORDER BY district DESC", (county, district))
        if not rows:
            return {"error": f"分區表中找不到「{county}{district}」，請確認縣市名稱。"}
        r = rows[0]  # 有列名的偏遠鄉鎮市區優先於整個縣市的分區
        return {"county": county, "district": district, "zone": r["zone"], "zone_name": ZONE_CN[r["zone"]],
                "source": self._source(r)}

    # ---------- 試算 ----------
    def estimate_cost(self, level: int, identity: int, items: list, zone: int | None = None,
                      remote: bool = False, foreign_caregiver: bool = False) -> dict:
        """items：[{"code": "BA07", "times": 8}, ...]；B、C、D 碼視為一個月的次數，G 碼視為一年的次數。
        foreign_caregiver：聘僱外籍看護（第十條）→ 照顧及專業服務額度只給 30%，且不能使用居家照顧服務（BA 碼）。"""
        fc_rule = self._one("SELECT * FROM care.rules WHERE key='foreign_caregiver_rate'") if foreign_caregiver else None
        if level == 1 or not 2 <= level <= 8:
            return {"error": "長照需要等級應為第二級到第八級（第一級不符合給付資格）。"}
        if identity not in IDENTITY:
            return {"error": "長照身分別應為 1（低收／中低收）、2（中低老人津貼或身障補助）或 3（一般戶）。"}
        lines, groups, errors, sources = [], {}, [], set()
        today = date.today().isoformat()
        for it in items:
            code, times = str(it.get("code", "")).strip(), int(it.get("times", 0))
            r = self._one("SELECT * FROM care.services WHERE upper(code)=upper(%s)", (code,))
            if not r:
                errors.append(f"找不到碼別 {code}，可先用 search_services 查詢")
                continue
            if times <= 0:
                errors.append(f"{code} 的次數必須大於 0")
                continue
            if fc_rule and r["code"].upper().startswith("BA"):
                errors.append(f"{r['code']} {r['name']} 屬居家照顧服務，聘僱外籍看護時不能使用（{self._source(fc_rule)}）")
                continue
            price = r["price_remote"] if remote else r["price"]
            if price is None:
                errors.append(f"{r['code']} {r['name']} 的價格為「{r['price_note']}」，無法試算，請洽所在縣市長照管理中心")
                continue
            sources.add(self._source(r))
            line = {"code": r["code"], "name": r["name"], "unit_price": price, "unit": r["unit"] or "見說明",
                    "times": times, "subtotal": price * times}
            if r["effective_from"] > today:
                line["note"] = f"此項目自 {r['effective_from']} 起施行"
            lines.append(line)
            groups.setdefault(r["quota_type"], []).append(line)
        if "D" in groups and zone not in ZONE_CN:
            return {"error": "交通接送（D 碼）需要知道交通分區 1～4，可先用 zone_of 依縣市查詢。", "need": "zone"}

        summary, total_user, total_gov = [], 0, 0
        for qt, ls in groups.items():
            total = sum(x["subtotal"] for x in ls)
            if qt == "A":  # 照顧管理及政策鼓勵服務：不扣額度、免部分負擔
                summary.append({"item": QUOTA_NAME["A"], "total": total, "quota": None, "covered": total,
                                "copay_rate": 0, "copay": 0, "over_quota": 0, "user_pay": 0, "gov_pay": total,
                                "period": "依次數"})
                total_gov += total
                continue
            sub = ZONE_CN[zone] if qt == "D" else ""
            q = self._one("SELECT * FROM care.quotas WHERE level=%s AND quota_type=%s AND sub=%s", (level, qt, sub))
            c = self._one("SELECT * FROM care.copay_rates WHERE level=%s AND quota_type=%s AND sub=%s AND identity=%s",
                          (level, qt, sub, identity))
            if not (q and c):
                errors.append(f"{QUOTA_NAME.get(qt, qt)} 查無第 {level} 級的額度或部分負擔比率")
                continue
            sources.update({self._source(q), self._source(c)})
            quota = q["amount"]
            if fc_rule and qt == "BC":
                quota = math.floor(quota * fc_rule["value"] / 100)
                sources.add(self._source(fc_rule))
            covered = min(total, quota)
            copay = math.floor(covered * c["rate"] / 100)  # 附表五備註：小數點後無條件捨去
            over = total - covered
            summary.append({"item": QUOTA_NAME[qt] + (f"（{sub}）" if sub else ""), "quota_type": qt, "total": total,
                            "quota": quota, "period": q["period"], "covered": covered, "remaining": quota - covered,
                            "copay_rate": c["rate"], "copay": copay, "over_quota": over,
                            "user_pay": copay + over, "gov_pay": covered - copay})
            total_user += copay + over
            total_gov += covered - copay

        return self._warn({
            "level": level, "identity": IDENTITY[identity], "price_type": "原民區或離島價格" if remote else "一般價格",
            "lines": lines, "summary": summary, "user_pay_total": total_user, "gov_pay_total": total_gov,
            "errors": errors,
            "notes": ([f"已套用聘僱外籍看護規定：{fc_rule['note']}。外籍看護休假或請假期間，另可依規定申請喘息服務。"]
                      if fc_rule else []) + [
                      "B、C、D 碼以每月使用次數計算，G 碼（喘息）以一年額度計算。",
                      "部分負擔依附表五以小數點後無條件捨去；實際依每次服務分別計算，可能有幾元差異。",
                      "超過額度的部分須全額自費。", DISCLAIMER],
            "sources": sorted(sources)})

    def estimate_assistive(self, level: int, identity: int, group: int, items: list) -> dict:
        """輔具及居家無障礙試算。items：[{"code", "qty", "mode": "buy"/"rent", "months", "actual_price"}]。
        group：1＝第一組（附表四全部項目，三年 4 萬）、2＝第二組（指定項目，三年 6 萬，其中 F 碼以 2 萬為限），擇一申請。"""
        if level == 1 or not 2 <= level <= 8:
            return {"error": "長照需要等級應為第二級到第八級（第一級不符合給付資格）。"}
        if identity not in IDENTITY:
            return {"error": "長照身分別應為 1（低收／中低收）、2（中低老人津貼或身障補助）或 3（一般戶）。"}
        if group not in (1, 2):
            return {"error": "請指定第一組或第二組（兩組擇一申請），不確定時可兩組各試算一次比較。", "need": "group"}
        sub = "第一組" if group == 1 else "第二組"
        lines, errors, sources = [], [], set()
        claim_total = over_cap_total = home_mod = 0
        for it in items:
            code = str(it.get("code", "")).strip().upper()
            r = self._one("SELECT * FROM care.assistive WHERE upper(code)=%s", (code,))
            if not r:
                errors.append(f"找不到輔具或居家無障礙碼別 {code}，可先用 search_services 查詢")
                continue
            if not r[f"group{group}"]:
                errors.append(f"{r['code']} {r['name']} 不屬於{sub}給付項目")
                continue
            mode = it.get("mode") or ("buy" if r["buy_cap"] else "rent")
            cap = r["buy_cap"] if mode == "buy" else r["rent_cap"]
            if cap is None:
                how = "購置" if mode == "buy" else "租賃"
                errors.append(f"{r['code']} {r['name']}：" + (r["price_note"] or f"不提供{how}（給付方式：{r['pay_method']}）"))
                continue
            qty = max(1, int(it.get("qty") or 1))
            months = max(1, int(it.get("months") or 1)) if mode == "rent" else 1
            actual = it.get("actual_price")
            unit_claim = min(int(actual), cap) if actual else cap
            claim = unit_claim * qty * months
            over_cap = max(0, int(actual) - cap) * qty * months if actual else 0
            sources.add(self._source(r))
            lines.append({"code": r["code"], "name": r["name"], "mode": "購置" if mode == "buy" else "租賃（每月）",
                          "cap": cap, "unit": r["unit"] or ("每月" if mode == "rent" else "每件"),
                          "qty": qty, "months": months if mode == "rent" else None,
                          "price_used": actual or f"以給付上限 {cap} 元計算",
                          "claimable": claim, "over_cap_self_pay": over_cap, "min_years": r["min_years"]})
            claim_total += claim
            over_cap_total += over_cap
            if r["kind"] == "居家無障礙":
                home_mod += claim
        if not lines:
            return self._warn({"error": "沒有可試算的項目", "errors": errors})

        notes = []
        cut = 0
        if group == 2:
            rule = self._one("SELECT * FROM care.rules WHERE key='group2_home_mod_cap'")
            if home_mod > rule["value"]:
                cut = home_mod - rule["value"]
                notes.append(f"第二組的居家無障礙（F 碼）三年以 {rule['value']:,} 元為限，超過的 {cut:,} 元須自費。")
            sources.add(self._source(rule))
        q = self._one("SELECT * FROM care.quotas WHERE level=%s AND quota_type='EF' AND sub=%s", (level, sub))
        c = self._one("SELECT * FROM care.copay_rates WHERE level=%s AND quota_type='EF' AND identity=%s "
                      "ORDER BY ord LIMIT 1", (level, identity))
        sources.update({self._source(q), self._source(c)})
        covered = min(claim_total - cut, q["amount"])
        copay = math.floor(covered * c["rate"] / 100)
        over_quota = claim_total - cut - covered
        user_pay = copay + over_quota + cut + over_cap_total
        return self._warn({
            "level": level, "identity": IDENTITY[identity], "group": sub,
            "quota": q["amount"], "quota_period": q["period"], "lines": lines,
            "claimable_total": claim_total, "covered": covered, "copay_rate": c["rate"], "copay": copay,
            "over_quota": over_quota, "home_mod_cap_cut": cut, "over_cap_self_pay": over_cap_total,
            "gov_pay_total": covered - copay, "user_pay_total": user_pay, "errors": errors,
            "notes": notes + [
                "額度是三年累計，若三年內已用過部分額度，可用金額會更少。",
                "未提供實際價格時以給付上限計算；實際價格超過上限的部分須自費。",
                "購置項目在最低使用年限內不得重複申請；項目須經評估（部分可由輔具供應人員逕行提供）。",
                "第一組、第二組擇一申請，自 115 年 7 月 1 日起施行。", DISCLAIMER],
            "sources": sorted(sources)})

    # ---------- 網頁試算器（LIFF）用 ----------
    def catalog(self) -> dict:
        """試算表單需要的選項：可選的照顧組合、輔具項目、縣市與偏遠鄉鎮。"""
        services = [{"code": r["code"], "name": r["name"], "quota_type": r["quota_type"], "price": r["price"],
                     "price_remote": r["price_remote"], "unit": r["unit"] or ""}
                    for r in self._all("SELECT * FROM care.services WHERE price IS NOT NULL AND quota_type IN "
                                       "('BC','G') ORDER BY code")]
        assistive = [{"code": r["code"], "name": r["name"], "kind": r["kind"], "pay_method": r["pay_method"],
                      "buy_cap": r["buy_cap"], "rent_cap": r["rent_cap"], "unit": r["unit"] or "",
                      "min_years": r["min_years"], "group1": bool(r["group1"]), "group2": bool(r["group2"])}
                     for r in self._all("SELECT * FROM care.assistive WHERE buy_cap IS NOT NULL OR rent_cap IS NOT NULL "
                                        "ORDER BY code")]
        counties = {}
        for r in self._all('SELECT county, district FROM care.transport_zones ORDER BY county COLLATE "C", '
                           'district COLLATE "C"'):
            counties.setdefault(r["county"], [])
            if r["district"]:
                counties[r["county"]].append(r["district"])
        return {"identities": IDENTITY, "services": services, "assistive": assistive, "counties": counties,
                "stale": self.stale}

    def calculate(self, level: int, identity: int, foreign: bool = False, county: str = "", district: str = "",
                  remote: bool = False, items: list | None = None, ef_group: int | None = None,
                  ef_items: list | None = None) -> dict:
        """一次算完表單的四個區塊：照顧及專業服務＋喘息、輔具及居家無障礙、交通接送額度。"""
        out = {"care": None, "assist": None, "transport": None}
        items = [it for it in (items or []) if it.get("code") and int(it.get("times") or 0) > 0]
        if items:
            out["care"] = self.estimate_cost(level, identity, items, None, remote, foreign)
        ef_items = [it for it in (ef_items or []) if it.get("code")]
        if ef_items and ef_group in (1, 2):
            out["assist"] = self.estimate_assistive(level, identity, ef_group, ef_items)
        if county and 2 <= level <= 8:
            z = self.zone_of(county, district)
            if "zone" in z:
                sub = ZONE_CN[z["zone"]]
                q = self._one("SELECT * FROM care.quotas WHERE level=%s AND quota_type='D' AND sub=%s", (level, sub))
                c = self._one("SELECT * FROM care.copay_rates WHERE level=%s AND quota_type='D' AND sub=%s "
                              "AND identity=%s", (level, sub, identity))
                if q and c:
                    out["transport"] = {"zone_name": sub, "quota": q["amount"], "period": q["period"],
                                        "copay_rate": c["rate"], "max_copay": math.floor(q["amount"] * c["rate"] / 100),
                                        "source": self._source(q)}
            else:
                out["transport"] = z
        return self._warn(out)


# ---------- OpenAI function calling（定義原樣搬自舊專案）----------
TOOLS = [
    {"type": "function", "name": "search_services",
     "description": "用碼別（如 BA07、FA22）或關鍵字（如 洗澡、陪同就醫、日照、扶手、輪椅）查詢："
                    "照顧組合（A、B、C、D、G 碼）的價格與使用限制，以及輔具和居家無障礙環境改善（E、F 碼）的"
                    "租賃／購置給付上限、最低使用年限與可申請的組別。",
     "parameters": {"type": "object", "properties": {
         "keyword": {"type": "string", "description": "碼別或服務關鍵字"}},
         "required": ["keyword"], "additionalProperties": False}},
    {"type": "function", "name": "get_quota",
     "description": "查長照需要等級（CMS 2~8 級）的各項給付額度；提供身分別時一併回傳部分負擔比率。",
     "parameters": {"type": "object", "properties": {
         "level": {"type": "integer", "description": "長照需要等級 1~8"},
         "identity": {"type": ["integer", "null"], "description": "長照身分別：1 低收/中低收、2 中低老人津貼或身障補助、3 一般戶；不知道就給 null"}},
         "required": ["level", "identity"], "additionalProperties": False}},
    {"type": "function", "name": "zone_of",
     "description": "依縣市與鄉鎮市區查交通接送服務的給付分區（第一區~第四區）。",
     "parameters": {"type": "object", "properties": {
         "county": {"type": "string", "description": "縣市，如 新北市"},
         "district": {"type": "string", "description": "鄉鎮市區，如 烏來區；不知道就給空字串"}},
         "required": ["county", "district"], "additionalProperties": False}},
    {"type": "function", "name": "estimate_cost",
     "description": "試算每月長照服務費用：政府給付多少、民眾自付多少（含部分負擔與超額自費）。需要等級、身分別與各服務碼的每月次數；資訊不足時先向使用者詢問，不要自行假設。",
     "parameters": {"type": "object", "properties": {
         "level": {"type": "integer", "description": "長照需要等級 2~8"},
         "identity": {"type": "integer", "description": "1 低收/中低收、2 中低老人津貼或身障補助、3 一般戶"},
         "items": {"type": "array", "description": "服務項目與每月次數（喘息 G 碼為一年次數）",
                   "items": {"type": "object", "properties": {
                       "code": {"type": "string"}, "times": {"type": "integer"}},
                       "required": ["code", "times"], "additionalProperties": False}},
         "zone": {"type": ["integer", "null"], "description": "交通分區 1~4，有 D 碼時必填，否則 null"},
         "remote": {"type": "boolean", "description": "是否在原民區或離島接受服務"},
         "foreign_caregiver": {"type": "boolean", "description": "是否聘僱外籍看護（額度只給 30%，且不能用居家照顧 BA 碼）；不知道就給 false"}},
         "required": ["level", "identity", "items", "zone", "remote", "foreign_caregiver"], "additionalProperties": False}},
    {"type": "function", "name": "estimate_assistive",
     "description": "試算輔具與居家無障礙環境改善（E、F 碼）的補助與自付金額。第一組（三年 4 萬，附表四全部項目）"
                    "與第二組（三年 6 萬，指定項目，其中居家無障礙以 2 萬為限）擇一申請；使用者沒指定組別時，"
                    "先試算第二組（若項目都屬第二組），必要時再試算第一組比較。",
     "parameters": {"type": "object", "properties": {
         "level": {"type": "integer", "description": "長照需要等級 2~8"},
         "identity": {"type": "integer", "description": "1 低收/中低收、2 中低老人津貼或身障補助、3 一般戶"},
         "group": {"type": "integer", "description": "1＝第一組、2＝第二組"},
         "items": {"type": "array", "items": {"type": "object", "properties": {
             "code": {"type": "string"},
             "qty": {"type": "integer", "description": "數量；FA22 固定式扶手以每十公分為一單位"},
             "mode": {"type": ["string", "null"], "enum": ["buy", "rent", None], "description": "購置或租賃；null 依項目預設"},
             "months": {"type": ["integer", "null"], "description": "租賃月數，購置給 null"},
             "actual_price": {"type": ["integer", "null"], "description": "每單位實際價格；不知道給 null（以上限計算）"}},
             "required": ["code", "qty", "mode", "months", "actual_price"], "additionalProperties": False}}},
         "required": ["level", "identity", "group", "items"], "additionalProperties": False}},
]


def call_tool(db: CareDB, name: str, args: dict) -> dict:
    fn = {"search_services": db.search_services, "get_quota": db.get_quota, "zone_of": db.zone_of,
          "estimate_cost": db.estimate_cost, "estimate_assistive": db.estimate_assistive}.get(name)
    if not fn:
        return {"error": f"未知的工具 {name}"}
    try:
        return fn(**args)
    except (TypeError, ValueError) as e:
        return {"error": f"參數錯誤：{e}"}
