#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""兜底槽位的判定：今天（北京）是否已经成功同步过。

背景
----
2026-12-04 主槽位 12:30 没有被 GitHub 触发（历史 event=schedule 运行次数为 0），
看板整天停在 12-02。于是给工作流加第二个 cron（北京 14:30）兜底，但兜底不能无脑再拉一遍
飞书——那是双倍请求、双倍时间。所以先判断：今天是否已经成功同步过。

判定规则（三条都要满足才跳过）
1. sync_meta.status == "ok"      —— 失败也会写 syncedAt，只看时间会把失败当成功
2. syncedAt 的日期 == 今天（北京）
3. syncedAt 可解析

输出约定
--------
stdout 只写 `skip=0/1`，供 `>> $GITHUB_OUTPUT` 直接消费；
人看的说明一律走 stderr，否则会污染 GITHUB_OUTPUT（GitHub 会把每行当成 key=value）。

为什么单独成脚本而不写在 workflow 的 shell 里：判断逻辑要能被本地单测覆盖，
时区也必须显式写死（runner 是 UTC，`date +%F` 直接拿会差 8 小时——这正是 12-03 那个
generated 时间戳 bug 的同一类坑）。
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import sys

CN_TZ = datetime.timezone(datetime.timedelta(hours=8))


def now_cn() -> datetime.datetime:
    return datetime.datetime.now(CN_TZ)


def parse_now(s: str | None) -> datetime.datetime:
    """--now 支持 'YYYY-MM-DD HH:MM'、'YYYY-MM-DDTHH:MM:SS+08:00' 等，无时区按北京时间。"""
    if not s:
        return now_cn()
    t = datetime.datetime.fromisoformat(s.replace(" ", "T"))
    if t.tzinfo is None:
        t = t.replace(tzinfo=CN_TZ)
    return t.astimezone(CN_TZ)


def decide(meta: dict, now: datetime.datetime) -> tuple[bool, str]:
    today = now.strftime("%Y-%m-%d")
    status = str(meta.get("status") or "").strip().lower()
    synced = str(meta.get("syncedAt") or "").strip()

    if not synced:
        return False, "sync_meta 里没有 syncedAt，判定为需要同步"
    if status != "ok":
        return False, "上次状态是 %r（非 ok），判定为需要同步" % (meta.get("status"),)
    if not synced[:10] == today:
        return False, "上次同步 %s，不是今天（%s），判定为需要同步" % (synced, today)
    return True, "今天（%s）已于 %s 成功同步，跳过" % (today, synced)


def main() -> int:
    ap = argparse.ArgumentParser(description="判断今天是否已成功同步（兜底 cron 用）")
    ap.add_argument("--meta", default="sync_meta.json", help="sync_meta.json 路径")
    ap.add_argument("--now", default=None, help="覆盖当前时间（测试用）")
    args = ap.parse_args()

    now = parse_now(args.now)
    try:
        with open(args.meta, encoding="utf-8") as fp:
            meta = json.load(fp)
    except FileNotFoundError:
        meta = {}
        sys.stderr.write("找不到 %s，按「需要同步」处理\n" % args.meta)
    except (OSError, ValueError) as e:
        meta = {}
        sys.stderr.write("读 %s 失败（%s），按「需要同步」处理\n" % (args.meta, e))

    skip, why = decide(meta, now)
    sys.stderr.write("[兜底判定] %s\n" % why)
    print("skip=%d" % (1 if skip else 0))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
