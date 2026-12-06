"""LINE Flex Message 卡片。

**原樣擷取自舊專案 line_flex.py**（2026-11-25 版，commit c632b35），只改了這段說明；
tests/test_linebot_parity.py 會用同一批輸入比對新舊輸出完全相同。要改卡片時，先改測試的預期再改這裡。

刻意和舊系統不同（2026-11-28 使用者要求）：綠色系改成網頁的藍染色票（apps/web/src/styles.css 的 :root）；
分類標籤的其他色相（橘、藍、紫、紅、灰）不變。比對測試用 LEGACY_COLORS 把新顏色換回舊的再逐字比對。
"""
import re

LEGACY_COLORS = {  # 新顏色：舊系統的顏色（只給新舊比對測試用）
    "#24566E": "#0B7A5C",
    "#1B4254": "#075C45",
    "#E4ECEF": "#E3F3ED",
    "#D3E2E9": "#D7EFE6",
    "#EDF1F2": "#EEF3F1",
    "#24282B": "#1F2A27",
    "#5E6266": "#6B7773",
    "#E3DED3": "#E3E8E6",
    "#EFEDE7": "#EEF1F0",
    "#F3F1EB": "#F2F4F3",
    "#8A5A14": "#B45309",
    "#F6EEDB": "#FFF4E5",
}
BRAND, BRAND_DARK, SOFT = "#24566E", "#1B4254", "#E4ECEF"
# 字級：比 LINE 內建 md(16)／sm(14)／xs(13)／lg(19) 各放大一點，所有卡片共用
BODY, SUB, SMALL, TITLE = "17px", "15px", "14px", "20px"
INK, MUTED, LINE_C, WARN, WARN_BG = "#24282B", "#5E6266", "#E3DED3", "#8A5A14", "#F6EEDB"
TAGS = {  # 標籤名稱：(底色, 字色)
    "查價格": ("#E4ECEF", "#24566E"), "算費用": ("#FFEBDD", "#C2410C"), "問法規": ("#E5EEFB", "#1D4ED8"),
    "輔具補助": ("#EFE7FB", "#6D28D9"), "喘息服務": ("#E4ECEF", "#24566E"), "交通接送": ("#FDE7EC", "#BE123C"),
    "我的資料": ("#EEF0F2", "#4B5563"),
}


def _t(text, **kw):
    return {"type": "text", "text": str(text) if str(text) else " ", "wrap": True, **kw}


def _money(n):
    return "—" if n is None else f"{int(n):,} 元"


def _header(title, subtitle="", color=BRAND):
    contents = [_t(title, size="xl", weight="bold", color="#FFFFFF")]
    if subtitle:
        contents.append(_t(subtitle, size=SUB, color="#D3E2E9", margin="xs"))
    return {"type": "box", "layout": "vertical", "backgroundColor": color, "paddingAll": "16px",
            "paddingBottom": "14px", "contents": contents}


def _small_footer(lines):
    """出處、免責聲明等小字。"""
    lines = [l for l in lines if l]
    if not lines:
        return []
    return [{"type": "separator", "margin": "lg", "color": LINE_C}] + \
           [_t(l, size=SMALL, color=MUTED, margin="md" if i == 0 else "xs") for i, l in enumerate(lines)]


def _button(label, uri=None, text=None, primary=True):
    action = {"type": "uri", "label": label, "uri": uri} if uri else {"type": "message", "label": label, "text": text}
    return {"type": "button", "action": action, "style": "primary" if primary else "secondary",
            "color": BRAND if primary else "#EDF1F2", "height": "sm"}


