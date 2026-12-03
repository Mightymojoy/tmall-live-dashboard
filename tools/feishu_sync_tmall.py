# -*- coding: utf-8 -*-
"""
天猫直播看板 · 飞书源表 → data.json 同步脚本

用法:
    python tools/feishu_sync_tmall.py --sync
        拉飞书 → 还原成与本地 Excel 同构的临时 xlsx → 调 build_data.py → 写 sync_meta.json
    python tools/feishu_sync_tmall.py --sync --sch "C:\\...\\10-11月天猫排班表.xlsx"
        飞书里还没有「天猫排班」sheet 时，用本地排班表兜底（仅本地调试用，云端不传）

环境变量:
    FEISHU_APP_ID / FEISHU_APP_SECRET   自建应用凭证
    FEISHU_WIKI_TOKEN                   wiki 节点 token（已内置天猫这份的默认值）
    SYNC_ACTOR                          写进 sync_meta.updatedBy，默认本机

设计取舍（照抖音店铺看板已验证的做法）:
    不在这里重写任何口径。飞书只当「数据搬运层」：把每张子表还原成与本地 Excel
    同构的形状，交给 build_data.py 跑既有转换逻辑。这样云端同步与本地手刷的口径
    天然一致，不会出现两套算法各算一个数。

    唯一的「加工」是场次表的班次列。飞书里班次是运营手填的原始值（凌晨/中2/晚1/
    中晚…，且 2025 上半年整列为空），本地那份是整理过的。实测用开播小时反推，
    在本地 1795 场真值上 1795/1795 全中，所以同步时一律按开播时间重算，
    不依赖手填值——手填值只在没有开播时间时兜底。
"""
import argparse
import datetime
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

from feishu_probe_tmall import (  # noqa: E402
    BASE, _request, col_letter, get_token, list_sheets, resolve_sheet_token,
)

DEFAULT_WIKI_TOKEN = "WdfBwD2zNisJMnk0uRhc6QrCnef"
PULL_XLSX = os.path.join(ROOT, "_feishu_pull.xlsx")
SCH_XLSX = os.path.join(ROOT, "_feishu_sched.xlsx")
META_PATH = os.path.join(ROOT, "sync_meta.json")
DATA_JSON = os.path.join(ROOT, "data.json")
BUILD = os.path.join(ROOT, "build_data.py")

CHUNK = 3000          # 单次读取行数，飞书 values 接口有限制，3000 实测稳
MAX_RETRY = 4

# 飞书子表名 → 口径脚本需要的 sheet 名
SHEETS = {
    "sessions": "天猫实时数据源",      # → 直播单场数据源（列序不同，需映射）
    "orders": "订单数据",              # → 订单数据（列序一致）
    "refundRate": "退款率数据源",       # → 退款率数据源（列序一致）
    "refundGoods": "退款数据源-单品",   # → 退款数据源-单品（列序一致）
    "goodsMeta": "商品匹配关系",        # → 商品匹配关系（列序一致）
    "targets": "天猫目标表",            # → 天猫排班及目标表（只有目标，需补列位）
    "rhythm": "天猫活动节奏",           # → 天猫活动节奏（单列长表，直接搬）
    "schedule": "天猫排班",             # → 排班表第一个 sheet（老大手工加，可能还不存在）
}

# 本地「直播单场数据源」27 列的表头，用于校验映射后行宽
SESS_COLS = [
    "直播开始时间", "时间", "场次信息", "场次ID", "直播开始时间", "班次",
    "成交金额（元）", "退款金额（元）", "成交转化率", "观看人数", "观看次数",
    "开播时长（分钟）", "人均观看时长（秒）", "最高在线人数", "新增粉丝数",
    "频道页曝光人数", "频道页曝光次数", "频道页点击人数", "频道页点击次数",
    "商品点击人数", "加购人数", "加购转化率", "成交人数", "成交件数",
    "退款人数", "退货率", "退款率",
    "主播",            # 第 28 列：H 列原值归一后的人名，build_data.py 优先用它
]

