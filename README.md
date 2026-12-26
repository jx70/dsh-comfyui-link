# dsh-comfyui-link

[![CI](https://github.com/jx70/dsh-comfyui-link/actions/workflows/ci.yml/badge.svg)](https://github.com/jx70/dsh-comfyui-link/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org)
[![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.0--rc.1-blueviolet.svg)](https://github.com/deepseek-ai/deepseek-harness)

让 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（下称 DSH）直接驱动你自己的 ComfyUI：写提示词、提交任务、把出图取回来给模型看；还能审图把关、放大、分析工作流、长期学习复用工作流知识。

> English: [README.en.md](./README.en.md)

## 特性

- **22 个工具**（含内嵌 lora-download skill 的 6 个 LoRA 工具）覆盖探活 → 能力发现 → 工作流推荐/校验/修复 → 出图 → 取图 → 审图 → 放大 → 工作流分析 → 提示词编译 → 工作流知识学习，模型不用懂 ComfyUI 的 HTTP API。
- **能力发现**：`comfy_capabilities` 按任务用途反查本机真实模型与节点，避免 agent 凭世界知识滑向 Python/rembg 硬做。
- **智能工作流引擎**：`comfy_workflow_recommend` 推荐 → `comfy_workflow_validate` 依赖预检 → `comfy_workflow_repair` 保守修复（补输出节点/补默认/移除断链，绝不改节点类型与连线语义）。
- **Prompt Compiler**：`comfy_prompt` 把自然语言编译成结构化需求 + 正负提示词 + 冲突检测 + 版本，保留引号标出的原意；`comfy_run` 默认不自动编译。
- **审图闭环**：`comfy_review` 8 维评分判定，不满意自动重画；给参考图还能比对角色还原度（评分仅供参考）。
- **绘图模式** + **LoRA 提示词文档** + **会话视图「ComfyUI」页**（节点图可视化、图上改参重提交、反查工作流）。
- **模型页**（会话视图「ComfyUI」页的第 4 个子页签）：左侧固定 14 类（带数量）、中间卡片网格、右侧详情抽屉；本机模型按完整 SHA256 到 Civitai by-hash 反查封面 / 底模 / 触发词 / 示例图（NSFW 原图直接显示）。扩散模型按架构规则自动配 VAE / 文本编码器（整合包显示「自带」；Anima、Krea 2 等没有规则的留空，由用户从本机文件里选），点「应用这套搭配」写进 `draw.vae` / `draw.clip` / `draw.clipType`。
- **LoRA 与生图模型适配校验**：出图前按 Civitai 底模 → 架构族核对 LoRA 与生图模型，明确不适配直接拦下；判不出时放行并说明。工作流页 LoRA 下拉只列适配项，`lora:"auto"` 先过滤不适配候选，`comfy_workflow_validate` 同一套口径。
- **统一任务管理**：Job Manager 统一登记/状态/并发上限/失败重试，终态不可再迁移。
- **零宿主内部依赖**：`lib/*.mjs` 只用 Node 自带 `fetch`/`node:crypto`/`node:test`，可脱离 DSH 单独跑。

## 工具

| 工具 | 干什么 |
| --- | --- |
| `comfy_status` | 服务活着没、显存、队列、最近任务 |
| `comfy_models` | 模型文件清单；开头报当前绘图配置，loras 附角色别名 |
| `comfy_capabilities` | 按任务用途反查本机能力与节点 |
| `comfy_node` | 查节点类输入/默认值/范围，也可传关键词列候选 |
| `comfy_run` | 提交：`template` 文生图 / `img2img` 图生图 / `graph` 自带工作流 |
| `comfy_result` | 等任务取回图给模型看，报路径，可 `save_to` |
| `comfy_control` | 取消 / 打断 / 清空队列 / 释放显存 |
| `comfy_review` | 审图重生成，可 `reference_prompt_id` 比对角色还原 |
| `comfy_upscale` | 算法放大（默认 lanczos） |
| `comfy_lora_doc` | 查提示词文档：打分表、挑中的 tag 与负面段 |
| `comfy_inspect` | 工作流分析：节点/连线/可改参数/诊断 |
| `comfy_learn` | 工作流知识库：`learn`/`recall`/`list`/`get`/`feedback` |
| `comfy_workflow_recommend` | 按需求推荐工作流（任务类型 + 知识库召回 + 历史表现） |
| `comfy_workflow_validate` | 工作流兼容性预检（结构 + 模型/LoRA/VAE 依赖） |
| `comfy_workflow_repair` | 保守修复（补输出节点/补默认/移除断链） |
| `comfy_prompt` | 自然语言 → 结构化需求 + 正负提示词 + 冲突检测 + 版本 |
| `comfy_lora_scan` | 扫描 LoRA 目录 → 带 SHA256 与 safetensors 元数据的清单 JSONL（内嵌 lora-download） |
| `comfy_lora_lookup` | 按哈希到 Civitai 反查，补齐模型名 / 触发词 / 底模 / 模型 ID |
| `comfy_lora_classify` | 判「底模 + 工具类 / 画风类 / 角色类」，产出 decisions.json 与 review.json |
| `comfy_lora_inventory` | decisions.json → LoRA 清单 Excel（需要 openpyxl） |
| `comfy_lora_download` | 查重 + 下载 + SHA256 校验（校验失败删半成品） |
| `comfy_lora_archive` | 按「底模 / 分类」归档，重复副本隔离（默认 dry-run） |

## 前置条件

- 跑得起来的 ComfyUI（默认 `http://127.0.0.1:8188`）
- DSH `>= 0.2.0-rc.1`，Node `>= 22`
- 内置模板两种加载方式：`diffusion_models` 走三件套（`UNETLoader + CLIPLoader + VAELoader`，需 `text_encoders` / `vae` 各一个）；`checkpoints` 整合包走 `CheckpointLoaderSimple`，一个文件就够
- 内嵌的 6 个 `comfy_lora_*` 工具需要本机 Python（`python` / `py` / `python3`），`comfy_lora_inventory` 另需 `openpyxl`；模型页本身不需要 Python

## 安装

```bash
dsh plugin --profile web add dsh-comfyui-link          # npm（推荐）
dsh plugin --profile web add github:jx70/dsh-comfyui-link   # 跟最新代码
dsh plugin --profile web add link:/path/to/dsh-comfyui-link             # 本地开发
```

装完重启 DSH：新会话模式菜单能看见「绘图模式」，设置 → ComfyUI 桥里审图模型下拉能列出模型就通了。卸载用 `remove`。

## 快速上手

在**绘图模式**的会话里说这些最省事（生图模型与 LoRA 开关就在输入框左侧）；别的模式也能用，只是要显式传 `unet`、LoRA 用不了。

生图模型与 LoRA 开关都**按会话独立**（k129 / k142）：输入框左侧那两个控件的值只属于当前会话，换会话不继承、没有全局默认值、也没有「设为全局」入口。两者都存在 `<DSH_HOME>/comfyui-link/draw-scope.json`：生图模型新会话默认「自动（默认模型）」，LoRA 新会话默认**开**。优先级：本会话选的模型 > `comfy_run` 传的 `unet` > `diffusion_models` 里第一个。

| 想要 | 说什么 | 走哪条 |
| --- | --- | --- |
| 出图 | 「画一张雨夜窗边的小机器人，暖色台灯，832×832，24 步」 | `comfy_run` → `comfy_result` |
| 审图 | 「画蝴蝶忍，画完让审图模型检查角色还原度，不满意就重画」 | `comfy_review`（先在设置页开审图） |
| 图生图 | 「用刚才那张重绘，背景换海边，denoise 0.5」 | `comfy_run` `mode="img2img"`（先开开关） |
| 挂 LoRA | 「用 my_style 画一张人像，强度 0.8」 | `comfy_run` + `lora`（先开 LoRA） |
| 放大 | 「把那张放大到 2048×2048」 | `comfy_upscale`（先开开关） |
| 跑自己的工作流 | 导出 API 格式 JSON 贴给模型 | `comfy_run` `mode="graph"`，不受开关限制 |

## 设置页

DSH 设置 → ComfyUI 桥。改动先攒成草稿，点**保存**才写进 profile，不用重启即生效。

| 分组 | 字段 | 默认 | 说明 |
| --- | --- | --- | --- |
| 审图 | `enabled` | 关 | 审图重生成总开关 |
| | `provider` / `model` | 空 | 审图模型（下拉只列能收图的）；留空跟随当前会话模型 |
| | `maxAttempts` | 1 | 最多重画几次（1–5） |
| 功能开关 | `img2img.enabled` | 关 | 关掉时 `mode="img2img"` 被拦 |
| | `upscale.enabled` | 关 | 关掉时 `comfy_upscale` 被拦 |
| 输出 | `dir` | 空 | 图片另存目录，留空只留 ComfyUI 自己的 output；只能点「选择」，没有输入框 |
| LoRA 提示词 | `dir` | 空 | 提示词文档目录，留空一个文件都不读 |
| | `maxChars` | 10000 | 一篇文档最多并入多少字（提示词字数不要超过 1 万） |
| Civitai | `proxy` | 空 | 模型页反查 Civitai 时用的 HTTP 代理（如 `http://127.0.0.1:<PORT>`），留空直连 |

生图模型不在设置页里：每个会话在输入框左侧自己选，存 `<DSH_HOME>/comfyui-link/draw-scope.json`，留空＝自动（`diffusion_models` 第一个）。

开关默认全关是故意的：装上就能出一张图，其余按需开。`save_to` 逐次覆盖，同名文件自动加 `-1` / `-2` 后缀。

## LoRA 提示词文档

把角色说明写成一堆 `.md` / `.txt` 放进一个目录，在设置页选中。挂 LoRA 出图时按内容给每篇打分、挑最像的一篇，**只把 tag 段并进 `prompt`、「负面：」那段并进 `negative`**，说明文字不进提示词。多套服装按「套」挑、`lora:"auto"` 按角色名唯一命中才挂、没传 `lora` 不读文档。想看认到什么用 `comfy_lora_doc`。

## 工作流知识库（comfy_learn）

分析过的工作流长期积累，下次按需求检索、复用，并按真实运行结果不断完善。落在 `<ComfyUI output>/_dsh_meta/workflow-knowledge/`，重启后仍在。五种 `action`：`learn`（学习）/ `recall`（检索）/ `list` / `get`（含 `include_graph`）/ `feedback`（追加不覆盖）。`store_graph` 默认 false，执行状态与质量评价分开记；检索命中后仍需重新检查本机依赖再执行。

## 配置

静态值由插件自带的 `cordis.patch.yml` 提供。改地址就在 profile 的 `cordis.patch.yml` 里覆盖同一段：

```yaml
- id: comfyui
  config:
    baseUrl: 'http://192.168.1.9:8188'
```

其它可选：`timeoutMs`（20000）、`pollMs`（2500）、`maxWaitSeconds`（900）、`outputRoot`（留空自动识别）、`maxConcurrent`（默认 2）、`maxRetries`（默认 0，重试需授权）。这 6 个键不在 schema 里、设置页看不到，只走 `{...DEFAULTS, ...config}` 合并。

## template 模式模型兼容要求

`comfy_run mode="template"`（内置文生图模板）用「三件套」加载 `diffusion_models` 里的模型（需 `text_encoders` 与 `vae` 各至少一个文件）；`checkpoints` 里的整合包走 `CheckpointLoaderSimple`，一个文件自带 MODEL/CLIP/VAE。

**关键限制：当你显式指定了生图模型（绘图控件选中、或 `comfy_run` 传了 `unet`），插件进入严格模式 —— 从文件名认不出模型系列（`flux`/`sd3`/`sdxl`/`sd15`/`hunyuan`/`cascade` 关键词之一），又没显式指定 `clipType`，就会直接报错拒绝出图，绝不退回文件夹第一个、绝不猜类型。** 这是有意为之（避免「认不出还硬配错编码器」）。

三种解决方式（任选其一）：

1. **改选可识别模型或「自动」**：在绘图控件把生图模型改成文件名带系列关键词的（如 `fake-illustrious-sdxl.safetensors`），或选「自动」用本机 `diffusion_models` 第一个（自动选择不触发严格闸门，会退回第一个并给 warning）。
2. **显式指定 clipType / clip / vae**：`comfy_run` 传 `clipType`（如 `sdxl`）、`clip`、`vae`；或在 profile 的 `cordis.patch.yml` 的 `draw` 段写死这三个值。
3. **改用 graph 模式**：`comfy_run mode="graph"` 传一份自带 `CheckpointLoaderSimple`（整合包）的 API 工作流，完全不经过系列推断。

`template` 与 `graph` 的区别：`template` 帮你生成内置文生图/图生图工作流，受开关（img2img/LoRA）与严格模式约束；`graph` 直接提交你给的 API 格式 JSON，不受这些约束，也不自动补模型/提示词文档，一切以你给的图为准。

**架构识别 ≠ 配套依赖规则**：`comfy_models` 现在会用统一的架构检测器标注模型架构（`flux` / `sd3` / `sdxl` / `sd15` / `hunyuan` / `cascade` / `anima` / `krea`，认不出显示 `unknown`）。但「认得出架构」不代表「知道该配哪个文本编码器 / VAE」——`anima` / `krea` 属于「认得出模型、没有已知配套规则」，插件不会因此自动绑定 `qwen_image` 之类的编码器或 VAE，仍需你显式指定 `clipType` / `clip` / `vae` 或改用整合包 / `graph` 模式。能力标签（`文生图` 等，只说用途）与架构判断是两套东西，不互相推导。此只读标注可用 `DSH_COMFYUI_MODEL_ENGINE=off` 关闭。

## 已知限制

- 验证过的 ComfyUI 版本 0.30.2；更老版本上 `comfy_control` 的 `cancel` 可能 404，`interrupt` 仍可用。
- 放大是算法放大（`ImageScale`），不加载 ESRGAN 之类的放大模型；要 AI 放大就走 graph 模式。
- 出图同步等待，`comfy_result` 在 `maxWaitSeconds` 内轮询；超时不会丢任务，再调一次即可。
- 设置页与输入框左侧控件是 Web UI，纯 CLI 下工具可用但改不了开关（配置写 `cordis.patch.yml`）。
- **Job Manager 并发上限未默认启用**：`maxConcurrent`（默认 2）只在显式传 `enforceLimit` 时生效，主流程提交未默认拦截排队任务，最终以 ComfyUI 自身队列为准。
- **Job Manager 跨会话恢复未接入**：任务状态在进程内登记/同步，DSH 重启后不自动从持久化索引恢复（`restore()` 已实现但未接启动流程）。
- 模型架构识别基于文件名 + 本机 object_info 能力，`confidence` 低时会在结果里明说「未经本机验证」，不冒充确定事实。
- **生成证据只在真实结果确认后创建**：`comfy_result` 取图时会校验 ComfyUI History 执行状态、输出图路径/格式/指纹，通过后才创建 generation 证据；未能恢复真实模型/参数上下文时会明确写「生成证据：未创建」，不改变图片本身。证据带适用范围（尺寸/加载路径/批次），条件变化后自动失效，历史记录保留。静态验证（`comfy_workflow_validate`）与提交成功（`comfy_run`）都不等于生成成功。

## 开发

```bash
npm test              # 纯单测，不需要 ComfyUI
npm run smoke         # 假 ctx 冒烟
npm run e2e           # 端到端：提交 → 取图 → 校验图片块
npm run probe:features # 真出图：template / img2img / LoRA / upscale
```

设计取舍见 [docs/DESIGN.md](./docs/DESIGN.md)，改代码的坑见 [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md)。

## 许可

[MIT](./LICENSE) · 变更见 [CHANGELOG.md](./CHANGELOG.md)