# ---------------------------------------------------------------------
def help_bubble(calc_url=""):
    examples = [
        ("查價格", "協助沐浴一次多少錢？"),
        ("算費用", "CMS 5 級一般戶，每週洗澡 2 次自付多少？"),
        ("問法規", "家裡請外籍看護還能用長照嗎？"),
        ("輔具補助", "浴室扶手補助多少？"),
        ("喘息服務", "喘息服務一年可以用多少？"),
        ("交通接送", "就醫交通接送的額度怎麼算？"),
        ("我的資料", "我的資料"),
    ]
    rows = []
    for tag, q in examples:
        bg, fg = TAGS[tag]
        rows.append({
            "type": "box", "layout": "horizontal", "spacing": "md", "margin": "md", "alignItems": "center",
            "action": {"type": "message", "label": tag, "text": q},
            "contents": [
                {"type": "box", "layout": "vertical", "backgroundColor": bg, "cornerRadius": "8px",
                 "paddingTop": "7px", "paddingBottom": "7px", "width": "96px", "flex": 0,
                 "contents": [_t(tag, size=BODY, weight="bold", color=fg, align="center")]},
                _t(f"「{q}」", size=BODY, color=INK, flex=1),
            ]})
    footer = [_button("開啟費用試算", uri=calc_url)] if calc_url.startswith("http") else []
    footer.append(_button("撥打長照專線 1966", uri="tel:1966", primary=False))
    return {
        "type": "bubble", "size": "giga",
        "header": _header("長照小幫手", "長照服務、費用試算、法規查詢"),
        "body": {"type": "box", "layout": "vertical", "paddingAll": "16px", "contents": [
            _t("直接用說的就可以問我，點下面的例子也可以。", size=BODY, color=MUTED),
            _t("可以這樣問", size=TITLE, weight="bold", color="#C2410C", margin="lg"),
            *rows,
            *_small_footer(["輸入「清除我的資料」可刪除記住的資訊。",
                            "回答僅供參考，實際以照管專員評估為準。"]),
        ]},
        "footer": {"type": "box", "layout": "vertical", "spacing": "sm", "paddingAll": "12px", "contents": footer},
    }


def family_help_bubble(calc_url="", ask_url=""):
    """民眾版說明卡：問題一律留言給個管師（不由機器人查法規回答）。"""
    items = [("問題詢問", "點下方選單「問題詢問」寫下問題，個管師會在上班時間回覆您。"),
             ("費用試算", "算算每個月使用長照服務大約要自付多少。"),
             ("家訪紀錄", "查看歷年已確認、已完成的訪視時間。")]
    rows = [{"type": "box", "layout": "vertical", "margin": "md", "contents": [
        _t(t, size=BODY, weight="bold", color=BRAND), _t(d, size=SUB, color=INK, margin="xs")]} for t, d in items]
    footer = []
    if ask_url.startswith("http"):
        footer.append(_button("問題詢問", uri=ask_url))
    if calc_url.startswith("http"):
        footer.append(_button("開啟費用試算", uri=calc_url, primary=not footer))
    footer.append(_button("撥打長照專線 1966", uri="tel:1966", primary=False))
    return {
        "type": "bubble", "size": "giga",
        "header": _header("長照小幫手", "和個管師聯絡、費用試算、家訪紀錄"),
        "body": {"type": "box", "layout": "vertical", "paddingAll": "16px", "contents": [
            _t("請使用下方選單的功能：", size=BODY, color=MUTED), *rows,
            *_small_footer(["直接在聊天室打字也會轉給個管師。", "輸入「清除我的資料」可刪除記住的資訊。"]),
        ]},
        "footer": {"type": "box", "layout": "vertical", "spacing": "sm", "paddingAll": "12px", "contents": footer},
    }


# ---------------------------------------------------------------------
LABELS = {"ask_knowledge_base": "法規查詢", "search_services": "服務與價格", "get_quota": "額度查詢",
          "estimate_cost": "費用試算", "estimate_assistive": "輔具試算", "zone_of": "交通分區"}


def answer_bubble(text, tools=()):
    """模型的純文字回答 → 卡片：條列成點、出處與免責聲明移到底部小字。"""
    body, foot = [], []
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            if body and body[-1].get("type") != "filler":
                body.append({"type": "filler"})
            continue
        if re.match(r"^(出處|資料來源|來源)[:：]", line) or re.match(r"^(試算僅供參考|以上資訊僅供參考|回答僅供參考)", line):
            foot.append(line)
            continue
        if line.startswith(("・", "•", "‧")):
            body.append({"type": "box", "layout": "horizontal", "spacing": "sm", "margin": "sm", "contents": [
                _t("●", size="xxs", color=BRAND, flex=0, offsetTop="7px"),
                _t(line.lstrip("・•‧ ").strip(), size=BODY, color=INK, flex=1)]})
        else:
            body.append(_t(line, size=BODY, color=INK, margin="md" if body else "none"))
    # filler 只用來分段，不能放在頭尾
    while body and body[-1].get("type") == "filler":
        body.pop()
    body = [b if b.get("type") != "filler" else {"type": "separator", "margin": "md", "color": "#FFFFFF"} for b in body]
    label = next((LABELS[t] for t in tools if t in LABELS), "長照小幫手")
    sub = "長照小幫手" if label != "長照小幫手" else ""
    # 與試算卡同一版型：最寬的 giga、綠色標題列
    return {"type": "bubble", "size": "giga",
            "header": _header(label, sub),
            "body": {"type": "box", "layout": "vertical", "paddingAll": "16px",
                     "contents": [{"type": "box", "layout": "vertical",
                                   "contents": body or [_t(text, size=BODY, color=INK)]},
                                  *_small_footer(foot)]}}


