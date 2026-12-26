#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把扫描结果判定为「底模 + 工具类/画风类/角色类」，产出 decisions.json。

用法:
  python3 classify_lora.py --raw lora_raw.jsonl --cache civitai_hash.json --out decisions.json
  python3 classify_lora.py ... --overrides overrides.json --review review.json

判定顺序（后者不覆盖前者）:
  1. overrides.json 人工指定（按文件名或哈希），最高优先级
  2. 工具类关键词：滑块 / 画质细节 / 加速 / 修复 / 去码 / 编辑 / 机位 / 背景 / 解剖
  3. 角色类关键词：character / 角色 / 指定角色名
  4. 画风类关键词：画师 / 渲染质感 / 光影 / IP 画风
  5. 都不命中 -> 画风类（默认）

规则是启发式，务必看 review.json 里列出的待人工复核项。
"""
import argparse
import json
import os
import re

TOOL_RULES = [
    ("少步加速推理", ("turbo", "lightning", "lcm", "dmd2", "dmd", "hyper", "accelerat",
                 "accelerator", "加速", "少步", "4step", "8step", "1step")),
    ("去码/破限工具", ("decensor", "去码", "bypass", "refusal", "破限", "uncensor", "nudify")),
    ("Qwen 图像编辑", ("qwen", "换头", "换脸", "换身", "faceswap", "face_swap", "body_swap",
                   "扩图", "万物移除", "remove", "一致性")),
    ("机位/镜头控制", ("camera", "机位", "镜头", "angle", "view_", "viewpoint")),
    ("背景合成工具", ("background", "背景合成")),
    ("解剖/形态调整", ("labia", "anatomy", "解剖", "pussy", "nipple", "areola", "body_shape",
                  "体型", "breast", "penis", "vagina")),
    ("手部/足部修复", ("hands", "hand_", "_hand", "手部", "feet", "foot", "足部", "_足")),
    ("上下文/细节补全", ("context_detail", "细节补全", "tweaker", "detaile")),
    ("细节/画质增强", ("detailer", "detail", "细节", "画质", "quality", "enhance", "boost",
                  "masterpiece", "杰作", "审美", "aesthetic", "highres", "高清", "sharpen")),
    ("数值滑块", ("slider", "滑块", "adjuster", "adjust", "weight", "strength")),
]

CHAR_HINTS = ("character", "角色", "chara_", "_chara")

STYLE_RULES = [
    ("光影风格", ("light", "光影", "shadow", "lighting", "chroma")),
    ("渲染质感", ("3d", "render", "质感", "texture", "skin", "皮肤", "realism", "写实",
              "photo", "摄影", "film", "胶片")),
    ("IP/游戏画风", ("nai", "niji", "anime", "二次元", "illustration", "comic", "漫画")),
    ("画师/个人画风", ("style", "画风", "art", "artist")),
]

# 疑似角色：出现知名作品名，但规则难判定，列出来让人工确认
FRANCHISE_HINTS = (
    "arknights", "明日方舟", "终末地", "endfield", "genshin", "原神", "blue archive",
    "碧蓝档案", "bluearchive", "zenless", "绝区零", "honkai", "崩坏", "star rail",
    "星穹铁道", "nikke", "azur lane", "碧蓝航线", "fate", "vocaloid", "初音",
)

CIVITAI_BASE_MAP = {
    "illustrious": "Illustrious",
    "pony": "Pony",
    "sdxl 1.0": "SDXL",
    "sd 1.5": "SD 1.5",
    "flux.1 d": "Flux.1",
    "qwen image": "Qwen-Image",
}

FOLDER_HINTS = (
    ("krea2", "Krea 2"), ("krea 2", "Krea 2"), ("k2", "Krea 2"),
    ("moss", "MOSS Image"), ("anima", "Anima"),
    ("illustrious", "Illustrious"), ("noob", "Illustrious"),
    ("qwen", "Qwen-Image"), ("minimax", "MiniMax H3"), ("zimage", "ZImageBase"),
)

NAME_HINTS = (
    ("moss", "MOSS Image"), ("krea2", "Krea 2"), ("krea_2", "Krea 2"),
    ("anima", "Anima"), ("illustrious", "Illustrious"), ("noob", "Illustrious"),
    ("minimax", "MiniMax H3"), ("zimage", "ZImageBase"),
)

BASE_FOLDERS = {
    "MOSS Image": "moss",
    "Krea 2": "Krea2",
    "Anima": "Anima",
    "Illustrious": "Illustrious",
    "Qwen-Image": "qwen/Qwen-Image",
    "Qwen 2.1": "qwen/Qwen 2.1",
    "MiniMax H3": "MiniMax H3",
    "ZImageBase": "ZImageBase",
    "未知": "_未分类底模",
}


def base_folder(base):
    return BASE_FOLDERS.get(base, re.sub(r'[\\/:*?"<>|]', "_", base) or "_未分类底模")


def detect_base(rec, civ):
    if civ and civ.get("baseModel"):
        raw = civ["baseModel"].strip()
        mapped = CIVITAI_BASE_MAP.get(raw.lower())
        if mapped:
            return mapped
    parts = [p.lower() for p in os.path.normpath(rec["path"]).split(os.sep)]
    for seg in reversed(parts[:-1]):
        for hint, base in FOLDER_HINTS:
            if hint in seg:
                return base
    low = rec["name"].lower()
    for hint, base in NAME_HINTS:
        if hint in low:
            return base
    return "未知"


def pick_rule(low, rules):
    for label, keys in rules:
        for key in keys:
            if key in low:
                return label
    return None


def detect_class(rec, civ, char_keys):
    low = " ".join(filter(None, [
        rec["name"].lower(),
        (civ or {}).get("modelName", "").lower() if civ else "",
        (civ or {}).get("versionName", "").lower() if civ else "",
    ]))
    if any(k and k.lower() in low for k in char_keys):
        return "角色类", "角色形象 LoRA"
    if any(k in low for k in CHAR_HINTS):
        return "角色类", "角色形象 LoRA"
    tool = pick_rule(low, TOOL_RULES)
    if tool:
        return "工具类", tool
    style = pick_rule(low, STYLE_RULES)
    if style:
        return "画风类", style
    return "画风类", "画风/质感 LoRA"


def build_trigger(rec, civ):
    words = (civ or {}).get("trainedWords") or []
    if words:
        return ", ".join(words)
    meta = rec.get("meta") or {}
    if meta.get("modelspec.trigger_phrase"):
        return meta["modelspec.trigger_phrase"]
    if meta.get("ss_top_tags"):
        return ", ".join(meta["ss_top_tags"])
    return "无（直接生效）"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw", required=True)
    ap.add_argument("--cache", default="civitai_hash.json")
    ap.add_argument("--out", default="decisions.json")
    ap.add_argument("--overrides", default="", help="overrides.json：{文件名或哈希: {cls, use, base}}")
    ap.add_argument("--review", default="review.json")
    args = ap.parse_args()

    cache = {}
    if os.path.isfile(args.cache):
        with open(args.cache, encoding="utf-8") as fh:
            cache = json.load(fh)
    overrides = {}
    if args.overrides and os.path.isfile(args.overrides):
        with open(args.overrides, encoding="utf-8") as fh:
            overrides = json.load(fh)

    out, review = [], []
    for line in open(args.raw, encoding="utf-8"):
        line = line.strip()
        if not line:
            continue
        rec = json.loads(line)
        civ = cache.get(rec.get("sha256"))
        base = detect_base(rec, civ)
        cls, use = detect_class(rec, civ, [])
        ov = overrides.get(rec["name"]) or overrides.get(rec.get("sha256")) or {}
        cls = ov.get("cls", cls)
        use = ov.get("use", use)
        base = ov.get("base", base)
        model_name = (civ or {}).get("modelName") or f"未收录（{base}）"
        item = {
            "sha256": rec.get("sha256"),
            "path": rec["path"],
            "name": rec["name"],
            "size_mb": rec.get("size_mb"),
            "model_name": model_name,
            "trigger": build_trigger(rec, civ),
            "base": base,
            "cls": cls,
            "use": use,
            "model_id": (civ or {}).get("modelId") or "",
        }
        out.append(item)
        low = rec["name"].lower()
        if any(k in low for k in FRANCHISE_HINTS) and cls != "角色类":
            review.append({"name": rec["name"], "why": "含作品名，可能是角色却判成画风", "cls": cls})
        if cls == "画风类" and use == "画风/质感 LoRA":
            review.append({"name": rec["name"], "why": "未命中任何规则，默认画风", "cls": cls})

    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
    with open(args.review, "w", encoding="utf-8") as fh:
        json.dump(review, fh, ensure_ascii=False, indent=1)

    from collections import Counter
    print("总条数", len(out))
    print("分类", dict(Counter(x["cls"] for x in out)))
    print("底模", dict(Counter(x["base"] for x in out)))
    print(f"待人工复核 {len(review)} 条 -> {args.review}")


if __name__ == "__main__":
    main()