# 飞书「天猫实时数据源」列索引（0 基）。按列位取，不按名字——
# 飞书表头带尾随空格（「频道页曝光人数 」），按名字匹配太脆。
S_月份, S_日期, S_班次, S_场次信息, S_场次ID, S_开始时间 = 0, 1, 5, 9, 10, 11
S_主播 = 7                     # H 列，实际出镜人（含「数字人」「真人」这类非人名）
S_成交, S_退款, S_转化率, S_观看人数, S_观看次数, S_时长 = 12, 13, 14, 15, 16, 17
S_人均时长, S_最高在线, S_新增粉丝 = 18, 19, 20
S_曝光人数, S_曝光次数, S_点击人数, S_点击次数 = 21, 22, 23, 24
S_商品点击, S_加购人数, S_加购转化 = 25, 26, 27
S_成交人数, S_成交件数, S_退款人数, S_退货率 = 28, 29, 30, 31

# 飞书班次手工值 → 标准四类。只在没有开播时间时兜底用
SHIFT_ALIAS = {
    "凌晨": "数字人", "凌晨场": "数字人", "数字人": "数字人",
    "早": "早", "上午": "早", "早/中": "早", "早场": "早", "中1": "早", "中晚": "早",
    "中": "中", "中2": "中", "中场": "中",
    "晚": "晚", "晚1": "晚", "晚2": "晚", "晚场": "晚",
}

# [FIX] runner 是 UTC，页面要显示北京时间。中国无夏令时，固定 +8 不依赖 tzdata
CN_TZ = datetime.timezone(datetime.timedelta(hours=8))


def now_cn():
    return datetime.datetime.now(CN_TZ)


def log(msg):
    print(msg, flush=True)


# ---------------------------------------------------------------- 飞书读取
def fetch(token, st, sheet, ncols=None, skip_header=True):
    """分块读整表，返回二维 list。带 429 退避重试。"""
    sid = sheet["sheet_id"]
    total = sheet["rows"]
    cols = ncols or sheet["cols"]
    first = 2 if skip_header else 1
    out = []
    r = first
    t0 = time.time()
    while r <= total:
        r2 = min(r + CHUNK - 1, total)
        rng = "%s!A%d:%s%d" % (sid, r, col_letter(cols - 1), r2)
        url = BASE + "/sheets/v2/spreadsheets/%s/values/%s?valueRenderOption=UnformattedValue" % (
            st, urllib.parse.quote(rng, safe="!"))
        for attempt in range(MAX_RETRY):
            res = _request(url, token)
            if res.get("code") == 0:
                break
            if res.get("code") in (1254290, 1254291, 99991400) and attempt < MAX_RETRY - 1:
                time.sleep(1.5 * (attempt + 1))     # 限流退避
                continue
            raise SystemExit("[FATAL] 读 %s 的 %s 失败: %s %s"
                             % (sheet["title"], rng, res.get("code"), res.get("msg")))
        vals = ((res.get("data") or {}).get("valueRange") or {}).get("values") or []
        out.extend(vals)
        r = r2 + 1
    log("      %-16s %6d 行 x %2d 列  %.1fs"
        % (sheet["title"], len(out), cols, time.time() - t0))
    return out


def num(v):
    """飞书 UnformattedValue → float / None"""
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip()
    if s in ("", "-", "--", "NULL", "null", "None"):
        return None
    try:
        return float(s.replace(",", ""))
    except ValueError:
        return None


def ser2dt(v):
    """Excel 序列号 → datetime；已是文本则原样返回"""
    if v is None or v == "":
        return None
    if isinstance(v, (datetime.datetime, datetime.date)):
        return v
    try:
        fv = float(v)
    except (TypeError, ValueError):
        s = str(v).strip()
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d", "%Y/%m/%d"):
            try:
                return datetime.datetime.strptime(s, fmt)
            except ValueError:
                continue
        return s
    if 20000 < fv < 80000:
        return datetime.datetime(1899, 12, 30) + datetime.timedelta(days=fv)
    return v


def cell(row, idx):
    return row[idx] if idx < len(row) else None


def guess_shift(dt, raw):
    """开播小时定班次；没有开播时间才用手填值。

    实测依据：本地 1795 场真值上 1795/1795 全中；飞书里「凌晨」522 场有 517 场
    落在 0-2 点（数字人时段）、「中2/晚1」等也能对上，说明手填值只是同一件事的
    不同写法，按时间算比按字面归一更可靠。
    """
    if isinstance(dt, datetime.datetime):
        h = dt.hour
        if h <= 8:
            return "数字人"
        if h <= 13:
            return "早"
        if h <= 18:
            return "中"
        return "晚"
    s = str(raw).strip() if raw else ""
    return SHIFT_ALIAS.get(s, "")