# ---------------------------------------------------------------------
def _kv(k, v, bold=False, color=INK):
    return {"type": "box", "layout": "horizontal", "margin": "sm", "contents": [
        _t(k, size=BODY, color=MUTED, flex=5),
        _t(v, size=BODY, color=color, weight="bold" if bold else "regular", align="end", flex=4)]}


def _big(label, amount, note=""):
    return {"type": "box", "layout": "vertical", "backgroundColor": SOFT, "cornerRadius": "10px", "paddingAll": "12px",
            "contents": [_t(label, size=SUB, color=BRAND),
                         _t(_money(amount), size="3xl", weight="bold", color=BRAND),
                         *([_t(note, size=SUB, color=MUTED)] if note else [])]}


def _warns(msgs):
    return [{"type": "box", "layout": "vertical", "backgroundColor": WARN_BG, "cornerRadius": "8px",
             "paddingAll": "10px", "margin": "md", "contents": [_t(m, size=SUB, color=WARN)]} for m in msgs]


def _footer_button(calc_url):
    if not calc_url.startswith("http"):
        return None
    return {"type": "box", "layout": "vertical", "paddingAll": "12px",
            "contents": [_button("用試算器調整項目", uri=calc_url, primary=False)]}


def _item(name, detail, amount):
    """明細一列：上面是項目名稱，下面左邊「單價 × 次數」、右邊小計。"""
    return {"type": "box", "layout": "vertical", "margin": "md", "contents": [
        _t(name, size=BODY, color=INK),
        {"type": "box", "layout": "horizontal", "contents": [
            _t(detail, size=SUB, color=MUTED, flex=3),
            _t(_money(amount), size=BODY, color=INK, weight="bold", align="end", flex=2)]}]}


def _section(title):
    return [{"type": "separator", "margin": "xl", "color": LINE_C},
            _t(title, size=TITLE, weight="bold", color=INK, margin="lg")]


def _code_group(code):
    head = code[:1].upper()
    return {"B": "BC", "C": "BC", "G": "G", "A": "A", "D": "D"}.get(head, head)


