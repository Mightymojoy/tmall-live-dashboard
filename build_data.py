# -*- coding: utf-8 -*-
"""
天猫直播数据看板 — 数据管线
输入：直播字段.xlsx（天猫后台导出）+ 10-11月天猫排班表.xlsx（主播排班）
输出：data.json / data.js（看板唯一数据源）

口径（依据老大 2026-11-04 指定 / 2026-11-09 修订）：
  店铺发货金额 = 支付金额(全部) - 未发货仅退款 - 已收到货仅退款 - 在途仅退款
  （三个仅退款场景取其【退款金额】列；"支付金额"列在各场景恒等于当日全店支付总额，
    直接相减会得负数，故只减退款金额）
  退货退款总额 = 退款场景「退货退款」的退款金额（不含三个仅退款场景）
  退货率       = 退货退款总额 / 店铺发货金额
  直播渗透率   = 当日直播成交金额 / 当日店铺发货金额

  2026-11-09 修订：原先「退款金额」把四个场景一锅端，页面显示 61.9%（退款÷支付）。
  老大要求区分「仅退款」与「退货退款」，退货率只看退货退款。故单品日级由
  [商品索引, 支付, 退款] 扩为 [商品索引, 支付, 仅退款, 退货退款]，四场景分桶存储，
  前端可自行组合。体积增加约 1/3，换来口径可分。

数据体积控制：
  场次表只保留前端实际用到的字段；单品明细按「商品 × 日」压缩存储（gd），
  前端展开后即可支持任意日期区间的商品级筛选。
"""
import sys, os, json, datetime, argparse
from collections import Counter, defaultdict
import openpyxl

# 时间戳一律按北京时间写。CI（GitHub Actions）的 runner 是 UTC，
# 用不带时区的 datetime.now() 会在云端产出「比真实时间早 8 小时」的 generated，
# 页面按浏览器本地时区解析后又凭空多算 8 小时，表现为「刚同步完却显示 8 小时前」。
CN_TZ = datetime.timezone(datetime.timedelta(hours=8))

try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
DEF_SRC = r'C:\Users\QwQ\Desktop\直播字段V1.xlsx'
DEF_SCH = r'C:\Users\QwQ\Desktop\10-11月天猫排班表.xlsx'

ONLY_REFUND_SCENES = ('未发货仅退款', '已收到货仅退款', '在途仅退款')

# ---------------------------------------------------------------
# 连播场次拆分（老大 2026-11-05 确认）
#
# 2026-10-20 双11 预售夜由「中班 陈思颖」与「晚班 赵亚男」连播，但场次表只留了
# 一条「中班 621 分钟」的记录，133.8 万全记在陈思颖名下、赵亚男当天 0 场次。
# 排班与目标表是清楚的：早=一丹 / 中=陈思颖 / 晚=赵亚男，晚班目标 166.4 万。
#
# 处理：把这一场按权重拆成两条，成交/退款/时长/观看等「体量类」字段按权重分，
# 比率类指标（转化率、时均 UV、单小时 GMV 等）由前端用拆分后的分子分母重算，
# 因此比率不变。目标不拆——166.4 万仍属晚班，拆出来的晚班那条去承接它。
#
# 权重取对半：两名主播标准班次时长为 265 / 271 分钟，按时长权重是 49.4 : 50.6，
# 与对半的差额不到 1 万元，用对半更好解释。要改口径只改这张表，重跑即生效。
# ---------------------------------------------------------------
SPLIT_RULES = {
    ('2026-10-20', '中'): [('中', '陈思颖', 0.5), ('晚', '赵亚男', 0.5)],
}
# 目标同步拆分：成交拆了、目标也必须拆，否则一人有业绩没指标、另一人有指标没业绩。
# 键 = (日期, 目标原挂班次)，值 = [(班次, 权重)]，权重与 SPLIT_RULES 保持一致。
TARGET_SPLITS = {
    ('2026-10-20', '晚'): [('中', 0.5), ('晚', 0.5)],
}
# 按权重拆分的体量字段（其余字段原样带到每一条上）
SPLIT_VOL = ('gmv', 'rf', 'net', 'dur', 'uv', 'ep', 'cp', 'gcp', 'ac', 'bp', 'fans')
# 目标列顺序，与 load_targets 输出的数组下标一致
SHIFT_ORDER = ('数字人', '早', '中', '晚')

