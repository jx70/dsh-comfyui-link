#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""扫描 LoRA 目录，输出 JSONL 清单（路径 / 大小 / SHA256 / safetensors 元数据）。

用法:
  python3 scan_lora.py --roots "<ComfyUI>/models/loras" --out lora_raw.jsonl
  python3 scan_lora.py --roots ./loras ./other --out raw.jsonl --min-mb 1 --max-mb 4000

设计要点:
  - 递归扫描 .safetensors，默认过滤 2MB~3.6GB 之外的碎片文件
  - 按文件名关键词剔除 VAE / 文本编码器 / 放大模型 / ControlNet 等非 LoRA
  - SHA256 全文件流式计算，可直接用于 Civitai by-hash 反查与下载前查重
"""
import argparse
import hashlib
import json
import os
import struct
import sys

NON_LORA_TOKENS = (
    "vae", "text_encoder", "text-encoder", "textencoder", "clip_l", "clip_g",
    "clip_vision", "t5xxl", "umt5", "esrgan", "upscale", "upscaler", "swinir",
    "controlnet", "control_net", "lllite", "embedding", "ipadapter", "ip-adapter",
)

META_KEYS = (
    "modelspec.trigger_phrase", "modelspec.title", "modelspec.architecture",
    "ss_base_model_version", "ss_network_module", "ss_network_dim", "ss_network_alpha",
)


def sha256_file(path, chunk=4 * 1024 * 1024):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(chunk), b""):
            h.update(block)
    return h.hexdigest().upper()


def read_safetensors_meta(path, max_header=64 * 1024 * 1024):
    """读取 safetensors 头部 __metadata__，失败返回空 dict。"""
    try:
        with open(path, "rb") as f:
            raw = f.read(8)
            if len(raw) < 8:
                return {}
            n = struct.unpack("<Q", raw)[0]
            if n <= 0 or n > max_header:
                return {}
            header = json.loads(f.read(n).decode("utf-8"))
    except Exception:
        return {}
    meta = header.get("__metadata__") or {}
    out = {k: meta[k] for k in META_KEYS if isinstance(meta.get(k), str)}
    tags = top_trigger_tags(meta.get("ss_tag_frequency"), limit=8)
    if tags:
        out["ss_top_tags"] = tags
    return out


def top_trigger_tags(raw, limit=8):
    """从 ss_tag_frequency 里挑出现频次最高的 tag。"""
    if not raw:
        return []
    try:
        data = json.loads(raw)
    except Exception:
        return []
    counter = {}
    if isinstance(data, dict):
        for bucket in data.values():
            if isinstance(bucket, dict):
                for tag, count in bucket.items():
                    try:
                        counter[tag] = counter.get(tag, 0) + int(count)
                    except (TypeError, ValueError):
                        continue
    return [t for t, _ in sorted(counter.items(), key=lambda kv: -kv[1])[:limit]]


def looks_like_lora(name):
    low = name.lower()
    return not any(token in low for token in NON_LORA_TOKENS)


def scan(roots, min_mb, max_mb, do_hash=True):
    seen = set()
    for root in roots:
        root = os.path.abspath(root)
        for dirpath, _dirs, files in os.walk(root):
            for fn in files:
                if not fn.lower().endswith(".safetensors"):
                    continue
                if not looks_like_lora(fn):
                    continue
                path = os.path.join(dirpath, fn)
                key = os.path.normcase(path)
                if key in seen:
                    continue
                seen.add(key)
                try:
                    size = os.path.getsize(path)
                except OSError:
                    continue
                size_mb = size / 1024 / 1024
                if size_mb < min_mb or size_mb > max_mb:
                    continue
                rec = {
                    "path": path,
                    "name": fn,
                    "stem": os.path.splitext(fn)[0],
                    "dir": dirpath,
                    "size": size,
                    "size_mb": round(size_mb, 1),
                    "sha256": sha256_file(path) if do_hash else "",
                }
                rec["meta"] = read_safetensors_meta(path)
                yield rec


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--roots", nargs="+", required=True, help="LoRA 根目录，可多个")
    ap.add_argument("--out", required=True, help="输出 JSONL 路径")
    ap.add_argument("--min-mb", type=float, default=2)
    ap.add_argument("--max-mb", type=float, default=4000)
    ap.add_argument("--skip-hash", action="store_true", help="只列文件不计算哈希（快速盘点）")
    args = ap.parse_args()

    count = 0
    with open(args.out, "w", encoding="utf-8") as fh:
        for rec in scan(args.roots, args.min_mb, args.max_mb, not args.skip_hash):
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
            count += 1
            if count % 50 == 0:
                print(f"  scanned {count} ...", file=sys.stderr)
    print(f"OK {count} files -> {args.out}")


if __name__ == "__main__":
    main()
