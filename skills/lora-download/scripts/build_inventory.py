#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 decisions.json 汇总成可读的 LoRA 清单 Excel。

用法:
  python3 build_inventory.py --decisions decisions.json --out LoRA清单.xlsx
  python3 build_inventory.py --decisions decisions.json --out LoRA清单.xlsx --missing missing.json

输出 sheet:
  LoRA总表 / 分类总览 / 重复项 / 汇总 / 说明 [ / 待补清单 ]
"""
import argparse
import json
import os
from collections import Counter, defaultdict

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

HEADERS = ["序号", "模型名字", "LoRA名字", "哈希值(SHA256)", "触发词", "分类", "用途说明",
           "底模", "大小(MB)", "文件路径", "重复", "Civitai模型ID"]
BASE_ORDER = ["MOSS Image", "Krea 2", "Anima", "Illustrious", "Qwen-Image",
              "Qwen 2.1", "MiniMax H3", "ZImageBase", "Pony", "SDXL", "SD 1.5",
              "Flux.1", "未知"]
CLASS_ORDER = ["工具类", "画风类", "角色类"]

HEAD_FILL = PatternFill("solid", fgColor="EAF1FB")
HEAD_FONT = Font(bold=True, color="1F2937")
THIN = Side(style="thin", color="C9D6E8")


def style_header(ws, ncols):
    for c in range(1, ncols + 1):
        cell = ws.cell(row=1, column=c)
        cell.font = HEAD_FONT
        cell.fill = HEAD_FILL
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = Border(bottom=THIN)
    ws.row_dimensions[1].height = 26
    ws.freeze_panes = "A2"
    ws.auto_filter.ref = f"A1:{get_column_letter(ncols)}{ws.max_row}"


def write_table(ws, headers, rows, widths=None):
    ws.append(headers)
    for row in rows:
        ws.append(row)
    style_header(ws, len(headers))
    if widths:
        for i, w in enumerate(widths, 1):
            ws.column_dimensions[get_column_letter(i)].width = w


def sort_key(item):
    base = item["base"]
    bi = BASE_ORDER.index(base) if base in BASE_ORDER else len(BASE_ORDER)
    ci = CLASS_ORDER.index(item["cls"]) if item["cls"] in CLASS_ORDER else 9
    return (bi, ci, item["name"].lower())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--decisions", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--missing", default="", help="待补清单 JSON：[{name, status, note}]")
    ap.add_argument("--title", default="LoRA清单")
    args = ap.parse_args()

    items = json.load(open(args.decisions, encoding="utf-8"))
    items.sort(key=sort_key)

    # 重复标记
    groups = defaultdict(list)
    for i, it in enumerate(items, 1):
        it["seq"] = i
        groups[it["sha256"]].append(it)
    for sha, group in groups.items():
        if len(group) > 1:
            for it in group:
                it["dup"] = "重复"

    wb = Workbook()
    ws = wb.active
    ws.title = "LoRA总表"
    rows = [[it["seq"], it["model_name"], os.path.splitext(it["name"])[0], it["sha256"],
             it["trigger"], it["cls"], it["use"], it["base"], it["size_mb"],
             it["path"], it.get("dup", ""), it["model_id"]] for it in items]
    write_table(ws, HEADERS, rows,
                [6, 42, 34, 66, 30, 10, 30, 14, 10, 66, 8, 12])

    # 分类总览
    ws = wb.create_sheet("分类总览")
    bases = [b for b in BASE_ORDER if any(i["base"] == b for i in items)]
    bases += sorted({i["base"] for i in items} - set(bases))
    mat = [[b] + [sum(1 for i in items if i["base"] == b and i["cls"] == c)
                  for c in CLASS_ORDER] + [sum(1 for i in items if i["base"] == b)]
           for b in bases]
    total = ["合计"] + [sum(1 for i in items if i["cls"] == c) for c in CLASS_ORDER] + [len(items)]
    write_table(ws, ["底模"] + CLASS_ORDER + ["合计"], mat + [total], [18, 10, 10, 10, 10])
    for c in range(1, 6):
        ws.cell(row=ws.max_row, column=c).font = Font(bold=True)

    # 重复项
    ws = wb.create_sheet("重复项")
    dup_rows = []
    for sha, group in groups.items():
        if len(group) > 1:
            dup_rows.append([sha, len(group), ", ".join(str(i["seq"]) for i in group),
                             " | ".join(i["name"] for i in group),
                             " | ".join(i["path"] for i in group)])
    write_table(ws, ["哈希值(SHA256)", "数量", "序号", "文件名", "路径"], dup_rows,
                [66, 8, 14, 50, 70])

    # 汇总
    ws = wb.create_sheet("汇总")
    uniq = len(groups)
    write_table(ws, ["分类", "数量"], [
        *[[c, sum(1 for i in items if i["cls"] == c)] for c in CLASS_ORDER],
        ["合计", len(items)],
        ["", ""],
        ["去重后唯一文件", uniq],
        ["重复文件", len(items) - uniq],
    ], [18, 10])

    # 说明
    ws = wb.create_sheet("说明")
    notes = [
        ["项目", "说明"],
        ["扫描范围", "递归扫描 ComfyUI loras 目录，.safetensors，2MB~3.6GB"],
        ["原始命中", f"{len(items)} 个 LoRA（已剔除 VAE / 文本编码器 / 放大模型 / ControlNet 等非 LoRA）"],
        ["去重结果", f"按 SHA256 去重后 {uniq} 个唯一文件，{len(items) - uniq} 个重复副本"],
        ["哈希算法", "SHA256 全文件流式计算，可用于 Civitai by-hash 反查与下载前查重"],
        ["触发词来源", "优先 Civitai trainedWords；其次 safetensors 头部 modelspec.trigger_phrase / ss_tag_frequency；都没有则标「无（直接生效）」"],
        ["分类口径", "工具类＝滑块、画质/细节、加速、去码/破限、编辑、机位控制、背景合成、解剖调整；画风类＝画师风格、渲染质感、IP 画风、光影/配色；角色类＝具体角色形象"],
        ["模型名字", "Civitai 收录的模型标题；未收录的本地/自制模型标「未收录（底模）」"],
        ["归档路径", r"models\loras\<底模文件夹>\<工具类/画风类/角色类>\<文件名>；重复副本统一放入 _重复文件\<底模>\<分类>"],
    ]
    write_table(ws, notes[0], notes[1:], [16, 110])

    # 待补清单（可选）
    if args.missing and os.path.isfile(args.missing):
        miss = json.load(open(args.missing, encoding="utf-8"))
        ws = wb.create_sheet("待补清单")
        write_table(ws, ["名称", "状态", "备注"],
                    [[m.get("name"), m.get("status"), m.get("note", "")] for m in miss],
                    [50, 12, 50])

    wb.save(args.out)
    print(f"OK {len(items)} 条，唯一 {uniq}，重复 {len(items) - uniq} -> {args.out}")
    print("分类", dict(Counter(i["cls"] for i in items)))


if __name__ == "__main__":
    main()
