# -*- coding: utf-8 -*-
"""
天猫直播看板 · 飞书源表探测（只读，不写任何业务文件）

用途：自建应用拿到 app_id / app_secret 后，先跑这个确认三件事
    1. 凭证能不能换到 tenant_access_token（应用建对了没有）
    2. 应用有没有被授权读这张表（协作者加没加）
    3. 表里到底有哪些 sheet、每个 sheet 多少行列、表头长什么样

这一步跑通，才能按真实结构写同步脚本。跑不通就先别往下走。

用法（Windows 下在项目根目录执行）：

    set FEISHU_APP_ID=cli_xxxxxxxx
    set FEISHU_APP_SECRET=xxxxxxxx
    python tools/feishu_probe_tmall.py --wiki-token WdfBwD2zNisJMnk0uRhc6QrCnef

如果 wiki 权限没批下来、解析不到文档号，改用直接文档号：

    python tools/feishu_probe_tmall.py --spreadsheet-token xxxxxxxx

输出：屏幕打印 + 写一份 _probe_report.md（不含凭证，可直接贴给 AI 或留档）
"""
import argparse
import datetime
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

BASE = "https://open.feishu.cn/open-apis"
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

# 口径脚本 build_data.py 当前依赖的两份源表、7 个 sheet。
# 这里只用来做「有没有搬全」的对照，不做列位强校验——列位校验等看到真实表头再写死。
REQUIRED = [
    ("直播字段V2.xlsx", "直播单场数据源"),
    ("直播字段V2.xlsx", "订单数据"),
    ("直播字段V2.xlsx", "退款率数据源"),
    ("直播字段V2.xlsx", "退款数据源-单品"),
    ("直播字段V2.xlsx", "商品匹配关系"),
    ("10-11月天猫排班表.xlsx", "天猫排班及目标表"),
    ("10-11月天猫排班表.xlsx", "天猫活动节奏"),
]


def _request(url, token=None, payload=None, method=None):
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        method = method or "POST"
    req = urllib.request.Request(url, data=data, method=method or "GET")
    req.add_header("Content-Type", "application/json; charset=utf-8")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read().decode("utf-8"))
        except Exception:
            raise SystemExit("[FATAL] HTTP %s for %s" % (e.code, url))
    except urllib.error.URLError as e:
        raise SystemExit(
            "[FATAL] 连不上 open.feishu.cn：%s\n"
            "  → 检查网络/代理；公司网有时会拦境外域名。" % e
        )


def get_token(app_id, app_secret):
    r = _request(BASE + "/auth/v3/tenant_access_token/internal",
                 payload={"app_id": app_id, "app_secret": app_secret})
    if r.get("code") != 0:
        msg = str(r.get("msg"))
        hint = ""
        if "app_id" in msg.lower() or "secret" in msg.lower() or r.get("code") in (10003, 10014):
            hint = "\n  → app_id / app_secret 不对。Secret 只在创建时完整显示，忘了就点「重置」。"
        print("[FATAL] 换 tenant_access_token 失败: %s %s%s" % (r.get("code"), msg, hint))
        raise SystemExit(2)
    return r["tenant_access_token"]


def resolve_sheet_token(token, wiki_token):
    """wiki 节点 → （电子表格 spreadsheetToken, 标题, 节点信息）"""
    url = BASE + "/wiki/v2/spaces/get_node?" + urllib.parse.urlencode(
        {"token": wiki_token, "obj_type": "wiki"})
    r = _request(url, token)
    if r.get("code") != 0:
        print("[FATAL] 读 wiki 节点失败: %s %s" % (r.get("code"), r.get("msg")))
        print("  常见原因：")
        print("   1) 应用缺 wiki:wiki:readonly 权限 → https://open.feishu.cn/app 里开通后需重新发布版本")
        print("   2) 知识库没把该应用加为成员 → 知识库右上角「设置 → 成员管理」添加应用")
        print("   3) 不想申请 wiki 权限 → 改用 --spreadsheet-token 直连（见脚本顶部用法）")
        raise SystemExit(3)
    node = r["data"]["node"]
    if node.get("obj_type") != "sheet":
        print("[FATAL] 该 wiki 节点不是电子表格，实际类型: %s" % node.get("obj_type"))
        raise SystemExit(3)
    return node["obj_token"], node.get("title", ""), node


def col_letter(idx):
    """0 → A, 27 → AB"""
    s = ""
    idx += 1
    while idx:
        idx, r = divmod(idx - 1, 26)
        s = chr(65 + r) + s
    return s


def list_sheets(token, st):
    url = BASE + "/sheets/v3/spreadsheets/%s/sheets/query" % st
    r = _request(url, token)
    if r.get("code") != 0:
        print("[FATAL] 读子表列表失败: %s %s" % (r.get("code"), r.get("msg")))
        print("  常见原因：应用缺 sheets:spreadsheet:readonly 权限，或没被加为该文档协作者。")
        print("  权限开通：https://open.feishu.cn/app/%s/auth?q=sheets:spreadsheet:readonly"
              % os.environ.get("FEISHU_APP_ID", "<APP_ID>"))
        raise SystemExit(4)
    out = []
    for s in r.get("data", {}).get("sheets", []):
        g = s.get("grid_properties") or {}
        out.append({
            "title": (s.get("title") or "").strip(),
            "sheet_id": s.get("sheet_id"),
            "rows": g.get("row_count") or 0,
            "cols": g.get("column_count") or 0,
            "index": s.get("index"),
        })
    return out


