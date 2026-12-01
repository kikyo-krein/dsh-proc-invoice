# -*- coding: utf-8 -*-
"""采购发票台账与汇编生成器（无第三方服务依赖，只用 pillow / pypdf / python-docx / openpyxl / pymupdf）。

子命令：
  parse  扫描发票 PDF 目录，抽取发票号码 / 开票日期 / 价税合计，合并订单信息后写 invoices.json
  ledger 生成发票台账 CSV + XLSX
  pdfs   每张发票一份单页 PDF（信息表 + 发票原件 + 查验截图），并合并成合集
  docx   按月生成"订单截图 -> 发票 -> 发票查验"三段式 Word 汇编
  all    依次执行 ledger / pdfs / docx
"""
import argparse
import csv
import json
import os
import re
import sys

from PIL import Image, ImageDraw, ImageFont

A4 = (1240, 1754)
FONT_CANDIDATES = [
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/msyhbd.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/System/Library/Fonts/PingFang.ttc",
]


def font(size, bold=False):
    for p in FONT_CANDIDATES:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size, index=1 if (bold and p.endswith("msyh.ttc")) else 0)
            except Exception:  # noqa: BLE001
                try:
                    return ImageFont.truetype(p, size)
                except Exception:  # noqa: BLE001
                    continue
    return ImageFont.load_default()


def load_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:  # noqa: BLE001
        return default


def save_json(path, value):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False, indent=1)


def money(v):
    try:
        return float(str(v).replace(",", "").replace("¥", "").strip())
    except Exception:  # noqa: BLE001
        return 0.0


# ---------------------------------------------------------------- parse
NUM_RE = re.compile(r"(?<!\d)(\d{20})(?!\d)")
DATE_RE = re.compile(r"(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日")
DATE_RE2 = re.compile(r"(20\d{2})-(\d{2})-(\d{2})")


def pdf_text(path):
    try:
        from pypdf import PdfReader
        reader = PdfReader(path)
        return "\n".join((p.extract_text() or "") for p in reader.pages[:2])
    except Exception:  # noqa: BLE001
        return ""


def parse_invoice_pdf(path):
    text = pdf_text(path)
    nums = NUM_RE.findall(text)
    if not nums:
        return None
    counts = {}
    for n in nums:
        counts[n] = counts.get(n, 0) + 1
    num = sorted(counts.items(), key=lambda kv: -kv[1])[0][0]
    iso = ""
    m = DATE_RE.search(text)
    if m:
        iso = "%s-%02d-%02d" % (m.group(1), int(m.group(2)), int(m.group(3)))
    else:
        m2 = DATE_RE2.search(text)
        if m2:
            iso = "%s-%s-%s" % (m2.group(1), m2.group(2), m2.group(3))
    total = 0.0
    idx = text.find("价税合计")
    if idx >= 0:
        tail = text[idx: idx + 160]
        found = re.findall(r"¥\s*([0-9][0-9,]*\.\d{2})", tail)
        if found:
            total = money(found[-1])
    if not total:
        found = re.findall(r"¥\s*([0-9][0-9,]*\.\d{2})", text)
        if found:
            total = money(found[-1])
    order = ""
    mo = re.search(r"订单号[:：]\s*(\d{8,})", text)
    if mo:
        order = mo.group(1)
    return {"num": num, "date": iso, "total": round(total, 2), "file": os.path.abspath(path), "orderId": order}


def cmd_parse(a):
    orders = load_json(a.orders, [])
    by_id = {str(o.get("orderId")): o for o in orders}
    out = []
    seen = set()
    for name in sorted(os.listdir(a.dir)):
        if not name.lower().endswith(".pdf"):
            continue
        path = os.path.join(a.dir, name)
        if not os.path.isfile(path):
            continue
        if "_no" in name and os.path.exists(path.replace("_no", "_")):
            pass
        info = parse_invoice_pdf(path)
        if not info or info["num"] in seen:
            continue
        seen.add(info["num"])
        o = by_id.get(str(info.get("orderId"))) or {}
        info["title"] = o.get("title") or re.sub(r"^\d{4}-\d{2}-\d{2}_|_\d{8}\.pdf$", "", name).replace(".pdf", "")
        info["store"] = o.get("store") or ""
        info["orderDate"] = o.get("date") or ""
        out.append(info)
    out.sort(key=lambda x: (x.get("date") or "", x.get("num") or ""))
    save_json(a.out, out)
    print(json.dumps({"ok": True, "count": len(out), "file": a.out}, ensure_ascii=False))


