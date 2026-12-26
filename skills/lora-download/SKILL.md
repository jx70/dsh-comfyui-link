---
name: lora-download
display_name: "LoRA下载"
description: 扫描、去重、分类、补齐与归档本机 ComfyUI 的 LoRA 模型。用于以下任务：(1) 扫描 models/loras 生成带 SHA256、触发词、底模的 LoRA 清单 Excel；(2) 按「工具类/画风类/角色类」和底模给 LoRA 分类；(3) 从 Civitai 按哈希或名字补齐缺失 LoRA，下载前查重、下载后校验 SHA256；(4) 把 LoRA 按「底模/分类」移动到子文件夹归档，重复副本隔离；(5) 排查重复下载、重复文件、模型路径失效。用户提到 LoRA 清单、LoRA 分类、LoRA 归档、LoRA 补齐、Civitai 下载、models/loras 整理时使用。
---

# LoRA下载

覆盖一条完整链路：**扫描 → 查重 → 分类 → 补齐 → 归档 → 回写清单**。每一步都有脚本，脚本干重活，你只做判断和异常处理。

## 开工前先问清四件事

1. **LoRA 根目录**在哪（ComfyUI 的 `models/loras`，Windows 常见 `<ComfyUI>\\models\\loras`）。
2. 是**只生成清单**，还是要**动文件**（分类归档会改变 ComfyUI 里的模型路径，旧工作流可能失效，动手前必须让用户确认）。
3. 有没有**已有清单**要先读。已有就增量补，不要从零重扫。
4. 网络走不走代理（Civitai 直连一般不通，见 `references/download-playbook.md`）。

## 主流程

### 第 1 步：扫描

```bash
python3 scripts/scan_lora.py --roots "<loras根目录>" --out lora_raw.jsonl
```

脚本会递归扫 `.safetensors`、剔除 VAE / 文本编码器 / 放大模型 / ControlNet 等非 LoRA、算 SHA256、读 safetensors 头部元数据。只想快速盘点加 `--skip-hash`。

### 第 2 步：反查 Civitai（可选但强烈建议）

```bash
python3 scripts/civitai_lookup.py --raw lora_raw.jsonl --cache civitai_hash.json \
  --proxy http://127.0.0.1:<PORT>
```

补齐模型标题、触发词、底模、模型 ID。结果按哈希缓存，重跑只补缺口；404 的会缓存成 `null`，不会反复重试。

### 第 3 步：分类

```bash
python3 scripts/classify_lora.py --raw lora_raw.jsonl --cache civitai_hash.json \
  --out decisions.json --review review.json
```

规则见 `references/classification-rules.md`。**跑完必须看 `review.json`**：含作品名却判成画风、以及落到兜底用途的条目，逐条人工确认。确认结论写进 `overrides.json` 再重跑，overrides 优先级最高。

判错时的口诀：**能拧的旋钮是工具，决定长相的味道是画风，认人的脸是角色。**

### 第 4 步：建清单

```bash
python3 scripts/build_inventory.py --decisions decisions.json --out LoRA清单_YYYY-MM-DD.xlsx
```

输出 `LoRA总表 / 分类总览 / 重复项 / 汇总 / 说明`，12 列固定表头：序号、模型名字、LoRA名字、哈希值(SHA256)、触发词、分类、用途说明、底模、大小(MB)、文件路径、重复、Civitai模型ID。

### 第 5 步：补齐下载

先查重再下，三层查重和失败处理见 `references/download-playbook.md`。

```bash
python3 scripts/download_lora.py --url "<downloadUrl>" \
  --dest-dir "<loras>/<底模>/<分类>" --filename "<文件名>" \
  --sha256 "<期望哈希>" --inventory decisions.json --proxy http://127.0.0.1:<PORT>
```

**发现已经开始下载就先确认再继续**，不要重复下同一文件；下完哈希不匹配就删掉重来，别将就。

### 第 6 步：归档

```bash
# 先预览，确认无误再加 --execute
python3 scripts/archive_lora.py --decisions decisions.json --root "<loras根目录>"
python3 scripts/archive_lora.py --decisions decisions.json --root "<loras根目录>" --execute
```

规则：

- 目标路径 `<loras>/<底模文件夹>/<工具类|画风类|角色类>/<原文件名>`
- 同哈希只留一份主文件（优先已在 loras 内、路径最短的），其余进 `_重复文件/<底模>/<分类>/`
- 同名冲突补 `__<哈希前8位>`，绝不覆盖
- `.metadata.json` 跟着主文件走
- 产出 `move_log.json` 和 `decisions_moved.json`

归档后用 `decisions_moved.json` 重建清单，路径列才是新的。

## 硬性约束

- **先查重再下载**：目标路径 → 清单哈希 → 全盘哈希，三层都过一遍。用户明确要求过「发现开始下载就先确认」，重复下载是本技能最需要防的错误。
- **先预览再动文件**：`archive_lora.py` 不加 `--execute` 就是 dry-run。移动会改变 ComfyUI 路径，未经用户同意不要执行。
- **不猜底模**：判不出就落 `未知` 进 `_未分类底模`，不要凭文件名臆测。
- **哈希用 SHA256 大写**：与 Civitai 返回格式一致，避免大小写导致查重失效。
- **清单是 Excel 时**：本地文件被 Canvas 打开 → 用 `lark-cli sheets --spreadsheet-token <token>` 改；未打开 → openpyxl 直接改，改前先备份。改完必须通过 `present_files` 交付。
- **删文件不可逆**：本技能只移动、只隔离，不主动删除任何模型。

## 脚本清单

| 脚本 | 作用 | 关键参数 |
|---|---|---|
| `scripts/scan_lora.py` | 扫描 + 哈希 + 元数据 | `--roots` `--out` `--skip-hash` |
| `scripts/civitai_lookup.py` | 按哈希反查 Civitai | `--raw` `--cache` `--proxy` |
| `scripts/classify_lora.py` | 底模 + 三分类 | `--raw` `--cache` `--overrides` `--review` |
| `scripts/build_inventory.py` | 生成清单 Excel | `--decisions` `--out` `--missing` |
| `scripts/download_lora.py` | 查重 + 下载 + 校验 | `--url` `--dest-dir` `--sha256` `--inventory` `--proxy` |
| `scripts/archive_lora.py` | 按底模/分类归档 | `--decisions` `--root` `--execute` `--copy` |

## 参考文档

- 分类判据、底模判定、易错清单：`references/classification-rules.md`
- Civitai 下载、代理、查重、失败处理：`references/download-playbook.md`