# H 列是运营手填的，同一件事有多种写法，不归一会把一个人拆成好几行
AN_SPLIT = re.compile(r"[/／、,，&+＋]")
AN_NONAME = {"真人": "真人（未记名）"}


def norm_anchor(raw):
    """归一 H 列主播：统一双人写法、抹掉空格、把无名记录标清楚

    「真人」只出现在 2025-01~06（534 场 / 669 万），是当时还没记人名的占位，
    不是某个人。如实保留成一个独立条目，不做猜测性归属，也不丢弃。
    双人场（悦悦/赵亚男、赵亚男/悦悦…）统一成 A+B 且按字典序，否则同一对搭档
    会因为填写顺序不同被算成两个组合。
    """
    s = str(raw or "").strip().replace(" ", "").replace("\u3000", "")
    if not s or s in ("-", "--", "/"):
        return ""
    if s in AN_NONAME:
        return AN_NONAME[s]
    parts = [p for p in AN_SPLIT.split(s) if p and p not in AN_NONAME]
    if len(parts) > 1:
        return "+".join(sorted(set(parts)))
    return parts[0] if parts else ""


# ---------------------------------------------------------------- 各表还原
def build_sessions(rows):
    """飞书 32 列 → 本地 27 列（顺序、含义都对齐 build_data.py 的取列位置）"""
    out = []
    stat = {"no_time": 0, "shift_fixed": 0, "shift_blank": 0, "an_blank": 0}
    for row in rows:
        dt = ser2dt(cell(row, S_开始时间))
        if not isinstance(dt, datetime.datetime):
            # 没有开播时间 → 用「年月份」+「日期(MM-DD)」拼，拼不出就丢
            base = ser2dt(cell(row, S_月份))
            dstr = str(cell(row, S_日期) or "").strip()
            if isinstance(base, datetime.datetime) and len(dstr) >= 5 and dstr[2] == "-":
                try:
                    dt = datetime.datetime(base.year, int(dstr[:2]), int(dstr[3:5]))
                except ValueError:
                    dt = None
            if not isinstance(dt, datetime.datetime):
                stat["no_time"] += 1
                continue
        raw_shift = str(cell(row, S_班次) or "").strip()
        shift = guess_shift(dt, raw_shift)
        if shift and raw_shift and SHIFT_ALIAS.get(raw_shift) != shift:
            stat["shift_fixed"] += 1
        if not shift:
            stat["shift_blank"] += 1

        rec = [None] * len(SESS_COLS)
        rec[0] = datetime.datetime(dt.year, dt.month, dt.day)
        rec[1] = dt.time()
        rec[2] = cell(row, S_场次信息)
        rec[3] = cell(row, S_场次ID)
        rec[4] = dt
        rec[5] = shift
        for dst, src in (
            (6, S_成交), (7, S_退款), (8, S_转化率), (9, S_观看人数), (10, S_观看次数),
            (11, S_时长), (12, S_人均时长), (13, S_最高在线), (14, S_新增粉丝),
            (15, S_曝光人数), (16, S_曝光次数), (17, S_点击人数), (18, S_点击次数),
            (19, S_商品点击), (20, S_加购人数), (21, S_加购转化), (22, S_成交人数),
            (23, S_成交件数), (24, S_退款人数), (25, S_退货率),
        ):
            rec[dst] = num(cell(row, src))
        rec[26] = None      # 飞书没有「退款率」列；build_data.py 不读这一列，留空即可
        rec[27] = norm_anchor(cell(row, S_主播))   # 空则 build_data 回退到排班表
        if not rec[27]:
            stat["an_blank"] += 1
        out.append(rec)
    out.sort(key=lambda r: (r[0], r[1]))
    return out, stat


def build_simple(rows, ncols):
    """列序与本地一致的表明样搬，只把日期序列号还原成 datetime"""
    out = []
    for row in rows:
        rec = [None] * ncols
        for i in range(ncols):
            v = cell(row, i)
            rec[i] = ser2dt(v) if i == 0 else v
        out.append(rec)
    return out