# ---------------------------------------------------------------- shared data
def collect(a, month=None):
    orders = load_json(a.orders, [])
    invoices = load_json(a.invoices, [])
    if month:
        orders = [o for o in orders if str(o.get("date", "")).startswith(month)]
    oids = {str(o.get("orderId")) for o in orders}
    if month:
        invoices = [i for i in invoices if str(i.get("orderDate", i.get("date", ""))).startswith(month) or str(i.get("orderId", "")) in oids]
    verify = {}
    for name in (os.listdir(a.verify_dir) if os.path.isdir(a.verify_dir) else []):
        if not name.endswith(".json"):
            continue
        v = load_json(os.path.join(a.verify_dir, name), None)
        if v and v.get("num"):
            verify[str(v["num"])] = v
    for inv in invoices:
        v = verify.get(str(inv["num"]))
        if v:
            data = v.get("data") or {}
            inv["verified"] = bool(v.get("ok"))
            inv["verifyAt"] = v.get("verifyAt") or v.get("at") or ""
            inv["verifyMsg"] = v.get("msg") or v.get("why") or ""
            inv["seller"] = data.get("Xsfmc") or inv.get("seller") or ""
            inv["buyerName"] = data.get("Gmfmc") or ""
            inv["buyerTax"] = data.get("Gmfxnsrsbh") or data.get("Gmfnsrsbh") or ""
            shot = v.get("shot") or {}
            if not inv["verifyAt"]:
                inv["verifyAt"] = shot.get("ts") or ""
            inv["verifyTimes"] = shot.get("times") or ""
            inv["shot"] = (v.get("shot") or {}).get("file") or os.path.join(a.shots_dir, str(inv["num"]) + ".png")
    order_map = {}
    for inv in invoices:
        oid = str(inv.get("orderId") or "")
        if oid:
            order_map.setdefault(oid, []).append(inv)
    return orders, invoices, verify, order_map


def order_invoice_state(order, invs):
    if invs:
        return "已开票 %d 张" % len(invs)
    st = str(order.get("status") or "")
    if st:
        return st
    return "未探明"


# ---------------------------------------------------------------- ledger
COLUMNS = ["序号", "订单号", "下单时间", "商品名称", "店铺", "订单金额", "发票状态", "发票号码", "开票日期", "价税合计", "查验结论", "查验时间"]


