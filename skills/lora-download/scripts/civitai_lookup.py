#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""按 SHA256 反查 Civitai，补齐模型标题 / 触发词 / 底模 / 模型 ID。

用法:
  python3 civitai_lookup.py --raw lora_raw.jsonl --cache civitai_hash.json
  python3 civitai_lookup.py --raw lora_raw.jsonl --cache civitai_hash.json --proxy http://127.0.0.1:<PORT>

说明:
  - Civitai 在部分网络下直连不通，指定 --proxy 走本机代理
  - 结果按哈希缓存，重复运行只补缺口，不会重复请求
  - 未收录的模型缓存为 null，后续不会反复重试
"""
import argparse
import json
import os
import time
import urllib.error
import urllib.request

API = "https://civitai.com/api/v1/model-versions/by-hash/{}"


def load_json(path, default):
    if os.path.isfile(path):
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    return default


def build_opener(proxy):
    if not proxy:
        return urllib.request.build_opener()
    handler = urllib.request.ProxyHandler({"http": proxy, "https": proxy})
    return urllib.request.build_opener(handler)


def fetch(opener, sha, timeout=30):
    req = urllib.request.Request(API.format(sha), headers={
        "User-Agent": "Mozilla/5.0 (compatible; lora-inventory/1.0)",
        "Accept": "application/json",
    })
    with opener.open(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def compact(data):
    if not data:
        return None
    model = data.get("model") or {}
    return {
        "modelId": data.get("modelId") or model.get("id"),
        "versionName": data.get("name"),
        "modelName": model.get("name"),
        "modelType": model.get("type"),
        "baseModel": data.get("baseModel"),
        "trainedWords": data.get("trainedWords") or [],
        "nsfw": data.get("nsfw"),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw", required=True, help="scan_lora.py 生成的 JSONL")
    ap.add_argument("--cache", default="civitai_hash.json")
    ap.add_argument("--proxy", default="", help="如 http://127.0.0.1:<PORT>")
    ap.add_argument("--sleep", type=float, default=0.4, help="请求间隔秒")
    ap.add_argument("--limit", type=int, default=0, help="本次最多请求条数，0 为不限")
    args = ap.parse_args()

    cache = load_json(args.cache, {})
    opener = build_opener(args.proxy)

    hashes = []
    with open(args.raw, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            rec = json.loads(line)
            sha = rec.get("sha256")
            if sha and sha not in cache and sha not in hashes:
                hashes.append(sha)

    print(f"待查询 {len(hashes)} 个哈希，缓存已有 {len(cache)} 条")
    ok = failed = 0
    for i, sha in enumerate(hashes, 1):
        if args.limit and ok + failed >= args.limit:
            break
        try:
            cache[sha] = compact(fetch(opener, sha))
            ok += 1
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                cache[sha] = None
            else:
                failed += 1
                print(f"  ! HTTP {exc.code} {sha[:12]}")
        except Exception as exc:  # 网络抖动不写缓存，下次重试
            failed += 1
            print(f"  ! {type(exc).__name__} {sha[:12]} {exc}")
        if i % 25 == 0:
            print(f"  {i}/{len(hashes)} done, ok={ok} fail={failed}")
            with open(args.cache, "w", encoding="utf-8") as fh:
                json.dump(cache, fh, ensure_ascii=False, indent=1)
        time.sleep(args.sleep)

    with open(args.cache, "w", encoding="utf-8") as fh:
        json.dump(cache, fh, ensure_ascii=False, indent=1)
    hit = sum(1 for v in cache.values() if v)
    print(f"OK 本次成功 {ok}，失败 {failed}；缓存 {len(cache)} 条，其中命中 {hit} 条 -> {args.cache}")


if __name__ == "__main__":
    main()