def read_head(token, st, sheet_id, ncols, nrows):
    ncols = max(1, min(ncols or 10, 60))
    rng = "%s!A1:%s%d" % (sheet_id, col_letter(ncols - 1), nrows)
    url = BASE + "/sheets/v2/spreadsheets/%s/values/%s?valueRenderOption=UnformattedValue" % (
        st, urllib.parse.quote(rng, safe="!"))
    r = _request(url, token)
    if r.get("code") != 0:
        return None, "%s %s" % (r.get("code"), r.get("msg"))
    return ((r.get("data") or {}).get("valueRange") or {}).get("values") or [], ""


def fmt_cell(v):
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    s = str(v)
    return s if len(s) <= 22 else s[:21] + "…"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--app-id", default=os.environ.get("FEISHU_APP_ID", ""))
    ap.add_argument("--app-secret", default=os.environ.get("FEISHU_APP_SECRET", ""))
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--wiki-token", help="wiki 节点 token，如 WdfBwD2zNisJMnk0uRhc6QrCnef")
    g.add_argument("--spreadsheet-token", help="电子表格 token，形如 shtcnxxxx / SOxdsxki...")
    ap.add_argument("--head-rows", type=int, default=3, help="每个 sheet 读前几行，默认 3")
    args = ap.parse_args()

    if not args.app_id or not args.app_secret:
        print("[FATAL] 缺凭证。先设置环境变量：")
        print("  set FEISHU_APP_ID=cli_xxxxxxxx")
        print("  set FEISHU_APP_SECRET=xxxxxxxx")
        raise SystemExit(1)

    print("=" * 62)
    print("天猫直播看板 · 飞书源表探测")
    print("时间:", datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
    print("应用:", args.app_id)
    print("=" * 62)

    token = get_token(args.app_id, args.app_secret)
    print("[1/4] 凭证有效，已换到 tenant_access_token")

    node = {}
    if args.wiki_token:
        st, title, node = resolve_sheet_token(token, args.wiki_token)
        print("[2/4] wiki 节点解析成功 → 文档《%s》" % title)
        print("      spreadsheetToken: %s" % st)
        print("      space_id: %s" % node.get("space_id", "-"))
    else:
        st, title = args.spreadsheet_token, ""
        print("[2/4] 直连文档号: %s（跳过 wiki 解析）" % st)

    sheets = list_sheets(token, st)
    print("[3/4] 读到 %d 个子表：" % len(sheets))
    for s in sheets:
        print("      · %-18s %s行 x %s列  id=%s"
              % (s["title"], s["rows"], s["cols"], s["sheet_id"]))

    print("[4/4] 读表头…")
    got = {s["title"] for s in sheets}
    lines = []
    lines.append("# 天猫直播看板 · 飞书源表探测报告")
    lines.append("")
    lines.append("- 时间：%s" % datetime.datetime.now().strftime("%Y-%m-%d %H:%M"))
    lines.append("- 应用：%s" % args.app_id)
    lines.append("- 文档：%s" % (title or "(直连)"))
    lines.append("- spreadsheetToken：%s" % st)
    if node:
        lines.append("- wikiToken：%s · space_id：%s" % (args.wiki_token, node.get("space_id", "-")))
    lines.append("")
    lines.append("## 子表清单（%d 个）" % len(sheets))
    lines.append("")
    lines.append("| # | 子表名 | 行 | 列 | sheet_id |")
    lines.append("|---|---|---|---|---|")
    for i, s in enumerate(sheets, 1):
        lines.append("| %d | %s | %s | %s | `%s` |" % (i, s["title"], s["rows"], s["cols"], s["sheet_id"]))

    lines.append("")
    lines.append("## 与现有口径脚本的对照")
    lines.append("")
    lines.append("| 现有源表 | 需要的 sheet | 飞书里找到了吗 | 行数 |")
    lines.append("|---|---|---|---|")
    for src, name in REQUIRED:
        hit = next((s for s in sheets if s["title"] == name), None)
        lines.append("| %s | %s | %s | %s |" % (
            src, name, "有" if hit else "**缺**", hit["rows"] if hit else "-"))

    miss = [n for _, n in REQUIRED if n not in got]
    lines.append("")
    if miss:
        lines.append("> 缺 %d 张：%s" % (len(miss), "、".join(miss)))
    else:
        lines.append("> 7 张全部在，可以进入下一步写同步脚本。")

    lines.append("")
    lines.append("## 每个子表的表头（前 %d 行）" % args.head_rows)
    for s in sheets:
        rows, err = read_head(token, st, s["sheet_id"], s["cols"], args.head_rows)
        lines.append("")
        lines.append("### %s（%s 行 x %s 列）" % (s["title"], s["rows"], s["cols"]))
        lines.append("")
        if err:
            lines.append("读取失败：%s" % err)
            print("      ! %s 读取失败: %s" % (s["title"], err))
            continue
        if not rows:
            lines.append("（空表）")
            continue
        lines.append("```")
        for ri, row in enumerate(rows, 1):
            cells = [fmt_cell(c) for c in row]
            while cells and cells[-1] == "":
                cells.pop()
            lines.append("行%d: %s" % (ri, " | ".join(cells)))
        lines.append("```")
        print("      · %s 表头 OK（%d 行）" % (s["title"], len(rows)))

    out = os.path.join(ROOT, "_probe_report.md")
    with open(out, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")

    print("=" * 62)
    print("报告已写入: %s" % out)
    if miss:
        print("缺 %d 张子表：%s" % (len(miss), "、".join(miss)))
        print("→ 先把缺的搬进来，再跑一次本脚本。")
    else:
        print("7 张子表齐全。把这个报告发给 AI，就可以按真实表头写同步脚本了。")
    print("=" * 62)
    return 0


if __name__ == "__main__":
    sys.exit(main())