def calc_bubble(r, calc_url="", transport=None):
    """estimate_cost 的結果 → 卡片：自付金額、逐項明細、額度與部分負擔，另可附交通接送額度。"""
    summ = r.get("summary") or []
    bc = next((s for s in summ if s.get("quota_type") == "BC"), None)
    g = next((s for s in summ if s.get("quota_type") == "G"), None)
    main = bc or (summ[0] if summ else None)
    per = {"月": "每月", "一年": "每年"}.get(main.get("period"), "") if main else ""
    note = f"政府給付 {_money(main['gov_pay'])}" if main else ""
    if bc and g:
        note += f"｜喘息每年自付 {_money(g['user_pay'])}"
    body = [_big(f"{per}自付金額", main["user_pay"] if main else None, note)]
    lines = r.get("lines") or []
    titles = {"BC": "照顧及專業服務", "G": "喘息服務", "A": "政策鼓勵服務（免費）"}
    for s in summ:
        qt = s.get("quota_type") or "A"
        period = {"月": "每月", "一年": "每年"}.get(s.get("period"), "")
        body += _section(titles.get(qt, s["item"]) + (f"（{period}）" if period else ""))
        for l in [l for l in lines if _code_group(l["code"]) == qt][:10]:
            unit = l.get("unit") or ""
            detail = f"{l['unit_price']:,} 元 × {l['times']}" +                 (" 次" if unit in ("見說明", "") else f"（{unit}為一單位）")
            body.append(_item(f"{l['code']} {l['name']}", detail, l["subtotal"]))
        body.append({"type": "separator", "margin": "lg", "color": LINE_C})
        if s.get("quota") is not None:
            body.append(_kv(f"額度上限（{period or s['period']}）", _money(s["quota"])))
        body.append(_kv("試算合計", _money(s["total"])))
        if s.get("quota") is not None:
            body.append(_kv("剩餘額度", _money(s.get("remaining"))))
        body.append(_kv(f"部分負擔 {s['copay_rate']}%", _money(s["copay"])))
        if s.get("over_quota"):
            body.append(_kv("超出額度（全額自費）", _money(s["over_quota"]), color=WARN))
        body.append(_kv("自付合計", _money(s["user_pay"]), bold=True, color=BRAND))
    if transport and transport.get("zone_name"):
        body += _section("交通接送（就醫）")
        body += [_kv("交通分區", transport["zone_name"]),
                 _kv("額度上限（每月）", _money(transport["quota"])),
                 _kv("部分負擔比例", f"{transport['copay_rate']}%")]
    body += _warns(r.get("errors") or [])
    body += _warns([n for n in (r.get("notes") or []) if n.startswith("已套用")])
    src = "出處：" + "；".join(r.get("sources") or []) if r.get("sources") else ""
    body += _small_footer([src, "試算僅供參考，實際以照管專員核定為準。"])
    bubble = {"type": "bubble", "size": "giga",
              "header": _header("長照費用試算", f"第 {r.get('level')} 級｜{r.get('identity', '')}｜{r.get('price_type', '')}"),
              "body": {"type": "box", "layout": "vertical", "paddingAll": "16px", "contents": body}}
    fb = _footer_button(calc_url)
    if fb:
        bubble["footer"] = fb
    return bubble


def assist_bubble(r, calc_url=""):
    """estimate_assistive 的結果 → 卡片。"""
    body = [_big("三年內自付金額", r.get("user_pay_total"), f"政府給付 {_money(r.get('gov_pay_total'))}")]
    body += _section(f"輔具及居家無障礙（{r.get('group')}）")
    for l in (r.get("lines") or [])[:10]:
        unit = l.get("unit") or ""
        unit = "件" if unit in ("每件", "", "一月") else unit.lstrip("每")
        detail = (f"每月 {l['cap']:,} 元 × {l['qty']} × {l['months']} 個月" if l.get("months")
                  else f"上限 {l['cap']:,} 元 × {l['qty']} {unit}")
        body.append(_item(f"{l['code']} {l['name']}", detail, l["claimable"]))
    body += [{"type": "separator", "margin": "lg", "color": LINE_C},
             _kv("額度上限（三年）", _money(r.get("quota"))),
             _kv("可申請合計", _money(r.get("claimable_total"))),
             _kv(f"部分負擔 {r.get('copay_rate')}%", _money(r.get("copay")))]
    if r.get("home_mod_cap_cut"):
        body.append(_kv("超過居家無障礙 2 萬上限", _money(r["home_mod_cap_cut"]), color=WARN))
    if r.get("over_quota"):
        body.append(_kv("超出三年額度", _money(r["over_quota"]), color=WARN))
    body.append(_kv("自付合計", _money(r.get("user_pay_total")), bold=True, color=BRAND))
    body += _warns(r.get("errors") or [])
    src = "出處：" + "；".join(r.get("sources") or []) if r.get("sources") else ""
    body += _small_footer(["以給付上限計算，實際售價較高時差額自付；第一組、第二組擇一申請。", src,
                           "試算僅供參考，實際以照管專員核定為準。"])
    bubble = {"type": "bubble", "size": "giga",
              "header": _header("輔具及居家無障礙試算", f"第 {r.get('level')} 級｜{r.get('identity', '')}｜{r.get('group', '')}"),
              "body": {"type": "box", "layout": "vertical", "paddingAll": "16px", "contents": body}}
    fb = _footer_button(calc_url)
    if fb:
        bubble["footer"] = fb
    return bubble


# ---------------------------------------------------------------------
APPT_NOTICE = {  # 種類：(標題列副標, 開頭說明, 標題列顏色)
    "created": ("已為您安排訪談", "個管師已為您安排以下訪談，請留意時間。", BRAND),
    "confirmed": ("訪談已確認", "您申請的訪談已確認，屆時個管師會與您聯繫。", BRAND),
    "updated": ("訪談時間已更新", "訪談的時間或方式有異動，請以下列為準。", "#C2410C"),
    "cancelled": ("訪談已取消", "以下訪談已取消。如需另約，請直接留言給我們。", "#5E6266"),
    "remind": ("訪談提醒", "提醒您，即將進行以下訪談。", BRAND),
}
_WD = "一二三四五六日"