def cmd_ledger(a):
    orders, invoices, verify, order_map = collect(a, a.month)
    rows = []
    n = 0
    for o in sorted(orders, key=lambda x: str(x.get("date") or "")):
        invs = order_map.get(str(o.get("orderId")), [])
        if not invs:
            n += 1
            rows.append([n, o.get("orderId"), o.get("date"), o.get("title"), o.get("store"), o.get("amount"), order_invoice_state(o, []), "", "", "", "", ""])
            continue
        for inv in invs:
            n += 1
            rows.append([
                n, o.get("orderId"), o.get("date"), o.get("title"), o.get("store"), o.get("amount"),
                "已开票", inv.get("num"), inv.get("date"), "%.2f" % money(inv.get("total")),
                ("经查验，发票信息一致" if inv.get("verified") else (inv.get("verifyMsg") or "未查验")), inv.get("verifyAt") or ""
            ])
    base = a.month or "全部"
    os.makedirs(a.out, exist_ok=True)
    csv_path = os.path.join(a.out, "发票台账_%s.csv" % base)
    with open(csv_path, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(COLUMNS)
        w.writerows(rows)
    total = sum(money(r[9]) for r in rows if r[9])
    xlsx_path = None
    try:
        from openpyxl import Workbook
        from openpyxl.styles import Alignment, Font, PatternFill
        wb = Workbook()
        ws = wb.active
        ws.title = "发票台账"
        ws.append(COLUMNS)
        for c in range(1, len(COLUMNS) + 1):
            cell = ws.cell(row=1, column=c)
            cell.font = Font(bold=True, color="FFFFFF")
            cell.fill = PatternFill("solid", fgColor="C00000")
            cell.alignment = Alignment(horizontal="center")
        for r in rows:
            ws.append(r)
        widths = [6, 22, 20, 38, 22, 12, 16, 24, 12, 12, 22, 20]
        for i, wd in enumerate(widths, start=1):
            ws.column_dimensions[ws.cell(row=1, column=i).column_letter].width = wd
        ws.append([])
        ws.append(["合计", "", "", "", "", "", "", "", "", "%.2f" % total, "", ""])
        xlsx_path = os.path.join(a.out, "发票台账_%s.xlsx" % base)
        wb.save(xlsx_path)
    except Exception as exc:  # noqa: BLE001
        xlsx_path = None
        sys.stderr.write("xlsx 生成失败: %s\n" % exc)
    print(json.dumps({"ok": True, "rows": len(rows), "total": round(total, 2), "csv": csv_path, "xlsx": xlsx_path}, ensure_ascii=False))


# ---------------------------------------------------------------- single-invoice pdfs
def render_pdf_page(path, width=1500):
    try:
        import fitz
        doc = fitz.open(path)
        page = doc[0]
        zoom = width / page.rect.width
        pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom))
        return Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    except Exception:  # noqa: BLE001
        return None


def fit(img, max_w, max_h):
    if img is None:
        return None
    r = min(max_w / img.width, max_h / img.height, 1.0)
    return img.resize((max(1, int(img.width * r)), max(1, int(img.height * r))), Image.LANCZOS)


def invoice_sheet(inv, index, total_count, buyer_name, shot_dir):
    page = Image.new("RGB", A4, "white")
    d = ImageDraw.Draw(page)
    d.rectangle([0, 0, A4[0], 120], fill=(192, 0, 0))
    d.text((40, 34), "增值税发票查验记录", font=font(46, True), fill="white")
    d.text((A4[0] - 330, 44), "第 %d / %d 张" % (index, total_count), font=font(30), fill="white")
    y = 170
    d.text((40, y), str(inv.get("num")), font=font(38, True), fill=(30, 30, 30))
    y += 60
    d.text((40, y), "国家税务总局全国增值税发票查验平台 · 查验结果截图", font=font(24), fill=(110, 110, 110))
    y += 60
    rows = [
        ("商品名称", str(inv.get("title") or "")[:40]),
        ("店铺", str(inv.get("store") or "")),
        ("开票日期", str(inv.get("date") or "")),
        ("销售方", str(inv.get("seller") or "")),
        ("购买方", str(inv.get("buyerName") or buyer_name or "")),
        ("价税合计", "%.2f 元" % money(inv.get("total"))),
        ("查验结论", "经查验，发票信息一致" if inv.get("verified") else (inv.get("verifyMsg") or "未查验")),
        ("查验时间", str(inv.get("verifyAt") or "")),
        ("当日查验次数", ("第 %s 次" % inv["verifyTimes"]) if inv.get("verifyTimes") else ""),
    ]
    for k, v in rows:
        d.text((48, y), k, font=font(26), fill=(120, 120, 120))
        d.text((260, y), v, font=font(26), fill=(30, 30, 30))
        y += 46
    y += 16
    shot = inv.get("shot") or os.path.join(shot_dir, str(inv.get("num")) + ".png")
    img = None
    if shot and os.path.exists(shot):
        img = Image.open(shot).convert("RGB")
    if img is not None:
        img = fit(img, A4[0] - 80, A4[1] - y - 120)
        page.paste(img, (40, y))
        d.rectangle([40, y, 40 + img.width, y + img.height], outline=(200, 200, 200), width=2)
    else:
        d.text((48, y), "（缺查验截图）", font=font(28), fill=(180, 60, 60))
    d.text((48, A4[1] - 80), "本页由采购发票管家自动生成，仅作查验过程留档，不作为税前扣除凭证本身。", font=font(20), fill=(130, 130, 130))
    return page