def build_targets(rows):
    """飞书 5 列（日期/数字人/早/中/晚）→ 本地「天猫排班及目标表」的列位

    load_targets() 取 r[1] 日期、r[7..10] 四个目标，且从第 3 行起算；
    这里把前两行按原表的表头习惯补齐，数据从第 3 行开始，列位一一对上。
    """
    header = [[None] * 11, [None] * 11]
    header[0][7] = "目标"
    for j, name in enumerate(("早", "中", "晚"), start=2):
        header[1][j] = name
    for j, name in enumerate(("数字人", "早", "中", "晚"), start=7):
        header[1][j] = name

    body = []
    for row in rows:
        d = ser2dt(cell(row, 0))
        if not isinstance(d, datetime.datetime):
            continue
        rec = [None] * 11
        rec[1] = d
        for j, src in zip((7, 8, 9, 10), (1, 2, 3, 4)):
            rec[j] = num(cell(row, src))
        body.append(rec)
    return header + body


def build_schedule(rows):
    """飞书「天猫排班」（日期/早/中/晚）→ 排班表第一个 sheet 的形状

    load_schedule() 从第 3 行读 r[1] 日期、r[2..4] 三个主播，所以前两行补表头占位。
    """
    out = [[None] * 5, [None, None, "早", "中", "晚"]]
    miss = 0
    for row in rows:
        d = ser2dt(cell(row, 0))
        if not isinstance(d, datetime.datetime):
            miss += 1
            continue
        out.append([None, d] + [cell(row, i) for i in (1, 2, 3)])
    return out, miss


# ---------------------------------------------------------------- 写盘
def write_book(path, sheets, t0=None):
    """sheets: [(name, header, rows)]，write_only 模式，大表也快"""
    from openpyxl import Workbook
    wb = Workbook(write_only=True)
    for name, header, rows in sheets:
        ws = wb.create_sheet(title=name)
        if header:
            ws.append(list(header))
        for r in rows:
            ws.append(list(r))
    wb.save(path)
    log("      写出 %s（%.1f MB）"
        % (os.path.basename(path), os.path.getsize(path) / 1048576.0))