def appt_bubble(kind, a, url=""):
    """訪談通知／提醒卡：和其他卡片同一版型（giga、綠色標題列）。a 需有 starts_at、duration、place、note。"""
    from datetime import datetime
    sub, lead, color = APPT_NOTICE[kind]
    t = datetime.fromisoformat(a["starts_at"])
    ampm = "上午" if t.hour < 12 else "下午"
    h12 = t.hour if t.hour <= 12 else t.hour - 12
    cancelled = kind == "cancelled"
    when = {"type": "box", "layout": "vertical", "backgroundColor": "#EFEDE7" if cancelled else SOFT,
            "cornerRadius": "10px", "paddingAll": "12px", "margin": "md", "contents": [
                _t(f"{t.year} 年 {t.month} 月 {t.day} 日（{_WD[t.weekday()]}）", size=SUB,
                   color=MUTED if cancelled else BRAND),
                _t(f"{ampm} {h12}:{t.minute:02d}", size="3xl", weight="bold",
                   color=MUTED if cancelled else BRAND, decoration="line-through" if cancelled else "none")]}
    body = [_t(lead, size=BODY, color=INK), when]
    if a.get("place"):
        body.append(_kv("訪談方式", a["place"]))
    if a.get("duration"):
        body.append(_kv("預計時間", f"約 {a['duration']} 分鐘"))
    if a.get("note"):
        body += [{"type": "separator", "margin": "lg", "color": LINE_C},
                 _t("備註", size=SUB, color=MUTED, margin="md"), _t(a["note"], size=BODY, color=INK, margin="xs")]
    foot = [] if cancelled else ["臨時不方便，請直接留言給我們。"]
    body += _small_footer(foot)
    # 家屬只能看：按鈕送出「訪視時間」，機器人回覆歷年訪視字卡（url 參數保留相容，不再使用）
    return {"type": "bubble", "size": "giga", "header": _header("訪視時間", sub, color),
            "body": {"type": "box", "layout": "vertical", "paddingAll": "16px", "contents": body},
            "footer": {"type": "box", "layout": "vertical", "paddingAll": "12px",
                       "contents": [_button("查看歷年訪視時間", text=VISIT_WORD, primary=not cancelled)]}}


VISIT_WORD = "訪視時間"          # 舊版家屬圖文選單、通知卡按鈕送出的文字（仍然接受）
RECORD_WORD = "家訪紀錄"         # 新版民眾圖文選單與快速按鈕送出的文字（2026-11-28 使用者要求改名）
VISIT_WORDS = (RECORD_WORD, VISIT_WORD)


def _visit_bubble(a):
    from datetime import datetime
    t = datetime.fromisoformat(a["starts_at"])
    ampm = "上午" if t.hour < 12 else "下午"
    h12 = t.hour if t.hour <= 12 else t.hour - 12
    done = a["status"] == "done"
    upcoming = not done and t >= datetime.now()
    tag = "已完成" if done else ("即將進行" if upcoming else "已確認")
    body = [{"type": "box", "layout": "vertical", "backgroundColor": SOFT if upcoming else "#F3F1EB",
             "cornerRadius": "10px", "paddingAll": "12px", "contents": [
                 _t(f"{t.year} 年 {t.month} 月 {t.day} 日（{_WD[t.weekday()]}）", size=SUB,
                    color=BRAND if upcoming else MUTED),
                 _t(f"{ampm} {h12}:{t.minute:02d}", size="xxl", weight="bold", color=BRAND if upcoming else INK)]}]
    if a.get("place"):
        body.append(_kv("訪視方式", a["place"]))
    if a.get("duration"):
        body.append(_kv("預計時間", f"約 {a['duration']} 分鐘"))
    if a.get("note"):
        body += [_t("備註", size=SMALL, color=MUTED, margin="md"), _t(a["note"], size=SUB, color=INK, margin="xs")]
    return {"type": "bubble", "size": "mega",
            "header": _header("訪視時間", tag, BRAND if upcoming else ("#3651A8" if done else BRAND_DARK)),
            "body": {"type": "box", "layout": "vertical", "paddingAll": "14px", "spacing": "sm", "contents": body}}


