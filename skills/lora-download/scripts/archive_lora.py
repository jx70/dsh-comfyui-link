#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""按「底模 / 分类」把 LoRA 归档进子文件夹，重复副本单独隔离。

用法:
  python3 archive_lora.py --decisions decisions.json --root "<ComfyUI>/models/loras"          # 只预览
  python3 archive_lora.py --decisions decisions.json --root "..." --execute                        # 真正移动
  python3 archive_lora.py ... --execute --copy                                                    # 改为复制，保留原文件

规则:
  - 目标：<root>/<底模文件夹>/<工具类|画风类|角色类>/<原文件名>
  - 同一 SHA256 只保留一份主文件（优先已在 root 内、路径最短的那份），其余进
    <root>/_重复文件/<底模>/<分类>/
  - 同名冲突自动补 __<哈希前8位>，绝不覆盖
  - .metadata.json 伴随主文件一起移动
  - 移动后校验文件大小，并输出 move_log.json 与 decisions_moved.json
"""
import argparse
import json
import os
import shutil
from collections import defaultdict

from classify_lora import base_folder


def inside(path, root):
    return os.path.normcase(os.path.abspath(path)).startswith(
        os.path.normcase(os.path.abspath(root)) + os.sep)


def plan_moves(items, root, dup_dir):
    groups = defaultdict(list)
    for it in items:
        groups[it["sha256"]].append(it)
    canonical = {}
    for sha, group in groups.items():
        pool = [x for x in group if inside(x["path"], root)] or group
        canonical[sha] = sorted(pool, key=lambda x: (len(x["path"]), x["name"]))[0]

    plan = []
    for it in items:
        sub = os.path.join(base_folder(it["base"]), it["cls"])
        if groups[it["sha256"]] and canonical[it["sha256"]] is not it:
            sub = os.path.join(dup_dir, sub)
        target = os.path.join(root, sub, it["name"])
        plan.append({**it, "old": it["path"], "target": target,
                     "dup": canonical[it["sha256"]] is not it})

    used = defaultdict(int)
    for p in plan:
        key = os.path.normcase(p["target"])
        used[key] += 1
        if used[key] > 1:
            stem, ext = os.path.splitext(p["target"])
            p["target"] = f"{stem}__{p['sha256'][:8]}{ext}"
    return plan


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--decisions", required=True)
    ap.add_argument("--root", required=True, help="ComfyUI models/loras 根目录")
    ap.add_argument("--dup-dir", default="_重复文件")
    ap.add_argument("--out-log", default="move_log.json")
    ap.add_argument("--out-decisions", default="decisions_moved.json")
    ap.add_argument("--copy", action="store_true", help="复制而不是移动")
    ap.add_argument("--execute", action="store_true", help="不加时为 dry-run 预览")
    args = ap.parse_args()

    items = json.load(open(args.decisions, encoding="utf-8"))
    plan = plan_moves(items, args.root, args.dup_dir)

    missing = [p for p in plan if not os.path.isfile(p["old"])]
    moves = [p for p in plan if os.path.normcase(os.path.abspath(p["old"])) !=
             os.path.normcase(os.path.abspath(p["target"]))]
    dirs = sorted({os.path.dirname(p["target"]) for p in plan})
    print(f"共 {len(plan)} 条，需处理 {len(moves)} 条，重复副本 {sum(1 for p in plan if p['dup'])} 条")
    print(f"源文件缺失 {len(missing)} 条")
    for p in missing[:10]:
        print("  MISSING", p["old"])
    print(f"将涉及 {len(dirs)} 个目标目录：")
    for d in dirs:
        print("  ", d)

    if not args.execute:
        json.dump(plan, open(args.out_log, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
        print("dry-run：已写出计划，加 --execute 才会真正落盘")
        return

    log = []
    for p in plan:
        src, dst = p["old"], p["target"]
        if not os.path.isfile(src):
            log.append({**p, "status": "SOURCE_MISSING"})
            continue
        before = os.path.getsize(src)
        if os.path.normcase(os.path.abspath(src)) == os.path.normcase(os.path.abspath(dst)):
            log.append({**p, "status": "ALREADY_IN_PLACE"})
            continue
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if os.path.normcase(os.path.abspath(src)) == os.path.normcase(os.path.abspath(dst)):
            log.append({**p, "status": "ALREADY_IN_PLACE"})
            continue
        if args.copy:
            shutil.copy2(src, dst)
        else:
            shutil.move(src, dst)
        after = os.path.getsize(dst)
        meta = "none"
        src_meta = os.path.splitext(src)[0] + ".metadata.json"
        dst_meta = os.path.splitext(dst)[0] + ".metadata.json"
        if os.path.isfile(src_meta) and not os.path.exists(dst_meta):
            if args.copy:
                shutil.copy2(src_meta, dst_meta)
            else:
                shutil.move(src_meta, dst_meta)
            meta = "moved"
        elif os.path.exists(dst_meta):
            meta = "target_exists"
        log.append({**p, "status": "MOVED" if after == before else "SIZE_MISMATCH", "meta": meta})

    json.dump(log, open(args.out_log, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    moved = [{**p, "path": p["target"]} for p in plan]
    json.dump(moved, open(args.out_decisions, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    from collections import Counter
    print("完成", dict(Counter(x["status"] for x in log)))
    print(f"日志 {args.out_log}；更新后清单源 {args.out_decisions}")


if __name__ == "__main__":
    main()