# ---------------------------------------------------------------
# 场次的活动节奏：改用「天猫活动节奏」官方表（V1 新增）
# 该表为逐日日历，横排两块：A~D 为 2026 年（日期/节奏/类型/直播间机制），
# G~I 为 2025 年（日期/节奏/类型）。原按标题关键词猜测的 大促/上新/常规 已废弃。
#
# 名称清洗规则（只做归一，不改语义）：
#   1. 节奏名里带换行和券信息备注（"无消费券""无消费券和限时红包"等），备注不属于活动名，剔除；
#   2. 去掉官方名的"天猫"前缀；
#   3. 同一活动的不同年份写法合并（见 RHYTHM_ALIAS），分波次/分阶段的名称保持独立，
#      因为它们是不同的活动期，合并会掩盖节奏差异。
# 空节奏（表里没填）按官方"类型=日销"处理，显示为「日销」。
# ---------------------------------------------------------------
RHYTHM_EMPTY = '日销'
RHYTHM_NOTES = ('无消费券和限时红包', '无消费券限时红包', '无消费券', '有消费券',
                '限时红包', '无消费券无红包')
RHYTHM_ALIAS = {
    '天猫新势力周': '新势力周',
    '8月新势力周': '新势力周',
    '618狂欢节': '618',
    '天猫38焕新周': '38焕新周',
    '天猫新风潮': '新风潮',
    '天猫510周年庆': '510周年庆',
    '天猫五一狂欢': '五一狂欢',
    '天猫春上新': '春上新',
}


def clean_rhythm(v):
    """官方节奏名归一：去换行/备注/天猫前缀，合并同一活动的跨年写法"""
    if v is None:
        return RHYTHM_EMPTY
    s = str(v).replace('\r', ' ').replace('\n', ' ').strip()
    for n in RHYTHM_NOTES:
        s = s.replace(n, ' ')
    s = s.replace('-', ' ').replace('－', ' ')
    s = ' '.join(s.split())
    s = s.replace(' ', '')
    if s.startswith('天猫') and len(s) > 2:
        s = s[2:]
    s = RHYTHM_ALIAS.get(s, s)
    return s or RHYTHM_EMPTY


def load_targets(path):
    """「天猫排班及目标表」-> {date: [数字人, 早, 中, 晚]}（单位：元）

    表头两行：第 1 行只有 H 列写「目标」，第 2 行为 数字人 / 早 / 中 / 晚。
    列位：B 日期、C~E 排班主播、H 数字人目标、I 早目标、J 中目标、K 晚目标。
    目标只覆盖 2026-10-01 起的新排期，更早的日期没有目标，前端按「无目标」处理，
    不能把 0 当成目标 0 去算达成率。
    """
    wb = openpyxl.load_workbook(path, data_only=True)
    if '天猫排班及目标表' not in wb.sheetnames:
        return {}
    ws = wb['天猫排班及目标表']
    out = {}
    for r in ws.iter_rows(min_row=3, values_only=True):
        if r[1] is None:
            continue
        d = dstr(r[1])
        if len(d) != 10 or not d[:4].isdigit():
            continue
        vals = [f(r[7]), f(r[8]), f(r[9]), f(r[10])]
        if all(v is None for v in vals):
            continue
        out[d] = [r0(v) or 0.0 for v in vals]
    return out


def load_rhythm(path):
    """「天猫活动节奏」-> {date: (节奏名, 类型, 直播间机制)}"""
    wb = openpyxl.load_workbook(path, data_only=True)
    if '天猫活动节奏' not in wb.sheetnames:
        return {}
    ws = wb['天猫活动节奏']
    out = {}
    for r in ws.iter_rows(min_row=2, values_only=True):
        # 左块：日期/节奏/类型/机制
        if r[0] is not None:
            d = dstr(r[0])
            if len(d) == 10 and d[:4].isdigit():
                out[d] = (clean_rhythm(r[1]),
                          (str(r[2]).strip() if r[2] else RHYTHM_EMPTY),
                          (str(r[3]).strip() if len(r) > 3 and r[3] else ''))
        # 右块：日期/节奏/类型
        if len(r) > 8 and r[6] is not None:
            d = dstr(r[6])
            if len(d) == 10 and d[:4].isdigit():
                out.setdefault(d, (clean_rhythm(r[7]),
                                   (str(r[8]).strip() if r[8] else RHYTHM_EMPTY), ''))
    return out


def f(x):
    """安全转数字，'--' / None / '' -> None"""
    if x is None:
        return None
    if isinstance(x, (int, float)):
        return float(x)
    s = str(x).strip()
    if s in ('', '--', '-', 'None', 'NULL', 'null'):
        return None
    try:
        return float(s.replace(',', ''))
    except Exception:
        return None


def r0(x):
    """金额取整到元，压缩体积"""
    return None if x is None else round(x, 1)