def visit_messages(rows, total):
    """歷年訪視字卡：可左右滑的輪播（新的在前，LINE 一次最多 12 張）；沒有紀錄時回一段文字。"""
    if not rows:
        return [{"type": "text", "text": "目前沒有已確認的訪視紀錄。\n"
                 "個管師安排好訪視後，會傳通知卡片給您，也可以隨時點選單「訪視時間」查看。"}]
    msgs = [{"type": "flex", "altText": f"歷年訪視時間（共 {total} 筆）",
             "contents": {"type": "carousel", "contents": [_visit_bubble(a) for a in rows]}}]
    if total > len(rows):
        msgs.append({"type": "text", "text": f"共 {total} 筆訪視紀錄，上面列出最近的 {len(rows)} 筆。需要更早的紀錄，請直接留言給我們。"})
    return msgs


OVERDUE_C = "#B42318"  # 已逾期的字色（網頁的 --bad 同色系）


def _alert_item(i):
    """一件預警：上面個案名稱｜工作，下面期限（逾期紅字、其他褐色；info＝只是資訊，例如加入日，灰字）。"""
    head = [_t(i.get("name") or " ", size=BODY, weight="bold", color=INK, flex=0)]
    if i.get("what"):
        head.append(_t(i["what"], size=BODY, color=INK, margin="sm"))
    rows = [{"type": "box", "layout": "baseline", "contents": head}]
    if i.get("tail"):
        color = OVERDUE_C if i.get("overdue") else MUTED if i.get("info") else WARN
        rows.append(_t(i["tail"], size=SUB, color=color))
    return {"type": "box", "layout": "vertical", "margin": "md", "contents": rows}


def work_alert_bubble(card, today_url=""):
    """每日工作預警字卡（新系統新增，2026-11-30 使用者要求；內容由 gateway 組好：date、lead、sections、foot）。"""
    body = []
    if card.get("lead"):
        body.append({"type": "box", "layout": "vertical", "backgroundColor": WARN_BG, "cornerRadius": "8px",
                     "paddingAll": "10px", "contents": [_t(card["lead"], size=BODY, weight="bold", color=WARN)]})
    for n, s in enumerate(card.get("sections") or []):
        if s.get("title"):
            if body:
                body.append({"type": "separator", "margin": "lg", "color": LINE_C})
            body.append(_t(s["title"], size=TITLE, weight="bold", color=BRAND, margin="lg"))
            if s.get("note"):
                body.append(_t(s["note"], size=SUB, color=MUTED, margin="xs"))
        body += [_alert_item(i) for i in s.get("items") or []]
        if s.get("more"):
            body.append(_t(s["more"], size=SUB, color=MUTED, margin="sm"))
    body += _small_footer([card.get("foot", "")])
    bubble = {"type": "bubble", "size": "giga", "header": _header("⏰ 工作預警", card.get("date", ""), BRAND_DARK),
              "body": {"type": "box", "layout": "vertical", "paddingAll": "16px", "contents": body}}
    if str(today_url).startswith("http"):
        bubble["footer"] = {"type": "box", "layout": "vertical", "paddingAll": "12px",
                            "contents": [_button("打開今日待辦", uri=today_url)]}
    return bubble


def appt_alt(kind, label):
    return f"【{APPT_NOTICE[kind][0]}】{label}"


def flex_message(bubble, alt):
    return {"type": "flex", "altText": (alt or "長照小幫手")[:400], "contents": bubble}


def quick_reply(calc_url="", ask_location=False, ask_url=""):
    """回覆下方的快速按鈕。民眾的問題一律留言給個管師，所以給「問題詢問」而不是範例問題。"""
    items = []
    if ask_location:
        items.append({"type": "action", "action": {"type": "location", "label": "傳送位置"}})
    if ask_url.startswith("http"):
        items.append({"type": "action", "action": {"type": "uri", "label": "問題詢問", "uri": ask_url}})
    if calc_url.startswith("http"):
        items.append({"type": "action", "action": {"type": "uri", "label": "費用試算", "uri": calc_url}})
    items.append({"type": "action", "action": {"type": "message", "label": "使用說明", "text": "說明"}})
    return {"items": items}
