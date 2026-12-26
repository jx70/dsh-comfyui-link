# LoRA 与生图模型按「适配」硬拦，取数走缓存→头→按需反查

本机同时装着 Anima、Krea 2、MOSS Image、Qwen 2、Illustrious 等多个家族的模型，而 `comfy_run` 原先只按名字把 LoRA 塞进 `LoraLoader`，不核对它和生图模型是否配套，导致出图报错或废图。我们决定把「适配」做成三档结论（适配 / 不适配 / 无法判定），明确不适配时在提交工作流前硬拦，判不出则放行并说明；依据按 Civitai `baseModel` 原文 → 架构族兜底的顺序取，取数按缓存、safetensors 头、按需完整 SHA256 + Civitai 反查三段进行，总预算 20 秒。

## Considered Options

- **只警告不拦**：实现最轻，但已经能判定不适配时仍会浪费一次出图；被否。
- **只按 baseModel 原文严格相等**：最保守，但会把「SDXL LoRA 配 Illustrious 整合包」误判为不适配；被否。
- **只用现有文件名规则**：不读 Civitai 缓存，管不住 Anima / Krea / Qwen 这些文件名不带家族线索的模型；被否。
- **在线现算每个文件的 SHA256**：实测本机吞吐约 1384 MB/s，12 GB 文件约 9 秒 + 反查约 3 秒；而本机 20 个 LoRA 有 16 个的 safetensors 头就带训练元数据，毫秒级可读，所以只在缓存和头都拿不到时才走第三段。

## Consequences

- 明确不适配会直接改变 `comfy_run` / `comfy_review` 的行为：原先能提交的工作流现在会报错；不留跳过校验的逃生口。
- `lora:"auto"` 先按适配过滤候选，剔完不剩时照常出图并说明原因，不挂 LoRA。
- 工作流页 LoRA 下拉、执行链、`comfy_workflow_validate` 共用同一套判定，口径不再分裂。
- 误判边界：底模原文不等且至少一方归不出架构时一律判「无法判定」并放行提醒，不误杀；在线段超时或未收录也降级为「无法判定」。
- 后续收窄：补上 Qwen 2 / MOSS Image 的架构族映射后，Anima LoRA 配 Qwen 2 生图模型这类已知不同家族的组合从「无法判定」变为「不适配」并被硬拦；`Qwen`、`Other`、未收录与超时仍保持「无法判定」放行，主结论不变。
