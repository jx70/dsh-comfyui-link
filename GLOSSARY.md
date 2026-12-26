# dsh-comfyui-link

DSH 的 ComfyUI 桥：把本机 ComfyUI 的模型、工作流与产出图接进 DSH。

## 模型页

**模型页（Model page）**:
DSH 里查看本机 ComfyUI 模型的页面，按 **模型目录** 列出模型，并用 **Civitai 反查** 补齐展示信息。
_Avoid_: 模型库, 模型管理

**Civitai 反查（Civitai lookup）**:
用本地模型文件的哈希到 Civitai 按哈希查询，换回该文件对应的模型版本记录（底模、触发词、封面等）。
_Avoid_: 在线获取, 查模型

**底模（base model）**:
模型记录里标注的训练基础模型（如 Illustrious、Anima、Krea 2）；**模型页** 对各类模型都展示它，LoRA 用它表达**适配**范围。
_Avoid_: 基础模型, 母模型

**适配（fit）**:
一个 LoRA 与一个生图模型能否搭配的关系，由两者的**底模**与**架构**判定；判不出时如实说明无法判定，不把猜测当成结论。
_Avoid_: 兼容, 通用

**架构（architecture）**:
模型所属的网络家族（如 sdxl、sd15、flux、sd3、anima、krea、qwen_image、moss_image），由 **底模**、文件名或模型文件头判定；与能否推断 VAE / 文本编码器搭配是两件事。

**无法判定（unknown）**:
两者的 **底模** 不同、且至少一方归不出 **架构**，或取数失败 / 超时时的 **适配** 结论；不拦不猜，只如实提示。

**默认 LoRA（default LoRA）**:
用户为某个 **底模** 勾选的 LoRA；用该 **底模** 的生图模型生图时自动挂载，按勾选时间串联，强度取提示词文档里的推荐值，读不到时退回统一默认值。显式指定 LoRA 时让位，且仍受会话 LoRA 开关与 **适配** 校验约束。

**搭配规则（deployment profile）**:
每个 **架构** 对应的一组文本编码器 / VAE 候选关键词与 CLIPLoader.type；只是「建议怎么配」，不代表已验证兼容。
_Avoid_: 兼容性表

**触发词（trigger words）**:
让 LoRA 生效的提示词；优先取 **Civitai 反查** 的 trainedWords，没有时回退到文件头元数据。
_Avoid_: tag, 关键词

**搭配（pairing）**:
一个生图模型与 VAE / 文本编码器的组合。**搭配规则** 能给出答案时模型页直接自动配上，给不出时留空由用户选择。
_Avoid_: 依赖, 配套

**整合包（checkpoint）**:
自带 MODEL / CLIP / VAE 的单文件生图模型，**搭配** 对它不适用（无需另配 VAE 与文本编码器）。
_Avoid_: 大模型, 主模型

**模型目录（model folder）**:
ComfyUI 认识的模型存放目录，**模型页** 按它分组计数并列出文件。