def cmd_pdfs(a):
    _, invoices, _, _ = collect(a, a.month)
    if not invoices:
        print(json.dumps({"ok": False, "error": "没有发票数据"}, ensure_ascii=False))
        return
    out_dir = os.path.join(a.out, "逐张查验PDF")
    os.makedirs(out_dir, exist_ok=True)
    for name in os.listdir(out_dir):
        if name.lower().endswith(".pdf"):
            os.remove(os.path.join(out_dir, name))
    sheets, files = [], []
    for i, inv in enumerate(invoices, start=1):
        page = invoice_sheet(inv, i, len(invoices), a.buyer_name, a.shots_dir)
        sheets.append(page)
        safe = re.sub(r'[\\/:*?"<>|]', " ", str(inv.get("title") or ""))[:22].strip()
        fn = "%02d_%s_%s.pdf" % (i, inv.get("num"), safe or "发票")
        path = os.path.join(out_dir, fn)
        page.save(path, "PDF", resolution=150)
        files.append({"file": path, "bytes": os.path.getsize(path)})
    merged = os.path.join(a.out, ("发票查验记录%s.pdf" % (a.month or "")))
    sheets[0].save(merged, "PDF", resolution=150, save_all=True, append_images=sheets[1:])
    print(json.dumps({"ok": True, "count": len(files), "dir": out_dir, "merged": merged}, ensure_ascii=False))


# ---------------------------------------------------------------- docx
def _cn(run, size=10.5, bold=False, color=None):
    from docx.oxml.ns import qn
    from docx.shared import Pt, RGBColor
    run.font.name = "微软雅黑"
    run.font.size = Pt(size)
    run.font.bold = bold
    if color:
        run.font.color.rgb = RGBColor(*color)
    rpr = run._element.get_or_add_rPr()
    rf = rpr.find(qn("w:rFonts"))
    if rf is None:
        rf = rpr.makeelement(qn("w:rFonts"), {})
        rpr.insert(0, rf)
    rf.set(qn("w:eastAsia"), "微软雅黑")
    rf.set(qn("w:ascii"), "微软雅黑")
    rf.set(qn("w:hAnsi"), "微软雅黑")
    return run


def _fixed(table, widths):
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    tblPr = table._tbl.tblPr
    layout = OxmlElement("w:tblLayout")
    layout.set(qn("w:type"), "fixed")
    tblPr.append(layout)
    for i, w in enumerate(widths):
        table.columns[i].width = w
    for row in table.rows:
        for i, w in enumerate(widths):
            row.cells[i].width = w


def _shade(cell, hex_color):
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    tcPr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:fill"), hex_color)
    tcPr.append(shd)


