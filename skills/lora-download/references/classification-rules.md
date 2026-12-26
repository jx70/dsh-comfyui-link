# LoRA 分类判定细则

## 一、三类到底是什么

| 分类 | 判据一句话 | 典型形态 |
|---|---|---|
| 工具类 | **改「怎么画」**：调数值、修结构、提速、去限制、换背景、改机位 | 滑块、Detailer、Turbo/DMD、Hands Fix、去码、Qwen 换头换身、Camera Control |
| 画风类 | **改「画成什么样」**：整体笔触、光影、配色、渲染质感、某画师/IP 的统一观感 | 画师风格、nai5 风格、3D 渲染、胶片、写实皮肤质感 |
| 角色类 | **改「画的是谁」**：指向某个具体角色形象 | 明日方舟莫菲丝、终末地祀、鲸鱼娘、白面鸮 |

口诀：**能拧的旋钮是工具，决定长相的味道是画风，认人的脸是角色。**

## 二、底模判定优先级

1. Civitai `baseModel` 字段（最准，但 MOSS / Krea 2 / Anima 这类自训底模通常查不到）
2. 文件路径里的目录名：`loras/moss`、`loras/Krea2`、`loras/Anima`、`loras/Illustrious`、`loras/qwen`
3. 文件名关键词：`moss`、`krea2`、`anima`、`noob`、`illustrious`、`minimax`、`zimage`
4. 都判不出 → `未知`，归档进 `_未分类底模`，不要硬猜

底模文件夹映射（`classify_lora.py` 的 `BASE_FOLDERS`）：

```
MOSS Image -> moss          Krea 2      -> Krea2
Anima      -> Anima         Illustrious -> Illustrious
Qwen-Image -> qwen/Qwen-Image            Qwen 2.1 -> qwen/Qwen 2.1
MiniMax H3 -> MiniMax H3    ZImageBase  -> ZImageBase
未知        -> _未分类底模
```

## 三、最容易判错的十几种（实战修正记录）

| LoRA | 错误判法 | 正确判法 | 为什么 |
|---|---|---|---|
| `Detailer-KREA2` / `detail_slider` | 画风 | 工具 | 是细节强度滑块 |
| `lora_dmd2` / `Moss Image Turbo LoRas` | 画风 | 工具 | 少步加速，压采样步数 |
| `mss_photoQuality_-2to2` / `Photo Quality Slider` | 画风 | 工具 | 画质数值滑块 |
| `RealSkin SliderV2` | 画风 | 工具 | 皮肤质感滑块，可正负调 |
| `moss写实摄影` / `PornMaster Moss Realism Slider` | 画风 | 工具 | 写实度滑块 |
| `Aesthetic Quality Modifiers - Masterpiece` / `苔藓-杰作-苔藓-时间步` | 画风 | 工具 | 画质/审美增强器 |
| `moss_photo_background_v5` | 画风 | 工具 | 背景合成 |
| `moss_pussyV1` / `m99_labiaplasty...` | 画风 | 工具 | 解剖形态调整 |
| `anima_npu_lora_bsk_co-...`（camera control） | 画风 | 工具 | 机位/镜头控制 |
| `morpheus_arknights-step500` | 画风 | 角色 | 明日方舟莫菲丝角色 |
| `Si_community_krea2_Community` / `si_moss_uma_v1` | 画风 | 角色 | 终末地「祀」角色 |
| `hina_MOSSImageSFT_asianMix_v3` | 工具 | 画风 | 亚洲人脸风格混合，属观感 |

**共性陷阱**：文件名带 `style` 不代表画风（`realism_engine_*` 是画风，但 `*_slider` 是工具）；文件名带 `character` 基本就是角色；带 `slider / adjuster / turbo / dmd / detailer / fix` 基本就是工具。

## 四、必须人工复核的信号

规则跑完看 `review.json`，以下情况逐条确认：

- 文件名含作品名（`arknights` / `genshin` / `blue archive` / `zenless` / `honkai` …）却判成画风 → 大概率是角色
- 用途落到兜底 `画风/质感 LoRA` → 说明没命中任何关键词
- 同一模型出现多条不同分类 → 说明取词不一致

复核完把结论写进 `overrides.json`，**按文件名或哈希覆盖**，再重跑 classify：

```json
{
  "morpheus_arknights-step500.safetensors": {"cls": "角色类", "use": "角色形象 LoRA"},
  "8E9988...C010048C": {"cls": "角色类", "base": "MOSS Image"}
}
```

overrides 优先级最高，重跑不会把人工结论冲掉。

## 五、用途说明怎么写

一句话说清「它替你做了什么」，不要抄文件名：

- ✅「少步加速推理，压低采样步数」「皮肤质感滑块」「背景合成工具」「角色形象 LoRA」
- ❌「画风/质感 LoRA」这种兜底词留在没复核完的条目上，复核后应替换成具体用途