def div(a, b):
    if a is None or b in (None, 0):
        return None
    return a / b


def dstr(v):
    """日期归一化：支持 datetime / Excel 序列号 int / 'YYYY-MM-DD hh:mm:ss' 字符串"""
    if isinstance(v, (datetime.datetime, datetime.date)):
        return str(v)[:10]
    if isinstance(v, (int, float)) and 40000 < v < 60000:
        return (datetime.date(1899, 12, 30) + datetime.timedelta(days=int(v))).isoformat()
    s = str(v).strip()
    if len(s) >= 8 and s[:4].isdigit() and s[4] == '-':
        return s[:10]
    return s[:10]


def apply_splits(sessions):
    """把 SPLIT_RULES 里指定的连播场次按权重拆成多条。

    只拆体量字段，比率字段不拆（由前端重算，比率天然不变）。
    余数补到最后一条，保证拆分前后总量严格相等。
    """
    out = []
    for s in sessions:
        rule = SPLIT_RULES.get((s['d'], s['sh']))
        if not rule:
            out.append(s)
            continue
        totals = {k: s.get(k) for k in SPLIT_VOL if s.get(k) is not None}
        acc = {k: 0.0 for k in totals}
        for i, (sh, an, w) in enumerate(rule):
            n = dict(s)
            n['sh'] = sh
            n['an'] = an
            last = (i == len(rule) - 1)
            for k, tot in totals.items():
                if last:
                    n[k] = round(tot - acc[k], 1)
                else:
                    n[k] = round(tot * w, 1)
                    acc[k] += n[k]
            n['sp'] = '连播·%d人·%.0f%%' % (len(rule), w * 100)
            n['fx'] = 0          # 归属已按规则重设，源表冲突标记不再适用
            out.append(n)
    return out


def apply_target_splits(targets):
    """把 TARGET_SPLITS 指定的班次目标，按权重挪到多个班次上。

    只做「搬迁 + 拆分」，不新增总量：拆分前后当日目标合计严格相等。
    """
    for (d, src_sh), parts in TARGET_SPLITS.items():
        arr = targets.get(d)
        if not arr or src_sh not in SHIFT_ORDER:
            continue
        i = SHIFT_ORDER.index(src_sh)
        total = arr[i] or 0
        if not total:
            continue
        arr[i] = 0                      # 先清空原班次，再按权重落到各段
        for sh, w in parts:
            j = SHIFT_ORDER.index(sh)
            arr[j] = (arr[j] or 0) + total * w
    return targets


def load_schedule(path):
    """排班表 -> {(date, shift): anchor}"""
    wb = openpyxl.load_workbook(path, data_only=True)
    ws = wb.worksheets[0]
    mapping = {}
    for r in ws.iter_rows(min_row=3, values_only=True):
        if r[1] is None:
            continue
        d = dstr(r[1])
        for idx, shift in ((2, '早'), (3, '中'), (4, '晚')):
            if idx < len(r) and r[idx]:
                mapping[(d, shift)] = str(r[idx]).strip()
    return mapping


def stamp_data_version(js_path):
    """把 data.js 的内容指纹写进各页面引用，解决「点了更新还是旧数据」。

    GitHub Pages 对静态资源有约 10 分钟缓存，只改内容、URL 不变时浏览器仍会
    拿缓存。用内容哈希当查询串：数据真变了才改 HTML，没变则 HTML 一个字都不动，
    不给仓库制造无意义 diff。
    """
    import hashlib
    import re
    with open(js_path, 'rb') as fp:
        ver = hashlib.md5(fp.read()).hexdigest()[:8]
    base = os.path.dirname(js_path)
    for name in ('index.html', 'shift.html', 'anchor.html', 'quality.html'):
        p = os.path.join(base, name)
        if not os.path.exists(p):
            continue
        # newline='' 保留原换行符，避免整文件 diff
        with open(p, encoding='utf-8', newline='') as fp:
            s = fp.read()
        s2 = re.sub(r'data\.js\?v=[0-9a-zA-Z]+', 'data.js?v=' + ver, s)
        if s2 != s:
            with open(p, 'w', encoding='utf-8', newline='') as fp:
                fp.write(s2)
    return ver


# 「真人（未记名）」这类占位名不参与归属修正：它本来就没记名字，不是记错人
PLACEHOLDER_ANCHORS = ('未记名',)


