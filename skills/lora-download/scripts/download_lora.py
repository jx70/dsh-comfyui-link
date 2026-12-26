#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""下载单个 LoRA（或任意 safetensors），内置三重查重 + SHA256 校验。

用法:
  python3 download_lora.py --url "https://civitai.com/api/download/models/123456" \
      --dest-dir "<ComfyUI>/models/loras/moss/画风" --filename sky02mossv4.safetensors \
      --sha256 27853DA4... --inventory decisions.json --proxy http://127.0.0.1:<PORT>

查重顺序:
  1. 目标路径已存在且 SHA256 一致 -> 跳过
  2. --inventory 里已有同 SHA256 的文件 -> 跳过，并在输出里给出已有路径
  3. 下载到 .part，校验哈希后再改名，失败删除临时文件
"""
import argparse
import hashlib
import json
import os
import shutil
import sys
import urllib.request

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/126.0 Safari/537.36")


def sha256_file(path, chunk=4 * 1024 * 1024):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(chunk), b""):
            h.update(block)
    return h.hexdigest().upper()


def find_by_hash(inventory, sha):
    if not (inventory and os.path.isfile(inventory)):
        return None
    with open(inventory, encoding="utf-8") as fh:
        data = json.load(fh)
    for item in data:
        if item.get("sha256", "").upper() == sha.upper():
            return item
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", required=True)
    ap.add_argument("--dest-dir", required=True)
    ap.add_argument("--filename", required=True)
    ap.add_argument("--sha256", default="", help="期望哈希，强烈建议提供")
    ap.add_argument("--inventory", default="", help="decisions.json / decisions_moved.json")
    ap.add_argument("--proxy", default="", help="如 http://127.0.0.1:<PORT>")
    ap.add_argument("--referer", default="https://civitai.com/")
    ap.add_argument("--force", action="store_true", help="忽略查重强制下载")
    args = ap.parse_args()

    dest = os.path.join(args.dest_dir, args.filename)

    if os.path.isfile(dest) and not args.force:
        if not args.sha256 or sha256_file(dest) == args.sha256:
            print(f"SKIP 目标已存在：{dest}")
            return

    hit = find_by_hash(args.inventory, args.sha256) if args.sha256 else None
    if hit and not args.force:
        print(f"SKIP 清单中已有同哈希文件：{hit['path']}")
        print("     如需另存一份，加 --force")
        return

    os.makedirs(args.dest_dir, exist_ok=True)
    tmp = dest + ".part"
    opener = urllib.request.build_opener()
    if args.proxy:
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({"http": args.proxy, "https": args.proxy}))
    req = urllib.request.Request(args.url, headers={"User-Agent": UA, "Referer": args.referer})

    print(f"开始下载 {args.url}")
    with opener.open(req, timeout=120) as resp, open(tmp, "wb") as out:
        total = int(resp.headers.get("Content-Length") or 0)
        done = 0
        while True:
            block = resp.read(1024 * 1024)
            if not block:
                break
            out.write(block)
            done += len(block)
            if total >= 5 * 1048576:
                print(f"\r  {done / 1048576:.0f}/{total / 1048576:.0f} MB", end="", file=sys.stderr)
    print("", file=sys.stderr)

    if args.sha256:
        actual = sha256_file(tmp)
        if actual != args.sha256.upper():
            os.remove(tmp)
            print(f"FAIL 哈希不匹配\n  期望 {args.sha256.upper()}\n  实际 {actual}")
            sys.exit(2)
    shutil.move(tmp, dest)
    print(f"OK {os.path.getsize(dest) / 1048576:.1f} MB -> {dest}")


if __name__ == "__main__":
    main()