# ---------------------------------------------------------------- 主流程
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sync", action="store_true", help="执行同步")
    ap.add_argument("--wiki-token", default=os.environ.get("FEISHU_WIKI_TOKEN") or DEFAULT_WIKI_TOKEN)
    ap.add_argument("--sch", default="", help="飞书无「天猫排班」时，用本地排班表兜底（仅本地调试）")
    ap.add_argument("--actor", default=os.environ.get("SYNC_ACTOR", "本机"))
    args = ap.parse_args()
    if not args.sync:
        ap.print_help()
        return 1

    app_id = os.environ.get("FEISHU_APP_ID", "")
    app_secret = os.environ.get("FEISHU_APP_SECRET", "")
    if not app_id or not app_secret:
        raise SystemExit("[FATAL] 缺 FEISHU_APP_ID / FEISHU_APP_SECRET")

    t_start = time.time()
    log("=" * 64)
    log("天猫直播看板 · 飞书同步  %s" % now_cn().strftime("%Y-%m-%d %H:%M:%S"))
    log("=" * 64)

    token = get_token(app_id, app_secret)
    st, doc_title, _ = resolve_sheet_token(token, args.wiki_token)
    all_sheets = {s["title"]: s for s in list_sheets(token, st)}
    log("[1/5] 文档《%s》 读到 %d 个子表" % (doc_title, len(all_sheets)))

    need = ["sessions", "orders", "refundRate", "refundGoods", "goodsMeta", "targets", "rhythm"]
    missing = [SHEETS[k] for k in need if SHEETS[k] not in all_sheets]
    if missing:
        raise SystemExit("[FATAL] 缺子表：%s" % "、".join(missing))

    log("[2/5] 拉取数据")
    raw = {}
    for key in need:
        raw[key] = fetch(token, st, all_sheets[SHEETS[key]])

    sched_rows = None
    if SHEETS["schedule"] in all_sheets:
        log("      飞书里有「天猫排班」，用它")
        sched_rows = fetch(token, st, all_sheets[SHEETS["schedule"]])
    elif args.sch and os.path.exists(args.sch):
        log("      [!] 飞书里还没有「天猫排班」sheet，本次用本地排班表兜底：%s" % args.sch)
    else:
        raise SystemExit(
            "[FATAL] 飞书文档里没有「天猫排班」sheet，且未提供 --sch 兜底。\n"
            "  → 在飞书这份文档里新建一个 sheet，命名「天猫排班」，列顺序：\n"
            "     日期 | 早 | 中 | 晚   （日期填真实日期，三个字段填主播名）\n"
            "    然后把现有那张 61 行的排班表内容贴进去。\n"
            "  → 主播归属按排班口径来，这张表是主播页、班次页的唯一依据。")

    log("[3/5] 还原成同构表")
    sess, sstat = build_sessions(raw["sessions"])
    log("      场次 %d 行（丢弃无日期 %d 行；班次按开播时间重算，修正手填错值 %d 行；仍为空 %d 行；"
        "主播取自 H 列，为空回退排班 %d 行）"
        % (len(sess), sstat["no_time"], sstat["shift_fixed"], sstat["shift_blank"],
           sstat["an_blank"]))

    orders = build_simple(raw["orders"], 17)
    rate = build_simple(raw["refundRate"], 10)
    rgoods = build_simple(raw["refundGoods"], 12)
    gmeta = build_simple(raw["goodsMeta"], 8)
    targets = build_targets(raw["targets"])
    rhythm = [[ser2dt(cell(r, 0))] + [cell(r, i) for i in (1, 2, 3)] for r in raw["rhythm"]]
    rhythm = [r for r in rhythm if isinstance(r[0], datetime.datetime)]

    write_book(PULL_XLSX, [
        ("直播单场数据源", SESS_COLS, sess),
        ("退款率数据源", ["统计日期", "店铺名称", "时间类型", "退款场景", "支付子订单数",
                    "支付金额", "退款子订单数", "退款金额", "成功退款人数", "签收子订单数"], rate),
        ("订单数据", ["直播场次标题", "场次ID", "开播时间", "父订单ID", "子订单ID",
                  "代播主播ID", "代播主播名称", "商品ID", "商品标题", "商品一级类目名称",
                  "下单时间", "支付时间", "支付金额（元）", "确认收货时间", "确认收货金额（元）",
                  "退款时间", "退款金额（元）"], orders),
        ("退款数据源-单品", ["统计日期", "店铺名称", "商品ID", "商品名称", "时间类型", "退款场景",
                      "支付子订单数", "支付金额", "退款子订单数", "退款金额", "成功退款人数",
                      "签收子订单数"], rgoods),
        ("商品匹配关系", ["商品ID", "标题", "大类", "产品", "细分", "透视列", "链接分类", "匹配"], gmeta),
        ("天猫排班及目标表", None, targets),
        ("天猫活动节奏", ["日期", "节奏", "类型", "直播间机制"], rhythm),
    ])
    log("      订单 %d / 退款率 %d / 退款单品 %d / 商品 %d / 目标 %d / 节奏 %d"
        % (len(orders), len(rate), len(rgoods), len(gmeta), len(targets) - 2, len(rhythm)))

    sch_path = args.sch
    if sched_rows is not None:
        sch, smiss = build_schedule(sched_rows)
        ndays = len(sch) - 2
        # 空表比缺表更危险：缺表会走本地兜底并告警，空表会静默把所有场次的主播抹平
        if ndays == 0:
            raise SystemExit(
                "[FATAL] 飞书「天猫排班」sheet 存在，但没有任何日期行（只有表头或全空）。\n"
                "  → 继续跑会让全部场次失去主播归属，主播页 / 班次页 / 话术归因集体归零，\n"
                "    且页面不会报错，只表现为「数据莫名变空」，所以这里直接中断。\n"
                "  → 请把排班填进该 sheet：列顺序 日期 | 早 | 中 | 晚，日期填真实日期。\n"
                "  → 只想先跑通链路可加 --sch 用本地排班表兜底（仅本机调试）。")
        write_book(SCH_XLSX, [("Sheet1", None, sch)])
        log("      排班 %d 天（丢弃无日期 %d 行）" % (ndays, smiss))
        sch_path = SCH_XLSX

    log("[4/5] 跑既有口径 build_data.py")
    t_build = time.time()
    # --no-split：飞书源里连播本就分场，SPLIT_RULES 是给本地合并版打的补丁，不能重复拆
    # --src-name/--sch-name：页脚展示业务名而不是中间产物文件名（技术上_元数据不上页面）
    cmd = [sys.executable, BUILD, "--src", PULL_XLSX, "--sch", sch_path,
           "--out", DATA_JSON, "--no-split",
           "--src-name", "飞书《天猫直播间数据源表》",
           "--sch-name", "飞书「天猫排班」"]
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    tail = (p.stdout or "").strip().splitlines()[-6:]
    for ln in tail:
        log("      " + ln)
    if p.returncode != 0:
        log(p.stderr[-2000:] if p.stderr else "")
        raise SystemExit("[FATAL] build_data.py 失败，退出码 %s" % p.returncode)
    log("      构建耗时 %.1fs" % (time.time() - t_build))

    log("[5/5] 写 sync_meta.json")
    with open(DATA_JSON, encoding="utf-8") as fp:
        d = json.load(fp)
    m = d.get("meta", {})
    meta = {
        "status": "ok",
        "source": "飞书《%s》" % doc_title,
        "syncedAt": now_cn().strftime("%Y-%m-%d %H:%M"),
        "dataStart": m.get("dateFrom", ""),
        "dataCutoff": m.get("dateTo", ""),
        "shopStart": m.get("shopFrom", ""),
        "shopCutoff": m.get("shopTo", ""),
        "sessions": m.get("sessions"),
        "orders": len(orders),
        "refundGoodsRows": len(rgoods),
        "goodsCount": m.get("goodsCount"),
        "shiftFixed": sstat["shift_fixed"],
        "schedFrom": m.get("schedFrom", ""),
        "schedTo": m.get("schedTo", ""),
        "updatedBy": args.actor,
        "elapsedSec": round(time.time() - t_start, 1),
        "note": "页面运行时读取本文件，用来显示数据截止时间与同步状态。",
    }
    warn = []
    # 定时任务每天 12:30 跑，遇到源表前一日还没填时，这条要留痕：
    # 页面角标是「刚刚更新」但截止日停在更早，事后排查得能看出是源表没数，不是同步坏了
    _yday = (now_cn() - datetime.timedelta(days=1)).strftime("%Y-%m-%d")
    if meta["dataCutoff"] and meta["dataCutoff"] < _yday:
        warn.append("源表最新数据只到 %s，%s 尚未进表" % (meta["dataCutoff"], _yday))
    if sched_rows is None:
        warn.append("本次排班取自本地文件，飞书里还没有「天猫排班」sheet")
    if sstat["no_time"]:
        warn.append("有 %d 行场次缺开播时间已丢弃" % sstat["no_time"])
    if sstat["shift_blank"]:
        warn.append("有 %d 行班次无法判定" % sstat["shift_blank"])
    if warn:
        meta["warning"] = "；".join(warn)
    with open(META_PATH, "w", encoding="utf-8") as fp:
        json.dump(meta, fp, ensure_ascii=False, indent=2)

    log("      数据区间 %s ~ %s | 场次 %s | 商品 %s"
        % (meta["dataStart"], meta["dataCutoff"], meta["sessions"], meta["goodsCount"]))
    log("=" * 64)
    log("同步完成，总耗时 %.1fs" % (time.time() - t_start))
    return 0


def write_fail(reason, actor):
    """失败也落一份 sync_meta：页面直接显示原因，不必让人去 Actions 翻日志"""
    meta = {
        "status": "fail",
        "source": "飞书同步",
        "syncedAt": now_cn().strftime("%Y-%m-%d %H:%M"),
        "error": str(reason)[:600],
        "updatedBy": actor,
    }
    try:
        with open(META_PATH, "w", encoding="utf-8") as fp:
            json.dump(meta, fp, ensure_ascii=False, indent=2)
        log("[i] 失败原因已写入 sync_meta.json，页面会显示它")
    except OSError:
        pass


if __name__ == "__main__":
    _actor = os.environ.get("SYNC_ACTOR", "本机")
    try:
        sys.exit(main())
    except SystemExit as e:
        if e.code not in (0, None):
            write_fail(e.code, _actor)
        raise
    except Exception as e:  # noqa: BLE001
        import traceback
        traceback.print_exc()
        write_fail("%s: %s" % (type(e).__name__, e), _actor)
        sys.exit(1)