def cmd_docx(a):
    from docx import Document
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.shared import Cm, Pt, RGBColor

    orders, invoices, verify, order_map = collect(a, a.month)
    if not orders:
        print(json.dumps({"ok": False, "error": "该月份没有订单"}, ensure_ascii=False))
        return
    orders.sort(key=lambda x: str(x.get("date") or ""))
    year, month = (a.month.split("-") + ["", ""])[:2]
    title = a.title or "%s年%s月京东采购订单发票查验汇编" % (int(year), int(month))
    total = sum(money(o.get("amount")) for o in orders)
    invoiced = [o for o in orders if order_map.get(str(o.get("orderId")))]
    inv_count = sum(len(v) for v in order_map.values())
    pending = [o for o in orders if not order_map.get(str(o.get("orderId"))) and re.search("补开中|待开票|开票中|无发票", str(o.get("status") or ""))]
    rejected = [o for o in orders if not order_map.get(str(o.get("orderId"))) and "驳回" in str(o.get("status") or "")]
    noentry = [o for o in orders if not order_map.get(str(o.get("orderId"))) and "无发票入口" in str(o.get("status") or "")]

    doc = Document()
    sec = doc.sections[0]
    sec.page_width, sec.page_height = Cm(21.0), Cm(29.7)
    sec.left_margin = sec.right_margin = Cm(2.0)
    sec.top_margin = sec.bottom_margin = Cm(2.0)

    def para(text, size=10.5, bold=False, color=None, align=None, space_before=0, space_after=6, page_break=False):
        p = doc.add_paragraph()
        if page_break:
            p.paragraph_format.page_break_before = True
        p.paragraph_format.space_before = Pt(space_before)
        p.paragraph_format.space_after = Pt(space_after)
        if align == "center":
            p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        run = p.add_run(text)
        _cn(run, size, bold, color)
        return p

    def kv_table(rows, widths=None):
        t = doc.add_table(rows=0, cols=2)
        t.style = "Table Grid"
        for k, v in rows:
            cells = t.add_row().cells
            cells[0].text = ""
            cells[1].text = ""
            _cn(cells[0].paragraphs[0].add_run(str(k)), 10, True)
            _shade(cells[0], "F5F5F5")
            _cn(cells[1].paragraphs[0].add_run(str(v)), 10)
        _fixed(t, widths or [Cm(3.2), Cm(13.6)])
        return t

    def pic(path, width_cm, max_h_cm=13.6):
        try:
            img_w, img_h = 0, 0
            try:
                with Image.open(path) as im:
                    img_w, img_h = im.size
            except Exception:  # noqa: BLE001
                pass
            p = doc.add_paragraph()
            p.alignment = WD_ALIGN_PARAGRAPH.CENTER
            run = p.add_run()
            if img_w and img_h and (width_cm * img_h / img_w) > max_h_cm:
                run.add_picture(path, height=Cm(max_h_cm))
            else:
                run.add_picture(path, width=Cm(width_cm))
        except Exception:  # noqa: BLE001
            para("（图片缺失：%s）" % os.path.basename(path), 9, color=(180, 60, 60))

    # 封面
    para(title, 26, True, (192, 0, 0), "center", space_before=120, space_after=18)
    para("%s — %s　共 %d 单" % (str(orders[0].get("date", ""))[:10], str(orders[-1].get("date", ""))[:10], len(orders)), 14, False, (90, 90, 90), "center", space_after=40)
    kv_table([
        ("购 买 方", "%s（%s）" % (a.buyer_name or "—", a.buyer_tax or "—")),
        ("数 据 来 源", "电商订单页、电子发票 PDF、国家税务总局全国增值税发票查验平台"),
        ("编 制 时 间", __import__("datetime").date.today().isoformat()),
    ], [Cm(3.2), Cm(13.6)])
    para("说明：每单按「① 订单截图 → ② 发票 → ③ 发票查验」排列；尚未出票的订单在对应位置标注当前开票状态。", 9, False, (120, 120, 120), space_before=18)

    # 汇总
    para("本月订单汇总", 16, True, (192, 0, 0), space_before=0, space_after=10, page_break=True)
    head = ["序号", "下单时间", "订单号", "店铺", "金额", "开票状态"]
    widths = [Cm(1.2), Cm(3.4), Cm(3.6), Cm(4.2), Cm(2.0), Cm(2.4)]
    t = doc.add_table(rows=0, cols=len(head))
    t.style = "Table Grid"
    cells = t.add_row().cells
    for i, h in enumerate(head):
        cells[i].text = ""
        _cn(cells[i].paragraphs[0].add_run(h), 9.5, True, (255, 255, 255))
        _shade(cells[i], "C00000")
    for i, o in enumerate(orders, start=1):
        invs = order_map.get(str(o.get("orderId")), [])
        vals = [str(i), str(o.get("date", "")), str(o.get("orderId", "")), str(o.get("store", "")), ("¥%.2f" % money(o.get("amount"))) if money(o.get("amount")) else "—", order_invoice_state(o, invs)]
        cells = t.add_row().cells
        for j, v in enumerate(vals):
            cells[j].text = ""
            _cn(cells[j].paragraphs[0].add_run(v), 9)
    _fixed(t, widths)
    summary = ("合计：%d 单 %.2f 元；已开票 %d 单（%d 张发票）" % (len(orders), total, len(invoiced), inv_count)) if total > 0 else ("合计：%d 单（订单金额未采集）；已开票 %d 单（%d 张发票）" % (len(orders), len(invoiced), inv_count))
    if pending:
        summary += "，补开中 %d 单" % len(pending)
    if rejected:
        summary += "，驳回 %d 单" % len(rejected)
    if noentry:
        summary += "，无发票入口 %d 单" % len(noentry)
    para(summary + "。", 9.5, False, (90, 90, 90), space_before=10)

    # 逐单
    numerals = "一二三四五六七八九十"
    for idx, o in enumerate(orders, start=1):
        invs = order_map.get(str(o.get("orderId")), [])
        mark = numerals[idx - 1] if idx <= 10 else str(idx)
        para("%s、%s　%s" % (mark, str(o.get("date", ""))[:10], str(o.get("title") or "")[:34]), 15, True, (192, 0, 0), page_break=True, space_after=10)
        kv_table([
            ("订单号", o.get("orderId")),
            ("下单时间", o.get("date")),
            ("店铺", o.get("store") or "—"),
            ("订单金额", ("¥%.2f" % money(o.get("amount"))) if money(o.get("amount")) else "—"),
            ("订单状态", o.get("orderStatus") or o.get("orderStatusText") or "—"),
            ("开票状态", order_invoice_state(o, invs)),
            ("商品名称", o.get("title")),
        ])
        shot = os.path.join(a.shots_dir, "orders", str(o.get("orderId")) + ".png")
        para("① 订单截图", 12, True, (30, 30, 30), space_before=12)
        if os.path.exists(shot):
            pic(shot, 16.5, 11.5)
            para("来源：电商「我的订单」页面截图", 8.5, False, (130, 130, 130), "center")
        else:
            para("（未截取到订单卡片）", 9, False, (180, 60, 60))

        if not invs:
            st = str(o.get("status") or "")
            note = "（本单尚无发票）"
            if "驳回" in st:
                note += "开票申请被驳回，驳回原因「%s」；该单不单独出票。" % ("与消费者协商一致" if True else "")
            elif "无发票入口" in st:
                note += "订单页无「查看发票」入口，通常为取消单或虚拟商品。"
            else:
                note += "当前开票状态「%s」，商家尚未出票；出票后按同一格式补充。" % (st or "未探明")
            para("② 发票", 12, True, (30, 30, 30), space_before=12)
            para(note, 10)
            para("③ 发票查验", 12, True, (30, 30, 30), space_before=12)
            para("（本单暂不具备查验条件）该单不出票，无需查验。", 10)
            continue

        for k, inv in enumerate(invs, start=1):
            para("② 发票 %d / %d　%s" % (k, len(invs), inv.get("num")), 12, True, (30, 30, 30), page_break=True, space_after=8)
            kv_table([
                ("发票号码", inv.get("num")),
                ("开票日期", inv.get("date")),
                ("价税合计", "¥%.2f" % money(inv.get("total"))),
                ("销售方", inv.get("seller") or "—"),
                ("购方名称", inv.get("buyerName") or a.buyer_name or "—"),
            ])
            if inv.get("file") and os.path.exists(inv["file"]):
                img = render_pdf_page(inv["file"], 1600)
                if img is not None:
                    tmp = os.path.join(a.out, "_tmp_inv.png")
                    img.save(tmp)
                    pic(tmp, 16.5)
                    try:
                        os.remove(tmp)
                    except OSError:
                        pass
            if inv.get("buyerName") and a.buyer_name and a.buyer_name not in inv["buyerName"]:
                para("注：该票购方为「%s」，不是本单位抬头，报销前建议申请换开。" % inv["buyerName"], 9, True, (192, 0, 0))

            para("③ 发票查验 %d / %d　%s" % (k, len(invs), inv.get("num")), 12, True, (30, 30, 30), page_break=True, space_after=8)
            kv_table([
                ("发票号码", inv.get("num")),
                ("查验渠道", "国家税务总局全国增值税发票查验平台"),
                ("查验结论", "经查验，发票信息一致" if inv.get("verified") else (inv.get("verifyMsg") or "未查验")),
                ("查验时间", inv.get("verifyAt") or "—"),
            ])
            if inv.get("shot") and os.path.exists(inv["shot"]):
                pic(inv["shot"], 16.2, 14.5)
            else:
                para("（暂无查验截图）", 9, False, (180, 60, 60))

    para("附：说明", 14, True, (192, 0, 0), page_break=True)
    notes = [
        "本汇编收录 %s 年 %s 月下单的 %d 笔订单，按「订单截图 → 发票 → 发票查验」三段排列，每单独立起页。" % (int(year), int(month), len(orders)),
        "「订单截图」取自电商网页版我的订单页，含订单号、时间、店铺、商品、金额与状态。",
        "「发票」为该单电子发票 PDF 的首页图像；一张订单可能对应多张发票，按发票号分别列示。",
        "「发票查验」为国家税务总局全国增值税发票查验平台（inv-veri.chinatax.gov.cn）的查验结果截图，含查验次数、查验时间与完整票面。",
        "本汇编用于内部报销附件与过程留档，不作为税前扣除凭证本身；报销仍以电商原始电子发票 PDF 为准。",
    ]
    if pending:
        notes.append("本月补开中 %d 单（商家尚未出票），出票后按同一格式补充。" % len(pending))
    if rejected:
        notes.append("本月驳回 %d 单，开票申请未通过，不单独出票。" % len(rejected))
    if noentry:
        notes.append("本月无发票入口 %d 单（取消单或虚拟商品），不产生发票。" % len(noentry))
    for i, n in enumerate(notes, start=1):
        para("%d. %s" % (i, n), 10.5, space_after=8)

    os.makedirs(a.out, exist_ok=True)
    path = os.path.join(a.out, title + ".docx")
    doc.save(path)
    print(json.dumps({"ok": True, "file": path, "orders": len(orders), "invoices": inv_count, "bytes": os.path.getsize(path)}, ensure_ascii=False))


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("parse", "ledger", "pdfs", "docx", "all"):
        p = sub.add_parser(name)
        p.add_argument("--dir", default="")
        p.add_argument("--orders", default=".proc-invoice/orders.json")
        p.add_argument("--invoices", default=".proc-invoice/invoices.json")
        p.add_argument("--verify-dir", dest="verify_dir", default=".proc-invoice/verify")
        p.add_argument("--shots-dir", dest="shots_dir", default=".proc-invoice/shots")
        p.add_argument("--invoice-dir", dest="invoice_dir", default="output/发票原件")
        p.add_argument("--out", default="output")
        p.add_argument("--month", default="")
        p.add_argument("--title", default="")
        p.add_argument("--buyer-name", dest="buyer_name", default="")
        p.add_argument("--buyer-tax", dest="buyer_tax", default="")
        p.add_argument("--company", default="")
    a = ap.parse_args()
    cmds = {"parse": cmd_parse, "ledger": cmd_ledger, "pdfs": cmd_pdfs, "docx": cmd_docx}
    if a.cmd == "all":
        outs = {}
        for name in ("ledger", "pdfs", "docx"):
            if name == "docx" and not a.month:
                continue
            cmds[name](a)
        print(json.dumps({"ok": True}, ensure_ascii=False))
        return
    cmds[a.cmd](a)


if __name__ == "__main__":
    main()