def fix_anchors(sessions):
    """源表 H 列（实际出镜人）与班次冲突时的归属兜底。

    两类冲突，性质不同，处理方式也不同：

    1) 两行填反（同日成对出现）——交换回来
       数字人班次的出镜人是真人，同时当天某个真人班次的出镜人是「数字人」，
       且时长特征互换（数字人场 >500 分钟、真人场 200~350 分钟）。这是下拉选错行，
       两行的值正好互为对方。典型：2026-12-01 数字人班次 563 分钟填「赵亚男」、
       晚班 276 分钟填「数字人」——交换后晚班 13,900 元才回到赵亚男名下。
       时长条件是关键：赵亚男晚班 367 场最长 335 分钟，不可能连播 9.4 小时；
       数字人班次中位 628 分钟，276 分钟对它极罕见。

    2) 单行填错（无配对）——按班次归位
       数字人班次的出镜人是真人，但当天没有反向记录。按班次归「数字人」。

    只改归属，不动时长/GMV，并用 fx 标记带出去让页面明示：静默改数比填错更难查。

    刻意不动的情况：
    - 占位名「真人（未记名）」（挪走反而抹掉「这场没记名」这个事实）
    - 真人班次 + 出镜人「数字人」但没有配对的（全量 72 场，是真数字人顶真人班）
    - 同一天出现多行候选（无法判断哪行对哪行，宁可不改，只留待订正）

    返回 (单行修正场次, 两行互换组数, 互换明细)。
    """
    days = {}
    for x in sessions:
        days.setdefault(x['d'], []).append(x)

    fixed = swapped = 0
    detail = []
    for d in sorted(days):
        rows = days[d]
        P = [x for x in rows
             if x['sh'] == '数字人'
             and x['an'] and x['an'] != '数字人'
             and not any(k in x['an'] for k in PLACEHOLDER_ANCHORS)
             and (x['dur'] or 0) > 500]
        Q = [x for x in rows
             if x['sh'] in ('早', '中', '晚')
             and x['an'] == '数字人'
             and 200 <= (x['dur'] or 0) <= 350]
        if len(P) == 1 and len(Q) == 1:
            p, q = P[0], Q[0]
            name = p['an']
            p['an'], q['an'] = '数字人', name
            p['fx'] = q['fx'] = 2
            swapped += 1
            detail.append((d, name, q['gmv'], q['sh'], p['dur']))
            P = []
        for x in P:
            x['an'] = '数字人'
            x['fx'] = 1
            fixed += 1
    return fixed, swapped, detail


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', default=DEF_SRC)
    ap.add_argument('--sch', default=DEF_SCH)
    # 页脚「数据源」显示名。飞书链路下源文件是中间产物（_feishu_pull.xlsx），
    # 文件名属于技术元数据，不能直接摆给运营看，故由调用方传入业务名覆盖。
    ap.add_argument('--src-name', default='', dest='src_name')
    ap.add_argument('--sch-name', default='', dest='sch_name')
    ap.add_argument('--out', default=os.path.join(HERE, 'data.json'))
    ap.add_argument('--no-split', action='store_true',
                    help='源数据本身已按场次分开时停用连播拆分补丁（飞书源必须带）')
    args = ap.parse_args()

    wb = openpyxl.load_workbook(args.src, data_only=True)
    sched = load_schedule(args.sch)
    sched_days = sorted({k[0] for k in sched})
    rhythm = load_rhythm(args.src)
    targets = load_targets(args.src)
    # SPLIT_RULES 是给「本地导出把连播两场并成一条」打的补丁。
    # 飞书源里 2026-10-20 本来就是中班 4,345（陈思颖）与晚班 133.4 万（赵亚男）
    # 两条独立记录，再拆一次会把正确数据拆错，所以飞书链路上必须 --no-split。
    if not args.no_split:
        targets = apply_target_splits(targets)

    # ---------- 场次主表 ----------
    rows = list(wb['直播单场数据源'].iter_rows(min_row=2, values_only=True))
    sessions = []
    matched = unmatched_in_range = 0
    miss_rhythm = 0
    shift_hours = {}
    for r in rows:
        if not r[0]:
            continue
        d = dstr(r[0])
        shift = (str(r[5]).strip() if r[5] else '')
        # 主播优先取场次行自带的「实际出镜人」（飞书链路第 28 列 = 源表 H 列）；
        # 本地 27 列的 Excel 源没有这一列，自动回退到排班表，两条链路互不影响。
        # 改用行级归属的原因：排班表一个格子只能填一个人，表达不了同日同班次换人，
        # 也放不下「数字人」和历史离场主播（排班表只有当前在岗的 7 个人）。
        an_row = str(r[27]).strip() if len(r) > 27 and r[27] else ''
        anchor = an_row or sched.get((d, shift))
        if anchor:
            matched += 1
        elif sched_days and sched_days[0] <= d <= sched_days[-1] and shift != '数字人':
            unmatched_in_range += 1

        # 记录各班次真实开播时间分布
        if r[1]:
            hh = str(r[1])[:2]
            if hh.isdigit():
                shift_hours.setdefault(shift, []).append(int(hh))

        gmv, rf = f(r[6]), f(r[7])
        dur_min = f(r[11])
        net = (gmv - rf) if (gmv is not None and rf is not None) else None

        flag = ''
        if dur_min is not None and dur_min < 10:
            flag = 'short'
        elif dur_min is not None and dur_min > 720:
            flag = 'long'

        title = (str(r[2]).strip() if r[2] else '')[:36]
        rn, rt, mech = rhythm.get(d, (RHYTHM_EMPTY, RHYTHM_EMPTY, ''))
        if d not in rhythm:
            miss_rhythm += 1
        sessions.append({
            'd': d,
            'sh': shift,
            'an': anchor or '',
            't': title,
            'rn': rn,          # 官方活动节奏名（已归一）
            'rt': rt,          # 官方类型：活动 / 日销
            'mg': mech,        # 直播间机制（仅少量日期有值）
            'gmv': r0(gmv), 'rf': r0(rf), 'net': r0(net),
            'dur': round(dur_min, 1) if dur_min is not None else None,
            'uv': f(r[9]),
            'ep': f(r[15]), 'cp': f(r[17]),
            'gcp': f(r[19]), 'ac': f(r[20]), 'bp': f(r[22]),
            'fans': f(r[14]),
            'flag': flag,
            'sp': '',          # 连播拆分备注，非空表示该条由连播场次拆分而来
            'fx': 0,           # 归属标记，由 fix_anchors() 统一打：1=单行按班次归位，2=两行填反已互换
        })

    # ---------- 主播归属兜底：源表 H 列与班次冲突 ----------
    # 必须放在场次全部读完、连播拆分之前：判断依据是「同日多行互为对方」，
    # 拆分后时长会被权重改写，配对条件就不成立了。
    anchor_fix_n, anchor_swap_n, swap_detail = fix_anchors(sessions)
    for _d, _name, _gmv, _qsh, _pdur in swap_detail:
        print('  ! 归属互换    : %s 数字人班次(%.0f 分钟)填了「%s」、%s班填了「数字人」，已按行互换（%s 归回 %.2f 元），源表 H 列待订正'
              % (_d, _pdur, _name, _qsh, _qsh, _gmv))

    sessions.sort(key=lambda x: (x['d'], x['sh']))
    raw_count = len(sessions)

    # 连播场次拆分（见文件头 SPLIT_RULES），飞书源已分开则跳过
    if SPLIT_RULES and not args.no_split:
        sessions = apply_splits(sessions)

    # ---------- 店铺日级 ----------
    shop = {}
    for r in wb['退款率数据源'].iter_rows(min_row=2, values_only=True):
        if not r[0]:
            continue
        d = dstr(r[0])
        scene = str(r[3]).strip() if r[3] else ''
        pay, refund, refund_ord = f(r[5]), f(r[7]), f(r[6])
        rec = shop.setdefault(d, {'pay': None, 'onlyRefund': 0.0, 'allRefund': 0.0, 'refundOrd': 0.0, 'scenes': {}})
        rec['scenes'][scene] = refund or 0.0
        if scene == '全部':
            rec['pay'] = pay
            rec['allRefund'] = refund or 0.0
            rec['refundOrd'] = refund_ord or 0.0
        elif scene in ONLY_REFUND_SCENES:
            rec['onlyRefund'] += (refund or 0.0)

    shop_daily = []
    for d in sorted(shop):
        rec = shop[d]
        pay = rec['pay']
        ship = (pay - rec['onlyRefund']) if pay is not None else None
        shop_daily.append({
            'd': d,
            'pay': r0(pay),
            'onlyRefund': r0(rec['onlyRefund']),
            'retRefund': r0(rec['scenes'].get('退货退款', 0.0)),
            'allRefund': r0(rec['allRefund']),
            'ship': r0(ship),
            'scenes': {k: r0(v) for k, v in rec['scenes'].items() if v},
        })

    # ---------- 单品退款：商品维度 + 商品×日 ----------
    # 一次遍历把五类场景分到三个桶：
    #   pay  = 场景「全部」的支付金额（各场景行的支付金额是该商品的重复值，只取「全部」）
    #   only = 三个「仅退款」场景的退款金额（未发货 / 在途 / 已收到货）
    #   ret  = 场景「退货退款」的退款金额
    # 只有出现过「全部」行的 (日, 商品) 才落库——没有支付行的纯退款记录会让
    # 发货金额算成负数，属源表残行，直接剔除。
    cell = {}
    names = {}
    for r in wb['退款数据源-单品'].iter_rows(min_row=2, values_only=True):
        if not r[2]:
            continue
        pid = str(r[2]).strip()
        scene = str(r[5]).strip() if r[5] else ''
        d = dstr(r[0])
        c = cell.setdefault((d, pid), {'pay': 0.0, 'only': 0.0, 'ret': 0.0})
        if scene == '全部':
            c['pay'] += (f(r[7]) or 0.0)
            if pid not in names:
                names[pid] = (str(r[3]).strip() if r[3] else '')[:40]
        elif scene == '退货退款':
            c['ret'] += (f(r[9]) or 0.0)
        elif scene in ONLY_REFUND_SCENES:
            c['only'] += (f(r[9]) or 0.0)

    goods = {}
    for (d, pid), c in cell.items():
        if c['pay'] <= 0:
            continue
        g = goods.setdefault(pid, {'pay': 0.0, 'only': 0.0, 'ret': 0.0})
        g['pay'] += c['pay']
        g['only'] += c['only']
        g['ret'] += c['ret']

    match = {}
    for r in wb['商品匹配关系'].iter_rows(min_row=2, values_only=True):
        if not r[0]:
            continue
        match[str(r[0]).strip()] = {
            'cat': str(r[2]).strip() if r[2] else '',
            'prod': str(r[3]).strip() if r[3] else '',
        }

    # 商品索引：按累计支付降序，前端按索引引用
    order = sorted(goods.keys(), key=lambda k: -goods[k]['pay'])
    gidx = {pid: i for i, pid in enumerate(order)}
    goods_meta = []
    for pid in order:
        m = match.get(pid, {})
        goods_meta.append([pid, names.get(pid, ''), m.get('cat') or '未匹配', m.get('prod') or '未匹配'])

    # 商品×日：[索引, 支付, 仅退款, 退货退款]，步长 4
    gd = {}
    for (d, pid), c in cell.items():
        if c['pay'] <= 0:
            continue
        i = gidx.get(pid)
        if i is None:
            continue
        gd.setdefault(d, []).extend([i, round(c['pay'], 1), round(c['only'], 1), round(c['ret'], 1)])

    # ---------- 直播归因：商品 × 日 的订单支付与退款（订单明细表） ----------
    # 用途：单品明细的「直播间金额 / 渗透率 / 直播间退货率」。
    # 订单表「场次ID」记的是【支付时】用户所在的场，场次表「成交金额」记的是
    # 【下单时】归集到该场，两者是不同口径，比值稳定但不等于 1：
    #   实测逐日 k = 场次GMV / 订单支付：P10~P90 = 0.34~0.60、中位 0.47、
    #   62 天里没有一天落在 0.8~1.25 → 是系统性口径差（跨场复购、退单未扣），不是噪声。
    # 所以这里只下发商品×日的原始支付额，校准系数 k 由前端按【当前筛选区间】实时算，
    # 任何区间都自洽，也不会把某个区间的估算值固化成事实。
    # 退款场景结构：订单表没有「退款场景」，但 cell（退款数据源-单品）有商品×支付日的场景。
    # 「时间类型」在该表全部是「订单支付时间」，与订单明细按支付日归因完全同源，
    # 所以可以用【同商品同日】的 退货退款 ÷（退货退款 + 仅退款）作拆分比，
    # 把订单明细里那笔退款的「金额」拆成退货退款与仅退款两桶。
    # 两级兜底：该日无记录 → 该商品全区间比 → 全表比。
    g_ret, g_only = defaultdict(float), defaultdict(float)
    for (d, pid), c in cell.items():
        g_ret[pid] += c['ret']
        g_only[pid] += c['only']
    _tr, _to = sum(g_ret.values()), sum(g_only.values())
    glob_share = _tr / (_tr + _to) if (_tr + _to) > 0 else 0.0

    lcell = {}
    live_pay = 0.0
    live_goods = set()
    live_days = set()
    live_rf = 0.0          # 订单明细退款总额
    live_rf_day = 0.0      # 其中能拿到同日同商品场景记录的（用于报覆盖率）
    live_sess = set()

    def is_dt(x):
        s = str(x)[:10]
        return len(s) == 10 and s[0].isdigit()

    for r in wb['订单数据'].iter_rows(min_row=2, values_only=True):
        if not r[1]:
            continue
        gi = gidx.get(str(r[7]).strip() if r[7] else '')
        if gi is None:
            continue
        pt = dstr(r[11])
        if not is_dt(pt):
            continue
        pay = f(r[12]) or 0.0
        rf = f(r[16]) or 0.0
        # 退款拆场景：金额取订单明细的真实退款额，结构借同商品同日的店铺场景占比。
        # 不能反过来用「有无确认收货时间」判——只有 7.2% 的退款行带收货时间，会把
        # 退货退款低估到 1/5，正是此前这一列只能显示「—」的原因。
        rf_ret = 0.0
        if rf > 0:
            pid = str(r[7]).strip() if r[7] else ''
            c_ref = cell.get((pt, pid))
            if c_ref and (c_ref['ret'] + c_ref['only']) > 0:
                share = c_ref['ret'] / (c_ref['ret'] + c_ref['only'])
                live_rf_day += rf
            elif (g_ret.get(pid, 0.0) + g_only.get(pid, 0.0)) > 0:
                share = g_ret[pid] / (g_ret[pid] + g_only[pid])
            else:
                share = glob_share
            rf_ret = rf * share
        c = lcell.setdefault((pt, gi), [0.0, 0.0, 0.0])
        c[0] += pay
        c[1] += rf
        c[2] += rf_ret
        live_pay += pay
        live_rf += rf
        live_goods.add(str(r[7]).strip())
        live_days.add(pt)
        live_sess.add(str(r[1]).strip())

    # [商品索引, 订单支付, 订单退款, 其中退货退款], 步长 4
    # 第 4 位含义已从「其中已确认收货」换成「其中退货退款」（场景结构拆分值），
    # 前端直播间退货率 = 第4位 ÷（第2位 − 第3位 + 第4位），与店铺口径同式。
    lgd = {}
    for (d, gi), c in sorted(lcell.items()):
        lgd.setdefault(d, []).extend([gi, round(c[0], 1), round(c[1], 1), round(c[2], 1)])

    live_meta = {
        'from': min(live_days) if live_days else '',
        'to': max(live_days) if live_days else '',
        'days': len(live_days),
        'goods': len(live_goods),
        'sessions': len(live_sess),
        'pay': round(live_pay, 1),
        'rf': round(live_rf, 1),
        'retShare': round(glob_share, 4),
        'retCover': round(live_rf_day / live_rf, 4) if live_rf > 0 else 0.0,
    }

    anchors = sorted({s['an'] for s in sessions if s['an']})
    with_anchor = [s for s in sessions if s['an']]

    # 节奏清单：按场次数降序，前端筛选器直接照此排序
    rhythm_counts = Counter(s['rn'] for s in sessions)
    rhythm_list = [k for k, _ in rhythm_counts.most_common()]

    # 目标：只统计「既有目标、又有实际场次」的日子，避免拿空白天凑达成率
    tgt_days = sorted(targets)
    day_gmv = {}
    for s in sessions:
        day_gmv[s['d']] = day_gmv.get(s['d'], 0.0) + (s['gmv'] or 0.0)
    tgt_cover = [d for d in tgt_days if d in day_gmv]
    tgt_sum = sum(sum(targets[d]) for d in tgt_days)
    tgt_cover_sum = sum(sum(targets[d]) for d in tgt_cover)
    tgt_cover_act = sum(day_gmv[d] for d in tgt_cover)

    meta = {
        'generated': datetime.datetime.now(CN_TZ).strftime('%Y-%m-%d %H:%M:%S'),
        'src': args.src_name or os.path.basename(args.src),
        'sch': args.sch_name or os.path.basename(args.sch),
        'sessions': len(sessions),
        'sessionsRaw': raw_count,
        'splitSessions': len(sessions) - raw_count,
        'dateFrom': sessions[0]['d'] if sessions else '',
        'dateTo': sessions[-1]['d'] if sessions else '',
        'anchorSessions': len(with_anchor),
        'anchorFrom': with_anchor[0]['d'] if with_anchor else '',
        'anchorTo': with_anchor[-1]['d'] if with_anchor else '',
        'anchorDays': len({s['d'] for s in with_anchor}),
        'anchorCount': len(anchors),
        'anchorFix': anchor_fix_n,   # 单行填错、已按班次归「数字人」的场次数
        'anchorSwap': anchor_swap_n,  # 两行主播填反、已按行互换的组数（每组 2 场）
        'schedFrom': sched_days[0] if sched_days else '',
        'schedTo': sched_days[-1] if sched_days else '',
        'unmatchedInSchedRange': unmatched_in_range,
        'shopFrom': shop_daily[0]['d'] if shop_daily else '',
        'shopTo': shop_daily[-1]['d'] if shop_daily else '',
        'goodsCount': len(goods_meta),
        'shiftHours': {k: round(sum(v) / len(v), 1) for k, v in shift_hours.items()},
        'rhythms': rhythm_list,
        'rhythmCounts': dict(rhythm_counts),
        'rhythmFrom': '天猫活动节奏（官方表）',
        'rhythmDays': len(rhythm),
        'rhythmMiss': miss_rhythm,
        'rhythmMechDays': sum(1 for s in sessions if s['mg']),
        'typeCounts': dict(Counter(s['rt'] for s in sessions)),
        'shifts': ['数字人', '早', '中', '晚'],
        'targetFrom': tgt_days[0] if tgt_days else '',
        'targetTo': tgt_days[-1] if tgt_days else '',
        'targetDays': len(tgt_days),
        'targetCoverDays': len(tgt_cover),
        'targetSum': round(tgt_sum, 1),
        'targetCoverSum': round(tgt_cover_sum, 1),
        'targetCoverAct': round(tgt_cover_act, 1),
        'targetNote': '分日销售目标，按 数字人/早/中/晚 四班次拆分（源表「天猫排班及目标表」H~K 列）',
    }

    out = {
        'meta': meta,
        'anchors': anchors,
        'sessions': sessions,
        'shopDaily': shop_daily,
        'goodsMeta': goods_meta,
        'gd': gd,
        'liveDaily': lgd,
        'liveMeta': live_meta,
        'targets': targets,
    }
    with open(args.out, 'w', encoding='utf-8') as fp:
        json.dump(out, fp, ensure_ascii=False, separators=(',', ':'))

    js_out = os.path.join(os.path.dirname(args.out), 'data.js')
    with open(js_out, 'w', encoding='utf-8') as fp:
        fp.write('window.__DATA__=')
        json.dump(out, fp, ensure_ascii=False, separators=(',', ':'))
        fp.write(';')

    ver = stamp_data_version(js_out)

    size = os.path.getsize(args.out) / 1024
    print('=' * 54)
    print('场次总数        :', meta['sessions'], f"({meta['dateFrom']} ~ {meta['dateTo']})")
    print('有主播场次      :', meta['anchorSessions'], f"({meta['anchorFrom']} ~ {meta['anchorTo']}, {meta['anchorDays']}天)")
    print('主播人数        :', meta['anchorCount'], anchors if len(anchors) <= 12 else '')
    if anchor_fix_n:
        print('  ! 归属修正    :', anchor_fix_n, '场「班次=数字人 但出镜人≠数字人」（无配对）已按班次归位，源表 H 列待订正')
    if anchor_swap_n:
        print('  ! 归属互换    :', anchor_swap_n, '组「同日出镜人与班次填反」已按行互换回来，源表 H 列待订正')
    print('排班覆盖        :', f"{meta['schedFrom']} ~ {meta['schedTo']}，区间内未匹配 {meta['unmatchedInSchedRange']}")
    print('店铺日级        :', len(shop_daily), f"({meta['shopFrom']} ~ {meta['shopTo']})")
    print('商品数 / 商品日 :', meta['goodsCount'], '/', len(gd), '天')
    print('直播归因明细    :', live_meta['goods'], '商品 /', live_meta['days'], '天 /',
          live_meta['sessions'], '场', f"({live_meta['from']} ~ {live_meta['to']})",
          '支付', f"{live_meta['pay']:,.0f}")
    print('班次开播均值    :', meta['shiftHours'])
    print('活动节奏        : 日历', meta['rhythmDays'], '天 / 节奏名', len(rhythm_list),
          '个 / 未匹配场次', meta['rhythmMiss'])
    print('  活动/日销     :', meta['typeCounts'])
    print('  场次最多      :', '、'.join(f'{k}{v}' for k, v in rhythm_counts.most_common(8)))
    print('  有机制日期场次:', meta['rhythmMechDays'])
    print('销售目标        :', meta['targetDays'], '天', f"({meta['targetFrom']} ~ {meta['targetTo']})",
          '合计', f"{meta['targetSum']:,.0f}", '元')
    print('  有实际的天数  :', meta['targetCoverDays'], '天，目标', f"{meta['targetCoverSum']:,.0f}",
          '/ 实际', f"{meta['targetCoverAct']:,.0f}",
          f"（达成 {meta['targetCoverAct'] / meta['targetCoverSum'] * 100:.1f}%）" if meta['targetCoverSum'] else '')
    print('输出            :', args.out, f'{size:.0f} KB')
    print('=' * 54)


if __name__ == '__main__':
    main()
