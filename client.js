/**
 * client.js —— ComfyUI 桥（浏览器半端）：设置页 + 输入框左侧的绘图控件
 * ============================================================================
 * ⭐ 关键：DSH 设置页的左侧导航条目**不会自动出现**，必须由客户端半端
 *    往 `settings.section` 槽位注册一个条目（这正是 dsh-bili-scroll 能出现在
 *    设置里、而纯 host 插件不出现的原因）。
 *
 * 两处 UI：
 *   1) settings.section  —— 审图 / 图生图 / 放大。**草稿 + 「保存」**：
 *      改动先落在本地草稿里，点保存才一次性写回（settings.mutate 就是落盘，
 *      没有单独的 flush API，所以「保存」= 攒够一批再提交）。
 *   2) conversation.input.left —— 「绘图」控件：生图模型下拉 + LoRA 开关。
 *      **只在「绘图模式」（preset id = draw）的会话里渲染**：别的模式没有生图
 *      这件事，挂着两个用不上的控件只会脏了输入框。判断依据是会话的
 *      agentPreset 投影（state.byId[sessionId].projectionValues.agentPreset），
 *      跟出厂 AgentPresetLabel 读的是同一份数据。
 *      这两个是即时生效的（改一下立刻写），因为它们要跟着手边的对话走。
 *      k129 / k142：两者都按会话独立，各存一份在 draw-scope 路由后面
 *      （不再是 configForms 里的全局 `draw` 段）。
 *
 * 这里不依赖 @deepseek-ai/dsh-client-ui-primitives（那套是官方壳内部件），
 * 而是直接绑定宿主侧已经生成好的 `configForms` 命名空间，用 React 手写。
 * ============================================================================
 */
window.__ModuleLoader__.load({
  id: 'dsh-comfyui-link',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const NS = 'comfyui.settings'

    const LOCALES = {
      zh: {
        nav: 'ComfyUI 桥',
        pageHint: '改完点「保存」才生效。',
        features: '功能开关',
        featuresNote: '关掉后对应工具会被拒绝',
        review: '审图',
        reviewNote: '生图后自动把关，不满意就重画',
        reviewEnabled: '开启审图',
        provider: '审图模型 provider',
        providerHint: '留空 = 跟随当前会话',
        model: '审图模型 id',
        modelHint: '留空 = 跟随当前会话',
        maxAttempts: '最多重生成几次',
        img2img: '图生图（img2img）',
        img2imgHint: '基于已有图重绘',
        upscale: '算法放大（upscale）',
        upscaleHint: '放大一张已生成的图',
        advanced: '高级',
        comfyRoot: 'ComfyUI 输出根',
        comfyRootHint: '留空 = 从启动参数或内部路径自动推导；认不出时点「选择」',
        comfyRootEmpty: '自动推导（认不出时点「选择」）',
        output: '图片输出',
        outputNote: '出图后额外复制一份到此处',
        outputDir: '输出目录',
        outputDirHint: '留空 = 图只留在 ComfyUI 的 output',
        outputEmpty: '没选（图留在 ComfyUI 的 output）',
        outputClear: '清除',
        outputUnsupported: '此平台无文件夹选择框；请改 cordis.patch.yml 的 output.dir',
        loraDocs: 'LoRA 提示词',
        loraDocsNote: '挂 LoRA 时按内容挑一篇并进 prompt',
        loraDocsDir: '提示词目录',
        loraDocsHint: '可混放角色/画风/tag 文档，文件名不必对齐；留空不读',
        loraDocsEmpty: '没选（不读提示词文档）',
        loraDocsBudgetHint: '提示词字数不要超过1万',
        loraDocsFound: '已识别 {n} 篇候选（{m} 篇像提示词）',
        loraDocsReadFailed: '读不了这个目录',
        pick: '选择',
        pickHint: '打开系统文件夹选择框',
        picking: '等待选择…',
        pickFailed: '打开选择框失败',
        choose: '选择审图模型',
        chooseHint: '挑一个能看图的模型（留空 = 跟随当前会话）',
        loading: '正在读取模型列表…',
        emptyModels: '没找到能看图的模型',
        loadFailed: '读取模型列表失败',
        save: '保存',
        saving: '保存中…',
        saved: '已保存',
        saveFailed: '保存失败',
        dirty: '有未保存的改动',
        auto: '跟随当前会话模型',
        unavailable: '该插件当前未加载，暂时无法配置。',
        readOnly: '本部署的设置为只读。',
        drawBar: '绘图',
        drawModel: '生图模型',
        drawAuto: '自动（默认模型）',
        drawHint: '出图用的模型（整合包/三件套均可）',
        drawGroupUnet: '扩散模型（三件套）',
        drawGroupCheckpoint: '整合包（checkpoints，一个文件带 MODEL/CLIP/VAE）',
        allowLora: '允许挂 LoRA（本会话开着，点一下关掉）',
        loraBlocked: 'LoRA 已关：本会话不允许挂角色 LoRA（点一下打开）',
        drawLoadFailed: '读不到 ComfyUI 模型清单',
        drawWriteFailed: '写入失败，已回滚',
        drawWriteRejected: '没保存成功（后端拒绝或网络异常）',
        drawWriteOffline: '连不上后端',
        drawWriting: '正在写入…',
        // ── k129：生图模型按会话独立 ──
        drawScopeLoading: '正在读取本会话的模型…',
        drawScopeFailed: '读不到本会话的模型设置',
        // ── 会话视图「ComfyUI」页 ──
        viewTab: 'ComfyUI',
        wsWorkflow: '工作流',
        wsImages: '产出图片',
        wsQueue: '队列',
        wsRefresh: '刷新',
        wsRefreshing: '刷新中…',
        wsEmpty: '还没有生成记录。用对话里的绘图工具出一张图，或点「刷新」。',
        wsOffline: 'ComfyUI 没在跑（{url}）。先把本机 ComfyUI 启动起来再刷新。',
        wsRunning: '正在跑',
        wsPending: '排队中',
        wsRecent: '最近完成',
        wsNoQueue: '队列是空的',
        wsParams: '可改参数',
        wsPrompt: '正面提示词',
        wsNegative: '负面提示词',
        wsWidth: '宽',
        wsHeight: '高',
        wsSteps: '步数',
        wsCfg: 'CFG',
        wsSeed: '种子',
        wsDenoise: '去噪强度',
        wsSampler: '采样器',
        wsScheduler: '调度器',
        wsLora: 'LoRA',
        wsResubmit: '改参重提交',
        wsSubmitting: '提交中…',
        wsSubmitted: '已提交 · prompt_id {id}',
        wsGraph: '节点图',
        wsNodeCount: '{n} 个节点 · {m} 条连线',
        wsEnlarge: '放大',
        wsClose: '关闭',
        wsFindWorkflow: '反查工作流',
        wsDeleteImage: '删除图片',
        wsDeleteConfirm: '确定删除这张图片吗？此操作不可撤销。',
        wsDeleting: '删除中…',
        wsDeleteFailed: '删除失败：{reason}',
        wsDeleted: '已删除 {name}',
        wsNoWorkflow: '这张图查不到工作流：{reason}',
        wsSourceIndex: '来自出图索引',
        wsSourceHistory: '来自 ComfyUI 历史',
        wsClickImage: '点一张图，看它当时用的完整工作流，并改参重生成。',
        wsSelectWorkflow: '从下面选一次生成记录，查看/编辑它当时的工作流。',
        wsPickEmpty: '还没有生成记录。用对话里的 comfy_run 出一张图，这里就会出现它。',
        wsNoGraph: '这条记录没有可用的工作流节点图。',
        wsLoadFailed: '读不到工作区数据：{reason}',
        wsLegend: '图例',
        wsKindLoader: '模型加载',
        wsKindClip: '文本编码',
        wsKindLatent: '潜变量',
        wsKindSampler: '采样器',
        wsKindLora: 'LoRA',
        wsKindVae: 'VAE',
        wsKindOutput: '输出',
        wsKindOther: '其他',
        wsLegendHint: '点击高亮该类节点，再点一次取消',
        // ── k124：节点图里选中采样器改参重提交 ──
        wsNoSamplers: '这张工作流没有可编辑的采样器节点（KSampler / KSamplerAdvanced）。',
        wsPickSampler: '请在左侧节点图里点选一个采样器节点，查看并修改它的采样参数。',
        wsSelectedSampler: '已选中采样器节点 #{id}（{type}）',
        wsSamplerParams: '采样器参数',
        wsSelectNodeHint: '点选采样器节点可查看并改参；再点一次取消选中。',
        // ── k124 扩展：任意可改参节点选中编辑 ──
        wsNodeParams: '节点参数',
        wsNoEditableNodes: '这张工作流没有可编辑的参数节点。',
        wsPickEditNode: '请在左侧节点图里点选一个可编辑节点（加载器 / 文本 / 潜变量 / 采样器 / LoRA / 输出）。',
        wsSelectedNode: '已选中节点 #{id}（{type}）',
        wsSelectEditNodeHint: '点选可编辑节点可查看并改参；再点一次取消选中。',
        wsStageEdit: '保存此节点修改',
        wsSubmitAll: '一并提交（{n} 项）',
        wsClearStaged: '清空暂存',
        wsStagedHint: '已暂存 {n} 项修改（节点参数 / LoRA），全部调完后点「一并提交」。',
        wsStagedHintPick: '已暂存修改；可继续点选其他节点调整，或点「一并提交」',
        wsModel: '模型',
        wsNodeType: '类型',
        wsFilenamePrefix: '文件名前缀',
        wsBatch: '批量',
        wsStartStep: '起始步',
        wsEndStep: '结束步',
        wsControlAfterGenerate: '生成后种子',
        wsVae: 'VAE',
        wsAddNoise: '加噪声',
        wsReturnLeftover: '返回剩余噪声',
        // 节点用途说明（具体节点优先，按类别兜底）
        wsHelpCheckpoint: '加载生图模型（MODEL / CLIP / VAE）',
        wsHelpUnet: '加载扩散模型（三件套的 MODEL）',
        wsHelpLora: '加载 LoRA 微调并控制强度',
        wsHelpClip: '把文字编码成提示词条件',
        wsHelpLatent: '建空白 latent，决定尺寸与批量',
        wsHelpSampler: '采样去噪，生图的核心步骤',
        wsHelpVaeDecode: '把 latent 解码成可见图片',
        wsHelpVaeEncode: '把图片编码成 latent',
        wsHelpControlnet: 'ControlNet 姿态 / 边缘控制',
        wsHelpUpscale: '放大 / 缩放图片',
        wsHelpSave: '保存图片到 output 目录',
        wsHelpPreview: '预览生成的图片',
        wsHelpLoadImage: '加载已有的图片',
        wsHelpKindLoader: '加载模型或资源',
        wsHelpKindClip: '文本编码 / 处理',
        wsHelpKindLatent: '潜变量操作',
        wsHelpKindSampler: '采样 / 去噪',
        wsHelpKindLora: 'LoRA 微调',
        wsHelpKindVae: 'VAE 编解码',
        wsHelpKindOutput: '输出 / 保存',
        wsHelpKindOther: '其他处理节点',
        // 队列条目
        wsQNodes: '{n} 个节点',
        wsQDuration: '耗时',
        wsQElapsed: '已用时',
        wsQPrompt: '提示词',
        wsQNoPrompt: '（无提示词信息）',
        wsQOpen: '查看它的工作流',
        wsQProgress: '进度',
        wsQQueued: '第 {n} 位',
        wsQUnknown: '未知任务',
        wsQModel: '模型',
        wsLoraAdd: '+ 添加 LoRA',
        wsLoraDel: '删除',
        wsLoraNone: '还没有新增 LoRA（已有的不在这里显示）。点上面按钮添加。',
        wsLoraModelStrength: '模型强度',
        wsLoraClipStrength: '文本强度',
        wsLoraPick: '选择 LoRA 文件',
        wsLoraFitNone: '没有适配当前生图模型的 LoRA',
        wsLoraFitLoading: '正在核对 LoRA 与本生图模型的适配…',
        // ── 模型页（会话视图「ComfyUI」页的第 4 个子页签）──
        wsModels: '模型',
        mcCatCheckpoints: 'Checkpoints',
        mcCatLoras: 'LoRA',
        mcCatVae: 'VAE',
        mcCatEmbeddings: 'Embeddings',
        mcCatControlnet: 'ControlNet',
        mcCatTextEncoders: '文本编码器',
        mcCatClipVision: 'CLIP Vision',
        mcCatUpscaleModels: 'Upscale Models',
        mcCatDiffusionModels: '扩散模型',
        mcCatIpadapter: 'IP-Adapter',
        mcCatStyleModels: '风格模型',
        mcCatLatentUpscaleModels: '潜空间放大模型',
        mcCatAudioEncoders: '音频编码器',
        mcCatDiffusers: 'Diffusers',
        mcSearchPlaceholder: '搜索模型…',
        mcSortName: '名称',
        mcSortSize: '大小',
        mcSortBase: '底模',
        mcFilterAllBase: '全部底模',
        mcFilterUnknownBase: '未知底模',
        mcNoSelection: '点一张卡片看详情',
        mcLoading: '正在读取模型清单…',
        mcLoadFailed: '读不到模型清单：{reason}',
        mcOffline: 'ComfyUI 没在跑，下面是上次缓存的模型清单。',
        mcProgress: '已算哈希 {hashed}/{total} · 已反查 {fetched}/{total}',
        mcEmptyCategory: '这个分类里还没有模型文件',
        mcStatusPending: '待补齐',
        mcStatusMissing: 'Civitai 未收录',
        mcStatusError: '反查失败，可点刷新重试',
        mcStatusReady: '已补齐',
        mcStatusLabel: '状态',
        mcMetaType: '类型',
        mcMetaBase: '底模',
        mcMetaVersion: '版本',
        mcMetaSize: '大小',
        mcMetaFormat: '格式',
        mcMetaFile: '文件',
        mcMetaHash: 'SHA256',
        mcTriggers: '触发词',
        mcTriggersEmpty: 'Civitai 没有给触发词',
        mcCopy: '复制',
        mcCopyTriggers: '复制触发词',
        mcCopyLora: '复制 LoRA 名称',
        mcCopied: '已复制',
        mcCopyFailed: '复制失败',
        mcOpenCivitai: '打开 Civitai 页面',
        mcSamples: '示例图',
        mcPairing: '搭配',
        mcPairVae: '搭配 VAE',
        mcPairClip: '搭配文本编码器',
        mcPairClipType: 'CLIPLoader.type',
        mcPairPick: '未选择（从本机文件里选）',
        mcPairAutoNote: '按 {arch} 架构规则自动匹配（建议，未验证）',
        mcPairTokens: '规则关键词：VAE {vae} · 文本编码器 {clip}',
        mcPairUnprofiled: '架构 {arch} 没有已知的搭配规则，留空由你从本机文件里选。',
        mcPairUnknownArch: '认不出架构，留空由你从本机文件里选。',
        mcPairCheckpoint: '整合包自带 CLIP / VAE，无需另配。',
        mcPairApply: '应用这套搭配',
        mcApplying: '应用中…',
        mcPairApplied: '已写入 draw.vae / draw.clip / draw.clipType',
        mcPairApplyFailed: '应用失败：{reason}',
        mcPairSaved: '已记住这个模型的搭配',
        mcPairSaveFailed: '搭配没保存成功：{reason}',
        mcDefaultLora: '默认挂载',
        mcDefaultLoraHint: '勾上后，用底模 {base} 的生图模型生图时自动挂上（按勾选顺序串联，强度从提示词文档读）',
        mcDefaultLoraNoBase: '还没有 Civitai 底模信息，暂时不能设为默认',
        mcDefaultBadge: '默认 {order}',
        mcDefaultSaveFailed: '默认 LoRA 没保存成功：{reason}',
        civitai: 'Civitai',
        civitaiNote: '模型页到 Civitai 反查时用',
        civitaiProxy: '代理（可选）',
        civitaiProxyHint: '如 http://127.0.0.1:<PORT>；留空＝直连',
      },
      en: {
        nav: 'ComfyUI Bridge',
        pageHint: 'Nothing is saved until you press Save.',
        features: 'Feature switches',
        featuresNote: 'Off = matching tool call refuses',
        review: 'Review',
        reviewNote: 'Auto-check after generation and regenerate on dissatisfaction',
        reviewEnabled: 'Enable review',
        provider: 'Review model provider',
        providerHint: 'Empty = follow current session',
        model: 'Review model id',
        modelHint: 'Empty = follow current session',
        maxAttempts: 'Max regenerate attempts',
        img2img: 'Image-to-image (img2img)',
        img2imgHint: 'Redraw from an existing image',
        upscale: 'Algorithmic upscale',
        upscaleHint: 'Enlarge an already-generated image',
        advanced: 'Advanced',
        comfyRoot: 'ComfyUI output root',
        comfyRootHint: 'Empty = derive from startup arguments or internal paths; use "Pick" if it cannot be detected',
        comfyRootEmpty: 'Auto-detect (use "Pick" if not found)',
        output: 'Image output',
        outputNote: 'Copy an extra image here after generating',
        outputDir: 'Output directory',
        outputDirHint: 'Empty = images stay in ComfyUI output',
        outputEmpty: 'Not chosen (images stay in ComfyUI own output)',
        outputClear: 'Clear',
        outputUnsupported: 'No folder picker here; edit output.dir in cordis.patch.yml',
        loraDocs: 'LoRA prompts',
        loraDocsNote: 'On LoRA use, pick one doc by content and merge in',
        loraDocsDir: 'Prompt directory',
        loraDocsHint: 'Mix character/style/tag docs; names need not match; empty = none',
        loraDocsEmpty: 'Not chosen (no prompt documents are read)',
        loraDocsBudgetHint: 'Prompt must not exceed 10,000 characters',
        loraDocsFound: '{n} candidate(s) found ({m} look like prompts)',
        loraDocsReadFailed: 'Cannot read this directory',
        pick: 'Pick',
        pickHint: 'Open folder picker',
        picking: 'Waiting…',
        pickFailed: 'Could not open the folder picker',
        choose: 'Pick the review model',
        chooseHint: 'Pick an image-capable model (empty = current session)',
        loading: 'Loading models…',
        emptyModels: 'No image-capable models found',
        loadFailed: 'Failed to load models',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved',
        saveFailed: 'Save failed',
        dirty: 'Unsaved changes',
        auto: 'Follow the current session model',
        unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
        readOnly: 'This deployment stores settings read-only.',
        drawBar: 'Draw',
        drawModel: 'Diffusion model',
        drawAuto: 'Auto (default model)',
        drawHint: 'Generation model (checkpoint or diffusion model)',
        drawGroupUnet: 'Diffusion models',
        drawGroupCheckpoint: 'Checkpoints (single-file MODEL/CLIP/VAE)',
        allowLora: 'LoRA allowed for this session (click to turn off)',
        loraBlocked: 'LoRA off for this session: character LoRAs are blocked (click to allow)',
        drawLoadFailed: 'Cannot read the ComfyUI model list',
        drawWriteFailed: 'Save failed, reverted',
        drawWriteRejected: 'Not saved (backend rejected it or the request failed)',
        drawWriteOffline: 'Cannot reach the backend',
        drawWriting: 'Saving…',
        // ── k129: the generation model is per session ──
        drawScopeLoading: 'Reading this session’s model…',
        drawScopeFailed: 'Cannot read this session’s model setting',
        // ── Conversation view "ComfyUI" page ──
        viewTab: 'ComfyUI',
        wsWorkflow: 'Workflow',
        wsImages: 'Outputs',
        wsQueue: 'Queue',
        wsRefresh: 'Refresh',
        wsRefreshing: 'Refreshing…',
        wsEmpty: 'No generations yet. Generate one with the drawing tools, or press Refresh.',
        wsOffline: 'ComfyUI is not running ({url}). Start the local ComfyUI, then refresh.',
        wsRunning: 'Running',
        wsPending: 'Pending',
        wsRecent: 'Recently finished',
        wsNoQueue: 'The queue is empty',
        wsParams: 'Editable parameters',
        wsPrompt: 'Positive prompt',
        wsNegative: 'Negative prompt',
        wsWidth: 'Width',
        wsHeight: 'Height',
        wsSteps: 'Steps',
        wsCfg: 'CFG',
        wsSeed: 'Seed',
        wsDenoise: 'Denoise',
        wsSampler: 'Sampler',
        wsScheduler: 'Scheduler',
        wsLora: 'LoRA',
        wsResubmit: 'Resubmit with edits',
        wsSubmitting: 'Submitting…',
        wsSubmitted: 'Submitted · prompt_id {id}',
        wsGraph: 'Node graph',
        wsNodeCount: '{n} nodes · {m} links',
        wsEnlarge: 'Enlarge',
        wsClose: 'Close',
        wsFindWorkflow: 'Find workflow',
        wsDeleteImage: 'Delete image',
        wsDeleteConfirm: 'Delete this image? This cannot be undone.',
        wsDeleting: 'Deleting…',
        wsDeleteFailed: 'Delete failed: {reason}',
        wsDeleted: 'Deleted {name}',
        wsNoWorkflow: 'No workflow found for this image: {reason}',
        wsSourceIndex: 'From generation index',
        wsSourceHistory: 'From ComfyUI history',
        wsClickImage: 'Click an image to see the exact workflow that made it, then regenerate with edits.',
        wsSelectWorkflow: 'Pick a generation below to view/edit its workflow.',
        wsPickEmpty: 'No generations yet. Run comfy_run in the chat and it shows up here.',
        wsNoGraph: 'This record has no usable workflow graph.',
        wsLoadFailed: 'Cannot load workspace data: {reason}',
        wsLegend: 'Legend',
        wsKindLoader: 'Model loader',
        wsKindClip: 'Text encode',
        wsKindLatent: 'Latent',
        wsKindSampler: 'Sampler',
        wsKindLora: 'LoRA',
        wsKindVae: 'VAE',
        wsKindOutput: 'Output',
        wsKindOther: 'Other',
        wsLegendHint: 'Click to highlight nodes of this kind, click again to clear',
        // k124: pick a sampler node in the graph and resubmit with edited params
        wsNoSamplers: 'This workflow has no editable sampler node (KSampler / KSamplerAdvanced).',
        wsPickSampler: 'Click a sampler node in the graph to view and edit its sampling parameters.',
        wsSelectedSampler: 'Selected sampler node #{id} ({type})',
        wsSamplerParams: 'Sampler parameters',
        wsSelectNodeHint: 'Click a sampler node to view/edit its parameters; click again to deselect.',
        // k124 extension: pick any editable node in the graph
        wsNodeParams: 'Node parameters',
        wsNoEditableNodes: 'This workflow has no editable parameter nodes.',
        wsPickEditNode: 'Click an editable node in the graph (loader / text / latent / sampler / LoRA / output).',
        wsSelectedNode: 'Selected node #{id} ({type})',
        wsSelectEditNodeHint: 'Click an editable node to view/edit its parameters; click again to deselect.',
        wsStageEdit: 'Save node edit',
        wsSubmitAll: 'Submit all ({n})',
        wsClearStaged: 'Clear staged',
        wsStagedHint: '{n} change(s) staged (node params / LoRA). Adjust all you need, then click "Submit all".',
        wsStagedHintPick: 'Edits staged; keep picking other nodes to adjust, or click "Submit all"',
        wsModel: 'Model',
        wsNodeType: 'Type',
        wsFilenamePrefix: 'Filename prefix',
        wsBatch: 'Batch',
        wsStartStep: 'Start step',
        wsEndStep: 'End step',
        wsControlAfterGenerate: 'Control after generate',
        wsVae: 'VAE',
        wsAddNoise: 'Add noise',
        wsReturnLeftover: 'Return leftover noise',
        // What each node does (specific node first, category fallback)
        wsHelpCheckpoint: 'Loads the model (MODEL / CLIP / VAE)',
        wsHelpUnet: 'Loads the diffusion model (MODEL in a triad)',
        wsHelpLora: 'Applies a LoRA fine-tune with strength control',
        wsHelpClip: 'Encodes text into a conditioning prompt',
        wsHelpLatent: 'Creates an empty latent: size and batch',
        wsHelpSampler: 'Denoising sampler — the core generation step',
        wsHelpVaeDecode: 'Decodes the latent into a visible image',
        wsHelpVaeEncode: 'Encodes an image into a latent',
        wsHelpControlnet: 'ControlNet pose / edge guidance',
        wsHelpUpscale: 'Upscales / resizes an image',
        wsHelpSave: 'Saves the image to the output folder',
        wsHelpPreview: 'Previews a generated image',
        wsHelpLoadImage: 'Loads an existing image',
        wsHelpKindLoader: 'Loads a model or resource',
        wsHelpKindClip: 'Text encoding / processing',
        wsHelpKindLatent: 'Latent operations',
        wsHelpKindSampler: 'Sampling / denoising',
        wsHelpKindLora: 'LoRA fine-tune',
        wsHelpKindVae: 'VAE encode / decode',
        wsHelpKindOutput: 'Output / saving',
        wsHelpKindOther: 'Other processing node',
        // Queue entries
        wsQNodes: '{n} nodes',
        wsQDuration: 'Duration',
        wsQElapsed: 'Elapsed',
        wsQPrompt: 'Prompt',
        wsQNoPrompt: '(no prompt info)',
        wsQOpen: 'View its workflow',
        wsQProgress: 'Progress',
        wsQQueued: '#{n} in line',
        wsQUnknown: 'Unknown task',
        wsQModel: 'Model',
        wsLoraAdd: '+ Add LoRA',
        wsLoraDel: 'Remove',
        wsLoraNone: 'No new LoRA (existing ones are hidden). Click Add above.',
        wsLoraModelStrength: 'Model strength',
        wsLoraClipStrength: 'CLIP strength',
        wsLoraPick: 'Pick a LoRA file',
        wsLoraFitNone: 'No LoRA fits the current generation model',
        wsLoraFitLoading: 'Checking which LoRAs fit this generation model…',
        // ── Model page (4th sub-tab of the conversation "ComfyUI" view) ──
        wsModels: 'Models',
        mcCatCheckpoints: 'Checkpoints',
        mcCatLoras: 'LoRA',
        mcCatVae: 'VAE',
        mcCatEmbeddings: 'Embeddings',
        mcCatControlnet: 'ControlNet',
        mcCatTextEncoders: 'Text encoders',
        mcCatClipVision: 'CLIP Vision',
        mcCatUpscaleModels: 'Upscale models',
        mcCatDiffusionModels: 'Diffusion models',
        mcCatIpadapter: 'IP-Adapter',
        mcCatStyleModels: 'Style models',
        mcCatLatentUpscaleModels: 'Latent upscale models',
        mcCatAudioEncoders: 'Audio encoders',
        mcCatDiffusers: 'Diffusers',
        mcSearchPlaceholder: 'Search models…',
        mcSortName: 'Name',
        mcSortSize: 'Size',
        mcSortBase: 'Base model',
        mcFilterAllBase: 'All base models',
        mcFilterUnknownBase: 'Unknown base',
        mcNoSelection: 'Click a card to see details',
        mcLoading: 'Loading the model catalog…',
        mcLoadFailed: 'Cannot load the model catalog: {reason}',
        mcOffline: 'ComfyUI is not running; showing the last cached catalog.',
        mcProgress: 'Hashed {hashed}/{total} · Looked up {fetched}/{total}',
        mcEmptyCategory: 'No model files in this category',
        mcStatusPending: 'Pending',
        mcStatusMissing: 'Not on Civitai',
        mcStatusError: 'Civitai lookup failed — refresh to retry',
        mcStatusReady: 'Ready',
        mcStatusLabel: 'Status',
        mcMetaType: 'Type',
        mcMetaBase: 'Base model',
        mcMetaVersion: 'Version',
        mcMetaSize: 'Size',
        mcMetaFormat: 'Format',
        mcMetaFile: 'File',
        mcMetaHash: 'SHA256',
        mcTriggers: 'Trigger words',
        mcTriggersEmpty: 'Civitai has no trigger words for it',
        mcCopy: 'Copy',
        mcCopyTriggers: 'Copy trigger words',
        mcCopyLora: 'Copy LoRA name',
        mcCopied: 'Copied',
        mcCopyFailed: 'Copy failed',
        mcOpenCivitai: 'Open Civitai page',
        mcSamples: 'Examples',
        mcPairing: 'Pairing',
        mcPairVae: 'VAE',
        mcPairClip: 'Text encoder',
        mcPairClipType: 'CLIPLoader.type',
        mcPairPick: 'Not selected (pick a local file)',
        mcPairAutoNote: 'Auto-matched from the {arch} profile (suggestion, not verified)',
        mcPairTokens: 'Rule tokens: VAE {vae} · text encoder {clip}',
        mcPairUnprofiled: 'No known pairing profile for {arch}; left empty for you to pick local files.',
        mcPairUnknownArch: 'Unknown architecture; left empty for you to pick local files.',
        mcPairCheckpoint: 'Checkpoints bundle CLIP / VAE; nothing else to pair.',
        mcPairApply: 'Apply this pairing',
        mcApplying: 'Applying…',
        mcPairApplied: 'Wrote draw.vae / draw.clip / draw.clipType',
        mcPairApplyFailed: 'Apply failed: {reason}',
        mcPairSaved: 'Pairing remembered for this model',
        mcPairSaveFailed: 'Could not save the pairing: {reason}',
        mcDefaultLora: 'Attach by default',
        mcDefaultLoraHint: 'When checked, auto-attach when generating with a {base} base model (in check order; strength from the prompt doc)',
        mcDefaultLoraNoBase: 'Civitai base model not available yet; cannot set as default',
        mcDefaultBadge: 'Default {order}',
        mcDefaultSaveFailed: 'Could not save the default LoRA: {reason}',
        civitai: 'Civitai',
        civitaiNote: 'Used when the model page looks models up on Civitai',
        civitaiProxy: 'Proxy (optional)',
        civitaiProxyHint: 'e.g. http://127.0.0.1:<PORT>; leave empty to connect directly',
      },
    }

    const CSS = `
[data-comfy-settings]{--comfy-accent:#3b82f6;--comfy-accent-hover:#3b82f6;display:flex;flex-direction:column;gap:12px;padding:2px 2px 8px;max-width:720px;}
[data-comfy-page-title]{display:flex;flex-direction:column;gap:2px;padding:0 2px 4px;}
[data-comfy-title]{font-size:16px;font-weight:500;line-height:24px;color:var(--dsw-alias-label-primary,inherit);}
[data-comfy-sec]{display:flex;flex-direction:column;gap:12px;padding:12px 14px;
  background:var(--dsw-alias-settings-card-fill,transparent);border-radius:var(--dsw-radius-xl,16px);}
[data-comfy-fields]{display:flex;flex-direction:column;gap:12px;}
[data-comfy-switches]{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px;}
[data-comfy-switches] [data-comfy-row]{padding:10px 12px;align-items:center;
  border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-1,transparent);}
[data-comfy-switches] [data-comfy-label]{font-weight:400;}
[data-comfy-sec-head]{display:flex;flex-direction:column;gap:2px;}
/* 高级栏：默认折叠，点标题展开；出错时标题箭头变红，收起状态也能看见 */
[data-comfy-advanced] > summary[data-comfy-sec-head]{list-style:none;cursor:pointer;position:relative;padding-left:16px;}
[data-comfy-advanced] > summary[data-comfy-sec-head]::-webkit-details-marker{display:none;}
[data-comfy-advanced] > summary[data-comfy-sec-head]::before{content:'▸';position:absolute;left:0;top:2px;
  font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#9aa0a6);transition:transform .15s;}
[data-comfy-advanced][open] > summary[data-comfy-sec-head]::before{transform:rotate(90deg);}
[data-comfy-advanced][data-alert] > summary[data-comfy-sec-head]::before{color:var(--dsw-alias-state-error-primary);}
[data-comfy-advanced] > summary[data-comfy-sec-head]:focus-visible{outline:none;
  box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--comfy-accent));}
[data-comfy-h]{font-size:14px;font-weight:500;line-height:22px;color:var(--dsw-alias-label-primary,inherit);}
[data-comfy-sub]{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-comfy-row]{display:flex;align-items:flex-start;gap:10px;}
[data-comfy-grow]{flex:1;min-width:0;}
[data-comfy-label]{font-size:12px;font-weight:500;line-height:18px;color:var(--dsw-alias-label-secondary,#81858c);}
[data-comfy-note]{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#9aa0a6);margin-top:2px;}
[data-comfy-sw]{flex:none;width:38px;height:22px;border-radius:11px;border:0;cursor:pointer;position:relative;
  background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.35));transition:background .15s;padding:0;margin-top:2px;}
[data-comfy-sw][data-on]{background:var(--comfy-accent,var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary)));}
[data-comfy-sw] i{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;
  background:var(--dsw-alias-switch-thumb);transition:left .15s;display:block;}
[data-comfy-sw][data-on] i{left:19px;}
[data-comfy-sw][disabled]{opacity:.4;cursor:default;}
[data-comfy-input]{width:100%;box-sizing:border-box;padding:0 10px;height:32px;border-radius:var(--dsw-radius-md,12px);
  font-size:13px;
  border:.5px solid var(--dsw-alias-border-l4,var(--dsw-alias-border-l3,rgba(128,128,128,.28)));
  background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);font-family:inherit;}
[data-comfy-input]:focus{outline:none;border-color:var(--comfy-accent);}
[data-comfy-input][disabled]{opacity:.6;cursor:default;}
[data-ws-select]{cursor:pointer;padding-right:6px;}
[data-ws-select] option{background:var(--dsw-alias-bg-layer-0,#1a1a1e);color:var(--dsw-alias-label-primary,inherit);}
[data-ws-lora-editor]{margin-top:12px;padding:10px;border:1px solid var(--dsw-alias-border,rgba(128,128,128,.18));
  border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.05));}
[data-ws-lora-list]{display:flex;flex-direction:column;gap:10px;margin:8px 0;}
/* 面板只有 ~360px 宽：选择框独占一行，两个强度并排，删除键跨两行靠右 */
[data-ws-lora-row]{display:grid;grid-template-columns:1fr 1fr auto;gap:8px;align-items:end;
  padding:8px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.08));}
[data-ws-lora-row]>[data-ws-lora-pick]{grid-column:1/3;grid-row:1;}
[data-ws-lora-row]>[data-ws-lora-sm]{grid-column:1;grid-row:2;}
[data-ws-lora-row]>[data-ws-lora-sc]{grid-column:2;grid-row:2;}
[data-ws-lora-row]>[data-ws-lora-del]{grid-column:3;grid-row:1/3;align-self:center;}
[data-ws-lora-del]{height:32px;min-width:32px;padding:0 8px;font-size:16px;line-height:1;}
[data-ws-lora-add]{margin-top:2px;}
[data-comfy-num]{width:88px;}
[data-comfy-path]{box-sizing:border-box;padding:7px 10px;border-radius:var(--dsw-radius-md,12px);font-size:13px;line-height:18px;
  min-height:32px;word-break:break-all;
  border:.5px solid var(--dsw-alias-border-l4,var(--dsw-alias-border-l3,rgba(128,128,128,.28)));
  background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);font-family:inherit;}
[data-comfy-path][data-empty]{color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-comfy-actions]{display:flex;flex:none;align-items:center;gap:6px;}
[data-comfy-clear],[data-comfy-root-clear]{flex:none;height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);cursor:pointer;
  font-family:inherit;font-size:12px;line-height:18px;border:0;
  background:transparent;color:var(--dsw-alias-label-tertiary,#9aa0a6);transition:background .15s,color .15s;}
@media (hover:hover){[data-comfy-clear]:hover:not([disabled]),[data-comfy-root-clear]:hover:not([disabled]){background:var(--dsw-alias-interactive-bg-hover-danger,rgba(239,68,68,.12));
  color:var(--dsw-alias-state-error-primary);}}
[data-comfy-clear]:focus-visible,[data-comfy-root-clear]:focus-visible{outline:none;
  box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--comfy-accent));}
[data-comfy-clear][disabled],[data-comfy-root-clear][disabled]{opacity:.4;cursor:default;}
[data-comfy-pick],[data-comfy-root-pick]{flex:none;height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);cursor:pointer;
  font-family:inherit;font-size:12px;line-height:18px;
  border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.28));
  background:0 0;color:var(--dsw-alias-label-primary,inherit);transition:background .15s;}
@media (hover:hover){[data-comfy-pick]:hover:not([disabled]),[data-comfy-root-pick]:hover:not([disabled]){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));}}
[data-comfy-pick]:focus-visible,[data-comfy-root-pick]:focus-visible{outline:none;
  box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--comfy-accent));}
[data-comfy-pick][disabled],[data-comfy-root-pick][disabled]{opacity:.4;cursor:default;}
[data-comfy-select]{width:100%;box-sizing:border-box;padding:0 32px 0 10px;height:32px;
  border-radius:var(--dsw-radius-md,12px);font-size:13px;cursor:pointer;appearance:none;
  border:.5px solid var(--dsw-alias-border-l4,var(--dsw-alias-border-l3,rgba(128,128,128,.28)));
  background-color:var(--dsw-alias-bg-layer-1,transparent);
  background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12' fill='none'%3E%3Cpath d='M3 4.5L6 7.5L9 4.5' stroke='%2381858C' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
  background-position:right 12px center;background-repeat:no-repeat;background-size:12px 12px;
  color:var(--dsw-alias-label-primary,inherit);font-family:inherit;}
[data-comfy-select]:focus{outline:none;border-color:var(--comfy-accent);}
[data-comfy-select][disabled]{opacity:.6;cursor:default;}
[data-comfy-msg]{font-size:12px;line-height:18px;padding:10px 12px;border-radius:var(--dsw-radius-lg,16px);
  background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.14));color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-comfy-msg][data-bad]{color:var(--dsw-alias-state-error-primary);
  background:var(--dsw-alias-interactive-bg-hover-danger,rgba(239,68,68,.12));}
[data-comfy-note][data-bad]{color:var(--dsw-alias-state-error-primary);}
[data-comfy-status]{flex:1;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-comfy-status][data-bad]{color:var(--dsw-alias-state-error-primary);}
[data-comfy-status][data-ok]{color:var(--dsw-alias-state-success-primary);}
[data-comfy-btn]{flex:none;height:36px;padding:0 14px;border-radius:var(--dsw-radius-md,12px);border:0;cursor:pointer;
  font-family:inherit;font-size:14px;line-height:22px;
  background:var(--comfy-accent,var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary)));
  color:var(--dsw-alias-label-primary-foreground);transition:background .15s,opacity .15s;}
@media (hover:hover){[data-comfy-btn]:hover:not([disabled]){background:var(--comfy-accent-hover,var(--dsw-alias-button-primary-hover,var(--dsw-alias-brand-primary)));}}
[data-comfy-btn][disabled]{cursor:default;}
[data-comfy-btn]:focus-visible{outline:none;
  box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--comfy-accent));}
[data-comfy-savebar]{display:flex;align-items:center;gap:10px;padding:0 2px 8px;
  border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16));}
[data-comfy-drawbar]{display:flex;align-items:center;gap:6px;min-width:0;}
/* 写入进行中只挂 aria-busy，不调透明度 —— 乐观态已经是目标值，闪一下反而像卡顿 */
[data-comfy-drawerr]{flex:none;width:16px;height:16px;line-height:16px;text-align:center;border-radius:50%;
  font-size:11px;font-weight:600;cursor:pointer;
  color:var(--dsw-alias-state-error-primary);border:.5px solid var(--dsw-alias-state-error-primary);}
[data-comfy-mini]{max-width:190px;box-sizing:border-box;height:26px;padding:0 24px 0 8px;border-radius:var(--dsw-radius-sm,8px);
  font-size:12px;cursor:pointer;appearance:none;
  border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.28));
  background-color:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.14));
  background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12' fill='none'%3E%3Cpath d='M3 4.5L6 7.5L9 4.5' stroke='%2381858C' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
  background-position:right 8px center;background-repeat:no-repeat;background-size:12px 12px;
  color:var(--dsw-alias-label-primary,inherit);font-family:inherit;}
[data-comfy-mini]:focus{outline:none;border-color:var(--comfy-accent);}
[data-comfy-mini][disabled]{opacity:.6;cursor:default;}
/* 展开的选项列表由浏览器自己画表面色，必须显式给底色与字色 —— 靠继承会在暗色下糊成白字白底 */
[data-comfy-mini] option,
[data-comfy-select] option{background:var(--dsw-alias-bg-layer-1,#353638);
  color:var(--dsw-alias-label-primary,#f9fafb);}
[data-comfy-chip]{flex:none;height:26px;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);cursor:pointer;font-family:inherit;
  font-size:12px;line-height:24px;border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.35));
  background:0 0;color:var(--dsw-alias-label-secondary,#9aa0a6);transition:background .15s,color .15s;}
[data-comfy-chip][data-on]{background:var(--comfy-accent,var(--dsw-alias-brand-primary));
  border-color:var(--comfy-accent,var(--dsw-alias-brand-primary));color:var(--dsw-alias-label-primary-foreground);}
[data-comfy-chip]:focus-visible{outline:none;
  box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--comfy-accent));}
[data-comfy-chip][disabled]{opacity:.4;cursor:default;}
[data-comfy-chip][data-danger]{color:var(--dsw-alias-state-error-primary,inherit);border-color:rgba(239,68,68,.4);}
[data-comfy-chip][data-danger]:hover{background:rgba(239,68,68,.14);color:var(--dsw-alias-state-error-primary,inherit);}
/* ── k91 会话视图「ComfyUI」页 ── */
[data-comfy-workspace]{--ws-accent:var(--comfy-accent,#3b82f6);display:flex;flex-direction:column;gap:12px;
  height:100%;min-height:320px;box-sizing:border-box;padding:12px 14px 20px;overflow:auto;}
[data-ws-toolbar]{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
[data-ws-tabs]{display:flex;gap:6px;flex:1;min-width:0;}
[data-ws-body]{display:flex;flex-direction:column;gap:12px;flex:1;min-height:0;}
[data-ws-h]{font-size:14px;font-weight:500;line-height:22px;color:var(--dsw-alias-label-primary,inherit);}
[data-ws-note]{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-ws-muted]{font-size:12px;color:var(--dsw-alias-label-tertiary,#9aa0a6);padding:6px 0;}
[data-ws-workflow]{display:flex;gap:16px;flex-wrap:wrap;align-items:flex-start;}
[data-ws-left]{display:flex;flex-direction:column;gap:12px;flex:1 1 420px;min-width:0;}
[data-ws-graph-wrap],[data-ws-params]{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:var(--dsw-radius-xl,16px);
  background:var(--dsw-alias-settings-card-fill,transparent);min-width:280px;}
[data-ws-graph-wrap]{flex:none;min-width:0;}
[data-ws-params]{flex:0 1 360px;}
[data-ws-graph-scroll]{overflow:auto;max-width:100%;max-height:480px;border-radius:var(--dsw-radius-md,12px);
  background-color:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.08));
  background-image:radial-gradient(rgba(128,128,128,.28) .8px,transparent .8px);background-size:18px 18px;}
[data-ws-graph]{position:relative;--ws-node-w:184px;}
[data-ws-edges]{position:absolute;inset:0;pointer-events:none;overflow:visible;}
[data-ws-edges path]{transition:stroke-opacity .15s;}
[data-ws-edges circle]{pointer-events:none;}
[data-ws-node]{position:absolute;box-sizing:border-box;border-radius:var(--dsw-radius-md,10px);
  border:1px solid var(--ws-node-color,rgba(128,128,128,.5));
  background-color:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.16));
  box-shadow:0 2px 8px rgba(0,0,0,.18);overflow:hidden;}
[data-ws-node-head]{display:flex;align-items:center;gap:6px;font-size:11px;font-weight:600;line-height:18px;
  padding:4px 8px;color:var(--dsw-alias-label-primary,inherit);
  background-color:var(--ws-node-color,rgba(128,128,128,.5));}
[data-ws-node-head] [data-ws-node-dot]{width:7px;height:7px;border-radius:50%;background:rgba(255,255,255,.92);flex:none;}
[data-ws-node-head] [data-ws-node-id]{opacity:.75;font-weight:400;font-size:10px;}
[data-ws-node-body]{padding:5px 8px;font-size:10px;line-height:15px;color:var(--dsw-alias-label-secondary,#9aa0a6);word-break:break-all;}
[data-ws-node-help]{font-size:10px;line-height:14px;color:var(--ws-node-color,var(--dsw-alias-label-secondary));
  font-weight:500;padding-bottom:3px;margin-bottom:3px;border-bottom:1px solid rgba(128,128,128,.16);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
[data-ws-node-body] [data-ws-kv]{display:flex;gap:4px;white-space:nowrap;overflow:hidden;}
[data-ws-node-body] [data-ws-k]{color:var(--dsw-alias-label-tertiary,#9aa0a6);flex:none;}
[data-ws-node-body] [data-ws-v]{color:var(--dsw-alias-label-primary,inherit);overflow:hidden;text-overflow:ellipsis;}
[data-ws-port]{position:absolute;width:9px;height:9px;border-radius:50%;
  border:2px solid var(--dsw-alias-bg-layer-2,rgba(128,128,128,.4));
  background:var(--ws-node-color,rgba(128,128,128,.5));top:50%;transform:translateY(-50%);}
[data-ws-port][data-ws-in]{left:-5px;}
[data-ws-port][data-ws-out]{right:-5px;}
[data-ws-legend]{display:flex;gap:6px;flex-wrap:wrap;font-size:10px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-ws-legend-item]{display:inline-flex;align-items:center;gap:4px;cursor:pointer;
  padding:3px 7px;border:1px solid transparent;border-radius:var(--dsw-radius-sm,8px);
  background:transparent;color:inherit;font:inherit;transition:opacity .15s,border-color .15s,background .15s;}
[data-ws-legend-item]:hover{background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.08));}
[data-ws-legend-item][data-ws-hl]{border-color:var(--dsw-alias-accent,currentColor);
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.1));color:var(--dsw-alias-label-primary,inherit);}
[data-ws-legend-item][data-ws-dim]{opacity:.4;}
[data-ws-legend i]{width:8px;height:8px;border-radius:50%;display:inline-block;}
[data-ws-node]{transition:opacity .15s,box-shadow .15s;}
[data-ws-node][data-ws-hl]{box-shadow:0 0 0 2px var(--ws-node-color),0 0 16px 2px var(--ws-node-color);z-index:3;}
[data-ws-node][data-ws-dim]{opacity:.22;filter:grayscale(.6);}
[data-ws-node][data-ws-selectable]{cursor:pointer;}
[data-ws-node][data-ws-selectable]:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--comfy-accent));}
[data-ws-node][data-ws-selected]{box-shadow:0 0 0 2px var(--dsw-alias-accent,var(--comfy-accent,#3b82f6)),0 0 18px 3px var(--ws-node-color);z-index:4;border-color:var(--dsw-alias-accent,var(--comfy-accent,#3b82f6));}
[data-ws-edges] path{transition:stroke-opacity .15s,stroke-width .15s;}
[data-ws-grid]{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;}
[data-ws-field]{display:flex;flex-direction:column;gap:3px;min-width:0;}
[data-ws-field][data-ws-wide]{grid-column:1/-1;}
[data-ws-label]{font-size:11px;font-weight:500;color:var(--dsw-alias-label-secondary,#9aa0a6);}
[data-ws-textarea]{height:auto;min-height:56px;padding:6px 10px;resize:vertical;font-family:inherit;}
[data-ws-actions]{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:2px;}
[data-comfy-btn][data-primary]{background:var(--comfy-accent,var(--dsw-alias-brand-primary,var(--dsw-alias-accent)));}
[data-comfy-btn][data-clear]{background:transparent;border:1px solid var(--dsw-alias-border,rgba(128,128,128,.18));}
[data-ws-staged-note]{font-size:11px;line-height:16px;color:var(--dsw-alias-accent,var(--comfy-accent,#3b82f6));}
[data-ws-staged-list]{display:flex;gap:4px;flex-wrap:wrap;}
[data-ws-staged-chip]{font-family:var(--dsw-font-mono,monospace);font-size:11px;padding:1px 7px;border-radius:999px;
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.1));border:1px solid var(--dsw-alias-accent,var(--comfy-accent,#3b82f6));}
[data-ws-picker]{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border-radius:var(--dsw-radius-xl,16px);
  background:var(--dsw-alias-settings-card-fill,transparent);flex:none;}
[data-ws-pick-list]{display:flex;flex-direction:column;gap:4px;overflow-y:auto;max-height:150px;}
[data-ws-pick-row]{display:flex;gap:10px;align-items:center;text-align:left;cursor:pointer;
  padding:6px 8px;border:1px solid transparent;border-radius:var(--dsw-radius-sm,8px);
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.05));color:inherit;font:inherit;
  transition:background .12s,border-color .12s;}
[data-ws-pick-row]:hover{background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.1));}
[data-ws-pick-row][data-on]{border-color:var(--dsw-alias-accent,currentColor);
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.14));}
[data-ws-pick-thumb]{width:36px;height:36px;flex:none;object-fit:cover;border-radius:var(--dsw-radius-sm,6px);
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.12));display:flex;align-items:center;
  justify-content:center;font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-ws-pick-main]{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1;}
[data-ws-pick-title]{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;}
[data-ws-pick-id]{font-family:var(--dsw-font-mono,monospace);font-size:11px;
  color:var(--dsw-alias-label-secondary,inherit);}
[data-ws-pick-prompt]{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a6);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
[data-ws-gallery]{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:12px;}
[data-ws-thumb]{display:flex;flex-direction:column;gap:4px;border-radius:var(--dsw-radius-md,12px);overflow:hidden;
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.1));}
[data-ws-img]{width:100%;height:140px;object-fit:cover;cursor:zoom-in;display:block;background:rgba(128,128,128,.1);}
[data-ws-thumb-bar]{display:flex;align-items:center;gap:6px;padding:4px 6px;}
[data-ws-thumb-name]{flex:1;min-width:0;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-ws-queue]{display:flex;flex-direction:column;gap:14px;}
[data-ws-queue-sec]{display:flex;flex-direction:column;gap:6px;}
[data-ws-queue-list]{display:flex;flex-direction:column;gap:4px;}
[data-ws-queue-item]{display:flex;align-items:center;gap:10px;font-size:12px;line-height:18px;padding:6px 8px;
  border-radius:var(--dsw-radius-sm,8px);
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.08));
  color:var(--dsw-alias-label-secondary,#9aa0a6);}
[data-ws-queue-thumb]{width:40px;height:40px;flex:none;object-fit:cover;border-radius:var(--dsw-radius-sm,6px);
  cursor:zoom-in;background:rgba(128,128,128,.14);}
[data-ws-queue-noimg]{width:40px;height:40px;flex:none;display:flex;align-items:center;justify-content:center;
  border-radius:var(--dsw-radius-sm,6px);background:rgba(128,128,128,.12);
  color:var(--dsw-alias-label-tertiary,#9aa0a6);font-size:14px;}
[data-ws-queue-main]{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}
[data-ws-queue-title]{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}
[data-ws-queue-id]{font-family:ui-monospace,monospace;color:var(--dsw-alias-label-primary,inherit);}
[data-ws-queue-num]{font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-ws-queue-tag]{font-size:10px;padding:1px 6px;border-radius:999px;
  background:rgba(128,128,128,.16);color:var(--dsw-alias-label-secondary,#9aa0a6);}
[data-ws-queue-prompt]{font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary,#9aa0a6);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
[data-ws-queue-acts]{flex:none;display:flex;gap:6px;}
[data-ws-lightbox]{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;
  background:rgba(0,0,0,.72);padding:24px;}
[data-ws-lightbox-inner]{display:flex;flex-direction:column;align-items:center;gap:12px;max-width:100%;max-height:100%;overflow:auto;}
[data-ws-lightbox-inner img]{display:block;flex:0 0 auto;width:auto;height:auto;max-width:100%;max-height:calc(100vh - 120px);object-fit:contain;border-radius:var(--dsw-radius-md,12px);}
[data-ws-lightbox-bar]{display:flex;align-items:center;gap:8px;color:rgb(249,250,251);font-size:12px;}
[data-ws-lightbox-bar span]{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
/* ── 模型页：左分类 + 中卡片网格 + 右详情抽屉 ── */
[data-mc-toolbar]{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
[data-mc-search]{flex:1 1 220px;max-width:340px;}
[data-mc-toolbar] [data-comfy-select]{flex:none;width:auto;min-width:120px;}
[data-mc-body]{display:grid;grid-template-columns:188px minmax(0,1fr) 372px;gap:14px;align-items:start;min-height:0;flex:1;}
[data-mc-cats]{display:flex;flex-direction:column;gap:2px;padding:8px 6px;border-radius:var(--dsw-radius-xl,16px);
  background:var(--dsw-alias-settings-card-fill,transparent);}
[data-mc-cat]{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;cursor:pointer;
  padding:7px 10px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;text-align:left;
  font:inherit;font-size:13px;line-height:18px;color:var(--dsw-alias-label-secondary,#9aa0a6);}
[data-mc-cat]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));}
[data-mc-cat][data-on]{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.18));color:var(--dsw-alias-label-primary,inherit);font-weight:500;}
[data-mc-cat]:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--comfy-accent));}
[data-mc-count]{font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-mc-main]{min-width:0;}
[data-mc-grid]{display:grid;grid-template-columns:repeat(auto-fill,minmax(168px,1fr));gap:12px;}
[data-mc-card]{display:flex;flex-direction:column;padding:0;overflow:hidden;cursor:pointer;text-align:left;
  border:1px solid transparent;border-radius:var(--dsw-radius-md,12px);
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.08));color:inherit;font:inherit;
  transition:background .12s,border-color .12s;}
[data-mc-card]:hover{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.14));}
[data-mc-card][data-on]{border-color:var(--comfy-accent,var(--dsw-alias-accent,currentColor));}
[data-mc-card]:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--comfy-accent));}
[data-mc-cover]{position:relative;width:100%;aspect-ratio:3/4;overflow:hidden;background:rgba(128,128,128,.14);}
[data-mc-cover-img]{width:100%;height:100%;object-fit:cover;display:block;}
[data-mc-cover-ph]{width:100%;height:100%;display:flex;align-items:center;justify-content:center;
  font-size:20px;font-weight:600;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-mc-badge]{position:absolute;left:6px;top:6px;max-width:calc(100% - 12px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  font-size:10px;line-height:16px;padding:1px 6px;border-radius:999px;color:var(--dsw-alias-label-primary-foreground);background:rgba(0,0,0,.62);}
[data-mc-default-badge]{position:absolute;right:6px;top:6px;font-size:10px;line-height:16px;padding:1px 6px;border-radius:999px;
  color:var(--dsw-alias-label-primary-foreground);background:var(--comfy-accent);}
[data-mc-default-row]{display:flex;align-items:flex-start;gap:8px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#9aa0a6);cursor:pointer;}
[data-mc-default-check]{margin:2px 0 0;flex:none;accent-color:var(--comfy-accent);}
[data-mc-card-body]{display:flex;flex-direction:column;gap:2px;padding:7px 9px 8px;min-width:0;}
[data-mc-name]{font-size:12px;font-weight:500;line-height:17px;color:var(--dsw-alias-label-primary,inherit);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
[data-mc-meta]{display:flex;gap:8px;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-mc-detail]{display:flex;flex-direction:column;gap:10px;padding:12px 12px 14px;border-radius:var(--dsw-radius-xl,16px);
  background:var(--dsw-alias-settings-card-fill,transparent);min-width:0;max-height:calc(100vh - 220px);overflow:auto;box-sizing:border-box;}
[data-mc-detail-head]{display:flex;flex-direction:column;gap:4px;}
[data-mc-detail-title]{font-size:14px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-primary,inherit);word-break:break-all;}
[data-mc-detail-acts]{display:flex;flex-wrap:wrap;gap:6px;align-items:center;}
[data-mc-detail-acts] a[data-comfy-chip]{text-decoration:none;display:inline-flex;align-items:center;}
[data-mc-sec]{display:flex;flex-direction:column;gap:6px;}
[data-mc-sec-title]{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,#9aa0a6);}
[data-mc-kvs]{display:flex;flex-direction:column;gap:3px;}
[data-mc-kv]{display:flex;gap:8px;font-size:12px;line-height:17px;}
[data-mc-k]{flex:none;width:64px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-mc-v]{flex:1;min-width:0;word-break:break-all;color:var(--dsw-alias-label-primary,inherit);}
[data-mc-trigger]{display:flex;align-items:flex-start;gap:6px;font-size:11px;line-height:16px;
  padding:5px 7px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.08));}
[data-mc-trigger-text]{flex:1;min-width:0;word-break:break-word;}
[data-mc-field]{display:flex;flex-direction:column;gap:3px;}
[data-mc-field-label]{font-size:11px;color:var(--dsw-alias-label-secondary,#9aa0a6);}
[data-mc-samples]{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;}
[data-mc-sample]{display:block;aspect-ratio:1;overflow:hidden;border-radius:var(--dsw-radius-sm,8px);background:rgba(128,128,128,.14);}
[data-mc-sample] img{width:100%;height:100%;object-fit:cover;display:block;}
[data-mc-msg]{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-mc-msg][data-bad]{color:var(--dsw-alias-state-error-primary);}
/* 版式按「模型页自己的可用宽度」切换，而不是视口宽度：右侧栏打开时视口还宽，页面却已经窄 */
[data-mc]{container-type:inline-size;}
@container (max-width:920px){
  [data-mc-body]{grid-template-columns:150px minmax(0,1fr);}
  [data-mc-detail]{grid-column:1/-1;max-height:none;}
}
@container (max-width:560px){
  [data-mc-body]{grid-template-columns:minmax(0,1fr);}
  [data-mc-cats]{flex-direction:row;flex-wrap:wrap;gap:4px;}
  [data-mc-cat]{width:auto;flex:0 0 auto;padding:5px 9px;}
  [data-mc-detail]{grid-column:auto;}
}
@supports not (container-type:inline-size){
  @media (max-width:1100px){[data-mc-body]{grid-template-columns:150px minmax(0,1fr);}[data-mc-detail]{grid-column:1/-1;max-height:none;}}
}
`

    /* 读 configForms 命名空间的实时快照（form 可能不存在：对应插件没加载） */
    function useForm(form) {
      const subscribe = React.useCallback((cb) => (form ? form.subscribe(cb) : () => {}), [form])
      const read = React.useCallback(() => (form ? form.getSnapshot() : undefined), [form])
      return React.useSyncExternalStore(subscribe, read, read)
    }

    /* #region draw-writer —— 绘图控件的乐观写入队列（纯逻辑，无 React，测试会整段取出跑） */
    /**
     * draw 段的乐观写入队列。
     *
     * 为什么不直接 `form.mutate(...)`：mutate 是「串行队列 + 后端往返」，快照要等
     * response 回来才由 mirror.acceptView 更新，所以点了以后 UI 得等一个 RTT 才变色；
     * 快速连点还会基于同一份旧快照反复算 `!lora`，最后状态可能跟手点的对不上。
     *
     * 这里把「想写什么」和「已经写成什么」分开：
     *   · set(key, value) 立刻返回新视图（UI 马上变色），并把目标值压进 pending；
     *   · 同一个 key 连续压只保留最后一个目标值（连点不堆积请求，也不丢最后状态）；
     *   · 单个 worker 串行 flush，一次只发一个 write；
     *   · 成功 → 丢掉该 key 的覆盖，UI 交回服务端真值（此时两边相等，不会闪）；
     *   · 失败（抛错或 resolve(false)）→ 丢掉覆盖回滚到服务端真值，并给出错误文案，
     *     队列继续往下走，不会卡死。
     *
     * @param {object} options
     * @param {() => {unet: string, lora: boolean}} options.readServer 读服务端当前值
     * @param {(key: string, value: any) => any} options.write 真正落盘（可返回 Promise）
     * @param {(view: object) => void} [options.onChange] 视图变化回调
     */
    function createDrawWriter(options) {
      const readServer = options.readServer
      const write = options.write
      const notify = typeof options.onChange === 'function' ? options.onChange : () => {}

      const pending = new Map()
      const overrides = Object.create(null)
      const resolved = new Set()
      let inflight = null
      let error = ''
      let detached = false

      const serverOf = (key) => {
        const server = readServer() || {}
        if (key === 'lora') return server.lora === true
        return typeof server.unet === 'string' ? server.unet : ''
      }

      const view = () => ({
        unet: 'unet' in overrides ? overrides.unet : serverOf('unet'),
        lora: 'lora' in overrides ? overrides.lora === true : serverOf('lora'),
        error,
        busy: inflight !== null || pending.size > 0,
      })

      const settle = (key, ok, message) => {
        if (ok) {
          resolved.add(key)
          error = ''
          // 宿主是在 mutate resolve **之前**就 acceptView 了新快照，所以此刻读到的
          // 通常已经是刚写成的值：相等就直接收口，省掉「等下一个快照」这一步。
          // 万一读到的还是旧值（别家实现是 resolve 之后才推快照），就留着覆盖，
          // 等 sync() 在新快照到达时收口，UI 不会闪回旧值。
          if (serverOf(key) === overrides[key]) {
            delete overrides[key]
            resolved.delete(key)
          }
        } else {
          resolved.delete(key)
          error = message || 'write-failed'
          if (pending.has(key)) {
            // 失败期间用户又点了一次：以那个新目标为准，继续写；不连累它
            overrides[key] = pending.get(key)
          } else {
            // 回滚：覆盖丢掉，UI 立刻回到服务端真值
            delete overrides[key]
          }
        }
        if (!detached) notify(view())
      }

      const flush = () => {
        // 注意：这里**不**看 detached —— 组件卸载也要把已排队的写入发完，
        // detached 只负责「不再回调 UI」。
        if (inflight !== null) return
        const head = pending.entries().next()
        if (head.done) return
        const key = head.value[0]
        const value = head.value[1]
        pending.delete(key)
        inflight = key
        let task
        try {
          task = Promise.resolve(write(key, value))
        } catch (e) {
          task = Promise.reject(e)
        }
        task.then(
          (result) => {
            inflight = null
            settle(key, result !== false, result === false ? 'rejected' : '')
            flush()
          },
          (e) => {
            inflight = null
            settle(key, false, e && e.message ? e.message : String(e))
            flush()
          },
        )
      }

      return {
        view,
        /** 立即回显 + 排队落盘 */
        set(key, value) {
          if (detached) return view()
          overrides[key] = value
          pending.set(key, value)
          const next = view()
          notify(next)
          flush()
          return next
        },
        /**
         * 服务端快照变了：把已经确认写成的覆盖交还回去。
         *
         * mutate 是「先 acceptView 新快照、再 resolve」，所以确认（resolved）之后
         * 到达的这次快照里已经是刚写的值，交还不会闪；反过来若服务端没接受
         * （resolve(false)/抛错）走的是 settle 的回滚分支，根本不会进 resolved。
         */
        sync() {
          if (detached) return view()
          let changed = false
          for (const key of Object.keys(overrides)) {
            if (pending.has(key) || inflight === key) continue
            if (!resolved.has(key) && serverOf(key) !== overrides[key]) continue
            delete overrides[key]
            resolved.delete(key)
            changed = true
          }
          const next = view()
          if (changed) notify(next)
          return next
        },
        /** 组件卸载/换会话：不再通知，但已排队的写入继续发完 */
        detach() {
          detached = true
          return view()
        },
        /** 清掉错误提示（下一次成功写入也会清） */
        clearError() {
          if (!error) return view()
          error = ''
          if (!detached) notify(view())
          return view()
        },
        /** 测试与调试用：队列里还剩什么 */
        stats() {
          return { pending: [...pending.keys()], inflight, overrides: { ...overrides }, error }
        },
      }
    }
    /* #endregion draw-writer */

    function Switch({ on, onChange, disabled }) {
      return h('button', {
        'data-comfy-sw': '',
        'data-on': on ? '' : undefined,
        disabled: Boolean(disabled),
        title: on ? '已开' : '已关',
        onClick: () => { if (!disabled) onChange(!on) },
      }, h('i'))
    }

    function ToggleRow({ label, note, on, onChange, disabled }) {
      return h('div', { 'data-comfy-row': '' },
        h('div', { 'data-comfy-grow': '' },
          h('div', { 'data-comfy-label': '' }, label),
          note ? h('div', { 'data-comfy-note': '' }, note) : null),
        h(Switch, { on, onChange, disabled }))
    }

    function TextRow({ label, note, value, onChange, disabled, numeric, min, max }) {
      const [draft, setDraft] = React.useState(null)
      React.useEffect(() => { setDraft(null) }, [value])
      const field = h('input', {
        'data-comfy-input': '',
        'data-comfy-num': numeric ? '' : undefined,
        type: numeric ? 'number' : 'text',
        value: draft === null ? String(value ?? '') : draft,
        disabled: Boolean(disabled),
        onChange: (e) => setDraft(e.target.value),
        onBlur: () => {
          const v = draft === null ? null : (numeric ? Number(draft) : draft)
          setDraft(null)
          if (v === null) return
          if (numeric && !Number.isFinite(v)) return
          // 夹取范围由调用方给（审图重画次数是 1–5）
          onChange(numeric ? Math.max(min ?? 1, Math.min(max ?? 5, Math.round(v))) : v)
        },
      })
      return h('div', { 'data-comfy-row': '' },
        h('div', { 'data-comfy-grow': '' },
          h('div', { 'data-comfy-label': '' }, label),
          note ? h('div', { 'data-comfy-note': '' }, note) : null,
          field,
        ),
      )
    }

    /*
     * 桌面端（Electron）的页面来源是 dsh-app://app/，相对 /api 的请求在那里解析不到宿主，
     * 所以要走 preload 装的 __DSH_TRANSPORT__.fetch —— 它收「文档相对」的路径，自己
     * 解析到宿主的 origin。浏览器里没有这个钩子，就用页面自己的 fetch。
     */
    function hostFetch(route, init) {
      const transport = globalThis.__DSH_TRANSPORT__
      if (typeof transport?.fetch === 'function') {
        // 出厂写法是把钩子取出来当裸函数调（`const send = transport?.fetch`），
        // 这里保持一样：不绑 this，也别传 /api/... 全路径。
        const send = transport.fetch
        return send(route.replace(/^\/+/, ''), init)
      }
      if (typeof globalThis.fetch !== 'function') throw new Error('这个页面没有可用的 fetch')
      return globalThis.fetch(route, init)
    }

    /* 桌面端 preload 的原生目录选择桥；有它就不必让宿主去 spawn PowerShell */
    function desktopPicker() {
      const bridge = globalThis.__DSH_DIRECTORY_PICKER__
      return typeof bridge?.pick === 'function' ? bridge : undefined
    }

    /* 宿主侧的路由：列出能看图的模型（浏览器半端没有 llm 服务） */
    const VISION_API = '/api/comfyui/vision-models'
    /* 宿主侧的路由：列出 ComfyUI 里有哪些模型（浏览器半端没有 comfy 客户端） */
    const DRAW_API = '/api/comfyui/draw-models'
    /* 宿主侧的路由：弹系统文件夹选择框（浏览器没有原生选目录能力） */
    const PICK_API = '/api/comfyui/pick-directory'
    /* 宿主侧的路由：LoRA 提示词目录里识别到几篇文档 */
    const LORA_DOCS_API = '/api/comfyui/lora-docs'
    /* k129：本会话自己选的生图模型（按会话独立，设置页里没有这一项） */
    const DRAW_SCOPE_API = '/api/comfyui/draw-scope'

    // ── k91 会话视图「ComfyUI」页的数据路由 ──────────────────────────────
    const WORKSPACE_API = {
      snapshot: '/api/comfyui/workspace/snapshot',
      workflow: '/api/comfyui/workspace/workflow',
      image: '/api/comfyui/workspace/image',
      submit: '/api/comfyui/workspace/submit',
      delete: '/api/comfyui/workspace/delete',
      loraFit: '/api/comfyui/workspace/lora-fit',
    }
    // ComfyUI 未启动 / 取不到 object_info 时的兜底枚举（和 KSampler 默认一致）
    const FALLBACK_SAMPLERS = ['euler', 'euler_ancestral', 'heun', 'dpm_2', 'dpm_2_ancestral', 'lms', 'dpmpp_2m', 'dpmpp_2m_sde', 'dpmpp_3m_sde', 'ddim', 'uni_pc']
    const FALLBACK_SCHEDULERS = ['simple', 'normal', 'exponential', 'sgm_uniform', 'karras', 'ddim_uniform', 'beta']

    /**
     * 让宿主弹一个原生文件夹选择框，返回用户挑的路径。
     * 取消 / 平台不支持都返回 ''（调用方什么都不改）。
     *
     * 桌面端优先用 preload 的原生桥（Electron 自己弹框，取消就是 null）；
     * 浏览器端没有这个桥，改走宿主的 POST 路由（宿主 spawn PowerShell）。
     */
    async function pickFolder(initial) {
      const bridge = desktopPicker()
      if (bridge) {
        let picked
        try {
          picked = await bridge.pick()
        } catch (error) {
          const failure = new Error(error?.message ?? String(error))
          failure.reason = 'failed'
          throw failure
        }
        return typeof picked === 'string' ? picked : ''
      }
      const res = await hostFetch(PICK_API, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ initial: String(initial ?? '') }),
      })
      const body = await res.json().catch(() => null)
      if (body && typeof body.path === 'string' && body.ok === true) return body.path
      if (body && body.cancelled === true) return ''
      const reason = body?.error || (body?.reason === 'unsupported' ? 'unsupported' : `HTTP ${res.status}`)
      const error = new Error(reason)
      error.reason = body?.reason ?? ''
      throw error
    }

    /**
     * 问宿主：LoRA 提示词目录里识别到几篇候选、其中几篇像提示词。
     * 只用来在设置页显示「已识别 N 篇候选（M 篇像提示词）」，读失败不阻塞表单。
     */
    async function loadLoraDocs(dir) {
      const res = await hostFetch(LORA_DOCS_API, { credentials: 'same-origin' })
      const body = await res.json().catch(() => null)
      if (!body || body.ok !== true) throw new Error(body?.error || `HTTP ${res.status}`)
      return {
        dir: String(body.dir ?? dir ?? ''),
        count: Number(body.count ?? 0),
        promptish: Number(body.promptish ?? 0),
        docs: Array.isArray(body.docs) ? body.docs : [],
      }
    }

    async function loadVisionModels() {
      const res = await hostFetch(VISION_API, { credentials: 'same-origin' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = await res.json()
      if (!body || body.ok !== true) throw new Error(body?.error || 'unknown error')
      return Array.isArray(body.providers) ? body.providers : []
    }

    async function loadDrawModels() {
      let res
      try {
        res = await hostFetch(DRAW_API, { credentials: 'same-origin' })
      } catch (error) {
        throw new Error(error?.message ?? String(error))
      }
      let body = null
      try { body = await res.json() } catch { body = null }
      if (!res.ok || !body || body.ok !== true) {
        throw new Error(body?.error || `HTTP ${res.status}`)
      }
      const folders = body.folders || {}
      const unets = Array.isArray(folders.diffusion_models) ? folders.diffusion_models : []
      const checkpoints = Array.isArray(folders.checkpoints) ? folders.checkpoints : []
      return {
        unets,
        checkpoints,
        names: [...unets, ...checkpoints],
        loras: Array.isArray(folders.loras) ? folders.loras : [],
      }
    }

    /**
     * k129 / k142：读 / 写「本会话自己的生图模型与 LoRA 开关」。
     * 两者都按会话独立，没有全局默认值 —— 换个会话就是另一份，互不影响。
     * 新会话的默认态是 { unet: '', lora: true }（自动挑模型 + 允许挂 LoRA）。
     */
    async function loadDrawScope(sessionId) {
      const query = new URLSearchParams({ sessionId: String(sessionId) })
      const res = await hostFetch(`${DRAW_SCOPE_API}?${query.toString()}`, { credentials: 'same-origin' })
      let body = null
      try { body = await res.json() } catch { body = null }
      if (!res.ok || !body || body.ok !== true) {
        throw new Error(body?.reason || body?.error || `HTTP ${res.status}`)
      }
      return {
        unet: typeof body.unet === 'string' ? body.unet : '',
        lora: body.lora !== false,
      }
    }

    /** 只写给了的字段：unet / lora 各自独立，互不覆盖 */
    async function saveDrawScope(sessionId, patch) {
      const payload = { sessionId: String(sessionId) }
      if (patch && 'unet' in patch) payload.unet = typeof patch.unet === 'string' ? patch.unet : ''
      if (patch && 'lora' in patch) payload.lora = patch.lora === true
      const res = await hostFetch(DRAW_SCOPE_API, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      let body = null
      try { body = await res.json() } catch { body = null }
      if (!res.ok || !body || body.ok !== true) {
        throw new Error(body?.reason || body?.error || `HTTP ${res.status}`)
      }
      return {
        unet: typeof body.unet === 'string' ? body.unet : '',
        lora: body.lora !== false,
      }
    }

    /* 值编码成 "provider|model"，空串 = 跟随当前会话模型 */
    function encodeModel(provider, model) {
      return provider && model ? `${provider}|${model}` : ''
    }
    function decodeModel(value) {
      const at = String(value ?? '').indexOf('|')
      if (at <= 0) return { provider: '', model: '' }
      return { provider: value.slice(0, at), model: value.slice(at + 1) }
    }

    /**
     * 审图模型选择器：从宿主拉一份能看图的模型清单，按 provider 分组渲染。
     * 选中即写进设置页草稿的 review.provider / review.model。
     */
    function ModelPicker({ label, note, provider, model, onChange, disabled, t }) {
      const [state, setState] = React.useState({ status: 'loading', providers: [], error: '' })
      const alive = React.useRef(true)
      React.useEffect(() => () => { alive.current = false }, [])

      const pull = React.useCallback(() => {
        setState((s) => ({ ...s, status: 'loading', error: '' }))
        loadVisionModels().then(
          (providers) => { if (alive.current) setState({ status: 'ready', providers, error: '' }) },
          (error) => { if (alive.current) setState({ status: 'error', providers: [], error: error?.message ?? String(error) }) },
        )
      }, [])

      // 打开设置页时拉一次即可；以前那个「刷新」按钮已经删掉
      React.useEffect(() => { pull() }, [pull])

      const current = encodeModel(provider, model)
      const flat = []
      for (const p of state.providers) {
        for (const m of p.models ?? []) flat.push({ p, m, value: encodeModel(p.id, m.id) })
      }
      // 当前选中的组合不在清单里（比如手填的旧值）也要能显示出来，否则会静默丢值
      const stale = current !== '' && !flat.some((x) => x.value === current)

      const note2 = state.status === 'error'
        ? `${t('loadFailed')}：${state.error}`
        : state.status === 'loading'
          ? t('loading')
          : flat.length === 0
            ? t('emptyModels')
            : note

      return h('div', { 'data-comfy-row': '' },
        h('div', { 'data-comfy-grow': '' },
          h('div', { 'data-comfy-label': '' }, label),
          note2 ? h('div', {
            'data-comfy-note': '',
            'data-bad': state.status === 'error' ? '' : undefined,
          }, note2) : null,
          h('select', {
            'data-comfy-select': '',
            value: current,
            disabled: Boolean(disabled) || state.status !== 'ready',
            onChange: (e) => {
              const next = decodeModel(e.target.value)
              onChange(next.provider, next.model)
            },
          },
            h('option', { value: '' }, t('auto')),
            stale ? h('option', { value: current },
              `${provider} / ${model}（不在当前清单）`) : null,
            state.providers.map((p) => h('optgroup', { key: p.id, label: p.name },
              (p.models ?? []).map((m) => h('option', {
                key: `${p.id}|${m.id}`,
                value: encodeModel(p.id, m.id),
                title: m.description || m.id,
              }, m.name && m.name !== m.id ? `${m.name}（${m.id}）` : m.id)))),
          ),
        ),
      )
    }

    /*
     * 设置页里参与「草稿 + 保存」的字段。
     * k129 / k142：生图模型与 LoRA 开关都不在这里 —— 它们按会话各存一份
     * （draw-scope 路由），设置页不提供全局默认。
     */
    const EDITABLE = [
      ['', 'outputRoot'],
      ['review', 'enabled'],
      ['review', 'provider'],
      ['review', 'model'],
      ['review', 'maxAttempts'],
      ['img2img', 'enabled'],
      ['upscale', 'enabled'],
      ['output', 'dir'],
      ['loraDocs', 'dir'],
      ['civitai', 'proxy'],
    ]

    /* 数字字段清空时的回退值：宿主对越界值是硬拒绝，回退必须落在 schema 的 min/max 之内 */
    const NUM_FALLBACK = { 'review.maxAttempts': 1 }

    /* head 为空串表示 Config 的顶层字段（outputRoot） */
    function configKey(head, leaf) {
      return head ? `${head}.${leaf}` : leaf
    }

    function readPath(source, head, leaf) {
      if (!head) return source ? source[leaf] : undefined
      const group = source ? source[head] : undefined
      return group ? group[leaf] : undefined
    }

    function Panel({ form, t }) {
      const snap = useForm(form)
      // 草稿按字段级别记：null = 完全跟随快照，有键 = 本地改过还没保存
      const [draft, setDraft] = React.useState(null)
      const [status, setStatus] = React.useState('idle') // idle | saving | saved | error
      const [error, setError] = React.useState('')
      // 选目录：picking 期间按钮变灰（宿主那边也有一把锁，双保险防连点）
      const [picking, setPicking] = React.useState(false)
      const [pickError, setPickError] = React.useState('')
      // LoRA 提示词目录：另一个选择按钮 + 「识别到几篇」的反馈
      const [docsPicking, setDocsPicking] = React.useState(false)
      const [docsPickError, setDocsPickError] = React.useState('')
      const [docsInfo, setDocsInfo] = React.useState({ status: 'idle', count: 0, promptish: 0, error: '' })
      // 顶层 ComfyUI 输出根的选择状态
      const [rootPicking, setRootPicking] = React.useState(false)
      const [rootPickError, setRootPickError] = React.useState('')
      const timer = React.useRef(null)
      React.useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

      // 下面两个 effect 必须在任何 return 之前 —— hooks 顺序不能随渲染分支变化
      const docsDir = draft && Object.prototype.hasOwnProperty.call(draft, 'loraDocs.dir')
        ? draft['loraDocs.dir']
        : (snap?.value?.loraDocs?.dir ?? '')

      /* 问宿主「这个目录里识别到几篇候选、其中几篇像提示词」；路径空就清空状态，不发请求 */
      const refreshLoraDocs = (dir) => {
        if (typeof dir !== 'string' || dir.length === 0) {
          setDocsInfo({ status: 'idle', count: 0, promptish: 0, error: '' })
          return
        }
        setDocsInfo((prev) => ({ ...prev, status: 'loading' }))
        loadLoraDocs(dir).then(
          (info) => setDocsInfo({ status: 'ready', count: info.count, promptish: info.promptish, error: '' }),
          (err) => setDocsInfo({ status: 'error', count: 0, promptish: 0, error: err?.message ?? String(err) }),
        )
      }
      // 路径一变（选目录 / 清除 / 保存成功后的快照）就重新数一遍
      React.useEffect(() => {
        refreshLoraDocs(docsDir)
      }, [docsDir, status === 'saved' ? 'saved' : ''])

      if (!snap || snap.status === 'unavailable') {
        return h('div', { 'data-comfy-settings': '' },
          h('div', { 'data-comfy-msg': '' }, t('unavailable')))
      }
      if (snap.status === 'loading') {
        return h('div', { 'data-comfy-settings': '' },
          h('div', { 'data-comfy-msg': '' }, t('loading')))
      }

      const snapValue = snap.value || {}
      const local = draft || {}
      const disabled = snap.writable === false
      const pick = (head, leaf) => {
        const key = configKey(head, leaf)
        return Object.prototype.hasOwnProperty.call(local, key) ? local[key] : readPath(snapValue, head, leaf)
      }
      const set = (head, leaf, v) => {
        setStatus((s) => (s === 'saved' ? 'idle' : s))
        setDraft((prev) => ({ ...(prev || {}), [configKey(head, leaf)]: v }))
      }

      const view = {
        outputRoot: pick('', 'outputRoot') ?? '',
        review: {
          enabled: pick('review', 'enabled') === true,
          provider: pick('review', 'provider') ?? '',
          model: pick('review', 'model') ?? '',
          maxAttempts: pick('review', 'maxAttempts') ?? 1,
        },
        img2img: { enabled: pick('img2img', 'enabled') === true },
        upscale: { enabled: pick('upscale', 'enabled') === true },
        output: { dir: pick('output', 'dir') ?? '' },
        loraDocs: { dir: pick('loraDocs', 'dir') ?? '', maxChars: 10000 },
        civitai: { proxy: pick('civitai', 'proxy') ?? '' },
      }

      const ops = []
      for (const [head, leaf] of EDITABLE) {
        const next = pick(head, leaf)
        const prev = readPath(snapValue, head, leaf)
        if (next === prev) continue
        let value = next
        if (value === undefined || value === null) {
          const fallback = NUM_FALLBACK[`${head}.${leaf}`]
          value = typeof prev === 'boolean' ? false : (typeof prev === 'number' ? (fallback ?? 1) : '')
        }
        ops.push({ op: 'set', path: head ? [head, leaf] : [leaf], value })
      }

      const save = () => {
        if (disabled || status === 'saving' || ops.length === 0) return
        setStatus('saving')
        setError('')
        form.mutate(ops).then(
          () => {
            // 快照这时已经是新值，清掉草稿就自然跟上
            setDraft(null)
            setStatus('saved')
            if (timer.current) clearTimeout(timer.current)
            timer.current = setTimeout(() => setStatus((s) => (s === 'saved' ? 'idle' : s)), 2400)
          },
          (err) => {
            setStatus('error')
            setError(err?.message ?? String(err))
          },
        )
      }

      /* 点「选择」：宿主弹原生文件夹选择框，挑完的路径只进草稿，仍要点「保存」 */
      const chooseOutputDir = () => {
        if (disabled || picking) return
        setPicking(true)
        setPickError('')
        pickFolder(view.output.dir).then(
          (picked) => {
            setPicking(false)
            if (typeof picked === 'string' && picked.length > 0) set('output', 'dir', picked)
          },
          (err) => {
            setPicking(false)
            setPickError(err?.reason === 'unsupported' ? t('outputUnsupported') : (err?.message || t('pickFailed')))
          },
        )
      }

      /* 顶层目录根：复用同一条原生选目录路由，选完进草稿，点「保存」才落盘 */
      const chooseRoot = (initial, onPicked, setBusy, setErr) => {
        if (disabled) return
        setBusy(true)
        setErr('')
        pickFolder(initial).then(
          (picked) => {
            setBusy(false)
            if (typeof picked === 'string' && picked.length > 0) onPicked(picked)
          },
          (err) => {
            setBusy(false)
            setErr(err?.reason === 'unsupported' ? t('outputUnsupported') : (err?.message || t('pickFailed')))
          },
        )
      }
      const chooseComfyRoot = () => chooseRoot(view.outputRoot, (p) => set('', 'outputRoot', p), setRootPicking, setRootPickError)

      /* LoRA 提示词目录：同样只给「选择」，选完立刻问宿主「识别到几篇」 */
      const chooseLoraDocsDir = () => {
        if (disabled || docsPicking) return
        setDocsPicking(true)
        setDocsPickError('')
        pickFolder(view.loraDocs.dir).then(
          (picked) => {
            setDocsPicking(false)
            if (typeof picked === 'string' && picked.length > 0) set('loraDocs', 'dir', picked)
          },
          (err) => {
            setDocsPicking(false)
            setDocsPickError(err?.reason === 'unsupported' ? t('outputUnsupported') : (err?.message || t('pickFailed')))
          },
        )
      }

      // 高级栏收起时，用标题箭头变红提示「里面有一项出错」，避免错误被折叠藏住
      const advancedAlert = Boolean(rootPickError || (status === 'error'
        && Object.prototype.hasOwnProperty.call(local, 'outputRoot')))

      const noteText = status === 'error'
        ? `${t('saveFailed')}：${error}`
        : status === 'saving'
          ? t('saving')
          : status === 'saved'
            ? t('saved')
            : ops.length > 0
              ? t('dirty')
              : ''

      return h('div', { 'data-comfy-settings': '' },
        h('div', { 'data-comfy-page-title': '' },
          h('div', { 'data-comfy-title': '' }, t('nav')),
          h('div', { 'data-comfy-sub': '' }, t('pageHint'))),

        /* 保存（攒够一批再一次写回；对话栏那两个选项不走这里）——固定在页首，不随下面的卡片滚动 */
        h('div', { 'data-comfy-savebar': '' },
          h('button', {
            'data-comfy-btn': '',
            type: 'button',
            disabled: Boolean(disabled) || status === 'saving' || ops.length === 0,
            onClick: save,
          }, status === 'saving' ? t('saving') : t('save')),
          h('div', {
            'data-comfy-status': '',
            'data-bad': status === 'error' ? '' : undefined,
            'data-ok': status === 'saved' ? '' : undefined,
          }, noteText)),

        disabled ? h('div', { 'data-comfy-msg': '' }, t('readOnly')) : null,

        /* 审图 */
        h('div', { 'data-comfy-sec': '' },
          h('div', { 'data-comfy-sec-head': '' },
            h('div', { 'data-comfy-h': '' }, t('review')),
            h('div', { 'data-comfy-sub': '' }, t('reviewNote'))),
          h('div', { 'data-comfy-fields': '' },
            h(ToggleRow, {
              label: t('reviewEnabled'),
              on: view.review.enabled,
              disabled,
              onChange: (v) => set('review', 'enabled', v),
            }),
            // 模型选择器始终显示：还没打开上面的总开关时也能先挑好 / 看清有哪些能看图的模型
            h(ModelPicker, {
              label: t('choose'), note: t('chooseHint'),
              provider: view.review.provider, model: view.review.model,
              disabled, t,
              onChange: (nextProvider, nextModel) => {
                set('review', 'provider', nextProvider)
                set('review', 'model', nextModel)
              },
            }),
            h(TextRow, {
              label: t('maxAttempts'), numeric: true,
              value: view.review.maxAttempts, disabled,
              onChange: (v) => set('review', 'maxAttempts', v),
            }))),

        /* 功能开关：图生图 / 放大 */
        h('div', { 'data-comfy-sec': '' },
          h('div', { 'data-comfy-sec-head': '' },
            h('div', { 'data-comfy-h': '' }, t('features')),
            h('div', { 'data-comfy-sub': '' }, t('featuresNote'))),
          h('div', { 'data-comfy-switches': '' },
            h(ToggleRow, {
              label: t('img2img'), note: t('img2imgHint'),
              on: view.img2img.enabled, disabled,
              onChange: (v) => set('img2img', 'enabled', v),
            }),
            h(ToggleRow, {
              label: t('upscale'), note: t('upscaleHint'),
              on: view.upscale.enabled, disabled,
              onChange: (v) => set('upscale', 'enabled', v),
            }))),

        /* 图片输出：只能靠「选择」按钮挑，不再提供手填框 */
        h('div', { 'data-comfy-sec': '' },
          h('div', { 'data-comfy-sec-head': '' },
            h('div', { 'data-comfy-h': '' }, t('output')),
            h('div', { 'data-comfy-sub': '' }, t('outputNote'))),
          h('div', { 'data-comfy-row': '' },
            h('div', { 'data-comfy-grow': '' },
              h('div', { 'data-comfy-label': '' }, t('outputDir')),
              h('div', { 'data-comfy-note': '' }, t('outputDirHint')),
              h('div', {
                'data-comfy-path': '',
                'data-empty': view.output.dir ? undefined : '',
                title: view.output.dir || undefined,
              }, view.output.dir || t('outputEmpty'))),
            h('div', { 'data-comfy-actions': '' },
              h('button', {
                'data-comfy-pick': '',
                type: 'button',
                disabled: Boolean(disabled) || picking,
                title: t('pickHint'),
                onClick: chooseOutputDir,
              }, picking ? t('picking') : t('pick')),
              view.output.dir
                ? h('button', {
                  'data-comfy-clear': '',
                  type: 'button',
                  disabled: Boolean(disabled) || picking,
                  onClick: () => { setPickError(''); set('output', 'dir', '') },
                }, t('outputClear'))
                : null)),
          pickError
            ? h('div', { 'data-comfy-note': '', 'data-bad': '' }, pickError)
            : null),

        /* LoRA 提示词：目录里混放什么都行，挂 LoRA 出图时按内容挑一篇并进 prompt */
        h('div', { 'data-comfy-sec': '', 'data-comfy-lora-docs': '' },
          h('div', { 'data-comfy-sec-head': '' },
            h('div', { 'data-comfy-h': '' }, t('loraDocs')),
            h('div', { 'data-comfy-sub': '' }, t('loraDocsNote'))),
          h('div', { 'data-comfy-row': '' },
            h('div', { 'data-comfy-grow': '' },
              h('div', { 'data-comfy-label': '' }, t('loraDocsDir')),
              h('div', { 'data-comfy-note': '' }, t('loraDocsHint')),
              h('div', {
                'data-comfy-path': '',
                'data-empty': view.loraDocs.dir ? undefined : '',
                title: view.loraDocs.dir || undefined,
              }, view.loraDocs.dir || t('loraDocsEmpty'))),
            h('div', { 'data-comfy-actions': '' },
              h('button', {
                'data-comfy-pick': '',
                type: 'button',
                disabled: Boolean(disabled) || docsPicking,
                title: t('pickHint'),
                onClick: chooseLoraDocsDir,
              }, docsPicking ? t('picking') : t('pick')),
              view.loraDocs.dir
                ? h('button', {
                  'data-comfy-clear': '',
                  type: 'button',
                  disabled: Boolean(disabled) || docsPicking,
                  onClick: () => { setDocsPickError(''); set('loraDocs', 'dir', '') },
                }, t('outputClear'))
                : null)),
          // 字数上限固定在 1 万，设置页不再给输入框，只留一行小字提示
          h('div', { 'data-comfy-note': '' }, t('loraDocsBudgetHint')),
          // 路径下面立刻反馈「识别到几篇候选、其中几篇像提示词」，选错目录能当场看出来
          docsInfo.status === 'error'
            ? h('div', { 'data-comfy-note': '', 'data-bad': '' }, `${t('loraDocsReadFailed')}：${docsInfo.error}`)
            : docsInfo.status === 'ready'
              ? h('div', { 'data-comfy-note': '', 'data-comfy-doc-count': String(docsInfo.count) },
                t('loraDocsFound')
                  .replace('{n}', String(docsInfo.count))
                  .replace('{m}', String(docsInfo.promptish)))
              : docsInfo.status === 'loading'
                ? h('div', { 'data-comfy-note': '' }, t('loading'))
                : null,
          docsPickError
            ? h('div', { 'data-comfy-note': '', 'data-bad': '' }, docsPickError)
            : null),

        /* Civitai：模型页反查用（只影响出站请求，不影响本地出图） */
        h('div', { 'data-comfy-sec': '', 'data-comfy-civitai': '' },
          h('div', { 'data-comfy-sec-head': '' },
            h('div', { 'data-comfy-h': '' }, t('civitai')),
            h('div', { 'data-comfy-sub': '' }, t('civitaiNote'))),
          h(TextRow, {
            label: t('civitaiProxy'),
            note: t('civitaiProxyHint'),
            value: view.civitai.proxy,
            disabled,
            onChange: (v) => set('civitai', 'proxy', String(v ?? '').trim()),
          })),

        /* 高级：默认折叠，ComfyUI 输出根仅作自动推导失败时的手动兜底 */
        h('details', {
          'data-comfy-sec': '', 'data-comfy-advanced': '',
          'data-alert': advancedAlert ? '' : undefined,
        },
          h('summary', { 'data-comfy-sec-head': '' },
            h('div', { 'data-comfy-h': '' }, t('advanced'))),
          h('div', { 'data-comfy-row': '' },
            h('div', { 'data-comfy-grow': '' },
              h('div', { 'data-comfy-label': '' }, t('comfyRoot')),
              h('div', { 'data-comfy-note': '' }, t('comfyRootHint')),
              h('div', {
                'data-comfy-path': '',
                'data-empty': view.outputRoot ? undefined : '',
                title: view.outputRoot || undefined,
              }, view.outputRoot || t('comfyRootEmpty'))),
            h('div', { 'data-comfy-actions': '' },
              h('button', {
                'data-comfy-root-pick': '',
                type: 'button',
                disabled: Boolean(disabled) || rootPicking,
                title: t('pickHint'),
                onClick: chooseComfyRoot,
              }, rootPicking ? t('picking') : t('pick')),
              view.outputRoot
                ? h('button', {
                  'data-comfy-root-clear': '',
                  type: 'button',
                  disabled: Boolean(disabled) || rootPicking,
                  onClick: () => { setRootPickError(''); set('', 'outputRoot', '') },
                }, t('outputClear'))
                : null)),
          rootPickError
            ? h('div', { 'data-comfy-note': '', 'data-bad': '' }, rootPickError)
            : null),
      )
    }

    /**
     * 输入框左侧的绘图控件：生图模型 + LoRA 开关。
     * **只在「绘图模式」里出现** —— 会话的 agentPreset 投影不是 draw 时整体返回 null，
     * 别的模式（标准/极简/PTC/创造）不该被这两个用不上的控件占位。
     * 新建会话还没记录投影时，退回「默认预设」来判（两者都不是 draw 就不显示）。
     *
     * k129：模型按会话独立 ——
     *   · 这里下拉选的那份只属于这个会话，换会话不继承，新建会话默认「自动」；
     *   · 没有全局默认值，也没有「设为全局」的入口。
     * k142：LoRA 开关同样按会话独立（新会话默认开）——
     *   · 点一下只改这个会话那一份，写的是 draw-scope 路由，不再碰全局 config；
     *   · 换会话读回它自己的开关，新建会话从默认（开）开始。
     */
    function DrawBar({ form, t, sessionId, useSessions, defaultPresetOf }) {
      const snap = useForm(form)
      const [models, setModels] = React.useState({ status: 'loading', names: [], unets: [], checkpoints: [], error: '' })
      const [fallbackPreset, setFallbackPreset] = React.useState(undefined)
      // 本会话自己那份绘图偏好（unet 空 = 没选走自动；lora 新会话默认开）
      const [scope, setScope] = React.useState({ status: 'idle', unet: '', lora: true, error: '' })
      // 乐观写入器自己管状态，这里只负责「它说变了就重渲染」
      const [, bumpLocal] = React.useState(0)
      const alive = React.useRef(true)
      const scopeRef = React.useRef({ unet: '', lora: true })
      const sessionRef = React.useRef(sessionId)
      // 服务端真值：两半都来自这个会话自己那份（不再有 config 参与）
      const serverRef = React.useRef({ unet: '', lora: true })
      const writer = React.useRef(null)
      if (writer.current === null) {
        writer.current = createDrawWriter({
          readServer: () => serverRef.current,
          write: (key, value) => {
            const target = sessionRef.current
            if (!target) return Promise.reject(new Error('session-unavailable'))
            // 只写本会话那一份：unet 空串 = 清掉选择回到自动；lora 就是开/关
            const patch = key === 'unet'
              ? { unet: typeof value === 'string' ? value : '' }
              : { lora: value === true }
            return saveDrawScope(target, patch)
              .then((saved) => {
                scopeRef.current = saved
                if (alive.current) setScope({ status: 'ready', unet: saved.unet, lora: saved.lora, error: '' })
                return true
              })
          },
          onChange: () => bumpLocal((n) => n + 1),
        })
      }
      React.useEffect(() => () => { alive.current = false; writer.current.detach() }, [])

      // 会话变了（切会话 / 新建会话）就重新读一次它自己的覆盖
      React.useEffect(() => {
        sessionRef.current = sessionId
        if (!sessionId) {
          scopeRef.current = { unet: '', lora: true }
          setScope({ status: 'ready', unet: '', lora: true, error: '' })
          return undefined
        }
        let live = true
        setScope((prev) => ({ ...prev, status: 'loading' }))
        loadDrawScope(sessionId).then(
          (got) => {
            if (!live) return
            scopeRef.current = got
            setScope({ status: 'ready', unet: got.unet, lora: got.lora, error: '' })
          },
          (error) => {
            if (!live) return
            // 读不到就按默认（自动 + LoRA 开）显示，别把控件锁成「已关」
            scopeRef.current = { unet: '', lora: true }
            setScope({ status: 'error', unet: '', lora: true, error: error?.message ?? String(error) })
          },
        )
        return () => { live = false }
      }, [sessionId])

      // 服务端真值一变就对齐一次：确认写成的覆盖就地交还给真值。
      // 放在 effect 里跑，避免在 render 期间触发额外渲染。
      React.useEffect(() => {
        if (writer.current === null) return
        serverRef.current = { unet: scopeRef.current.unet, lora: scopeRef.current.lora }
        writer.current.sync()
      }, [scope])

      // 跟出厂 AgentPresetLabel 读同一份投影：新建会话还没记录 preset 时是 undefined
      const readPreset = typeof useSessions === 'function' ? useSessions : () => undefined
      const preset = readPreset((state) => {
        const raw = state?.byId?.[sessionId]?.projectionValues?.agentPreset
        return typeof raw === 'string' ? raw : undefined
      })

      React.useEffect(() => {
        if (preset !== undefined || typeof defaultPresetOf !== 'function') return undefined
        let live = true
        defaultPresetOf().then(
          (id) => { if (live) setFallbackPreset(id) },
          () => { if (live) setFallbackPreset('') },
        )
        return () => { live = false }
      }, [preset, defaultPresetOf])

      const effective = preset ?? fallbackPreset
      const inDraw = effective === 'draw'

      React.useEffect(() => {
        if (!inDraw) return undefined
        loadDrawModels().then(
          (next) => {
            if (alive.current) setModels({ status: 'ready', names: next.names, unets: next.unets, checkpoints: next.checkpoints, error: '' })
          },
          (error) => {
            if (alive.current) setModels({ status: 'error', names: [], unets: [], checkpoints: [], error: error?.message ?? String(error) })
          },
        )
        return undefined
      }, [inDraw])

      if (!inDraw) return null
      if (!snap || snap.status === 'unavailable' || snap.status === 'loading') return null
      const disabled = snap.writable === false
      // k129 / k142：两半都按会话独立 —— 服务端真值就是这个会话自己那份
      serverRef.current = { unet: scopeRef.current.unet, lora: scopeRef.current.lora }
      const local = writer.current.view()
      // writer 的 unet 就是本会话选的那个（'' = 没选，用自动）
      const unet = local.unet
      const lora = local.lora
      const setDraw = (key, v) => { writer.current.set(key, v) }
      // 错误码 → 人话：rejected 是后端明确不接受，其余（断网/异常）带原始 message
      const errorText = (code) => {
        if (!code) return ''
        if (code === 'rejected') return t('drawWriteRejected')
        if (code === 'session-unavailable') return t('drawWriteOffline')
        if (code === 'form-unavailable') return t('drawWriteOffline')
        return code
      }
      const writeError = local.error ? `${t('drawWriteFailed')}：${errorText(local.error)}` : ''

      const total = models.unets.length + models.checkpoints.length
      const note = models.status === 'error'
        ? `${t('drawLoadFailed')}：${models.error}`
        : models.status === 'loading'
          ? t('loading')
          : `${t('drawHint')}${total > 0 ? `（${total}）` : ''}`
      // 写失败：把错误也挂进 title，控件本身不用撑开一行
      const scopeNote = scope.status === 'error'
        ? `${t('drawScopeFailed')}：${scope.error}`
        : scope.status === 'loading'
          ? t('drawScopeLoading')
          : ''
      const barTitle = [writeError, scopeNote, note].filter(Boolean).join('\n')
      const stale = unet !== '' && !models.names.includes(unet)
      // 整合包（checkpoints）和三件套分两组列，选中的名字自己说明用哪种加载器
      const groups = []
      if (models.unets.length > 0) {
        groups.push(h('optgroup', { key: 'unet', label: t('drawGroupUnet') },
          models.unets.map((name) => h('option', { key: name, value: name }, name))))
      }
      if (models.checkpoints.length > 0) {
        groups.push(h('optgroup', { key: 'ckpt', label: t('drawGroupCheckpoint') },
          models.checkpoints.map((name) => h('option', { key: name, value: name }, name))))
      }

      return h('div', { 'data-comfy-drawbar': '', title: barTitle, 'aria-busy': local.busy ? 'true' : 'false' },
        h('select', {
          'data-comfy-mini': '',
          'aria-label': t('drawModel'),
          title: barTitle,
          value: unet,
          disabled: Boolean(disabled) || models.status === 'loading',
          onChange: (e) => setDraw('unet', e.target.value),
        },
          // 空值 = 本会话没选，出图时用「自动」（文件夹里第一个）
          h('option', { value: '' }, t('drawAuto')),
          stale ? h('option', { value: unet }, unet) : null,
          groups),
        h('button', {
          'data-comfy-chip': '',
          'data-on': lora ? '' : undefined,
          'aria-pressed': lora ? 'true' : 'false',
          type: 'button',
          disabled: Boolean(disabled),
          title: lora ? t('allowLora') : t('loraBlocked'),
          onClick: () => { if (!disabled) setDraw('lora', !lora) },
        }, 'LoRA'),
        // 写失败只放一个角标：撑开一行会把输入框顶歪，全文在 title 里
        writeError
          ? h('span', {
            'data-comfy-drawerr': '',
            'data-bad': '',
            role: 'status',
            'aria-live': 'polite',
            title: writeError,
            onClick: () => writer.current.clearError(),
          }, '!')
          : null)
    }

    // ════════════════════════════════════════════════════════════════════════
    // k91 会话视图「ComfyUI」页
    // ════════════════════════════════════════════════════════════════════════

    /** 不依赖宿主 locale 是否支持插值：自己做 {key} 替换 */
    function interp(text, vars) {
      return String(text ?? '').replace(/\{(\w+)\}/g, (_m, k) => (vars && k in vars ? String(vars[k]) : ''))
    }

    /** 把搜索参数安全拼到图片代理路由上 */
    function imageUrl(image) {
      const q = new URLSearchParams()
      q.set('filename', String(image?.filename ?? ''))
      if (image?.subfolder) q.set('subfolder', String(image.subfolder))
      if (image?.type) q.set('type', String(image.type))
      return `${WORKSPACE_API.image}?${q.toString()}`
    }

    /** 节点类别 → 配色 / 图例键。顺序即匹配优先级。 */
    const WS_KINDS = [
      { id: 'lora', label: 'wsKindLora', color: '#c084fc', test: /lora/i },
      { id: 'loader', label: 'wsKindLoader', color: '#60a5fa', test: /loader|checkpoint|unet|load/i },
      { id: 'clip', label: 'wsKindClip', color: '#34d399', test: /clip|textencode|encode/i },
      { id: 'latent', label: 'wsKindLatent', color: '#fbbf24', test: /latent|noise/i },
      { id: 'sampler', label: 'wsKindSampler', color: '#f87171', test: /sampler|sample/i },
      { id: 'vae', label: 'wsKindVae', color: '#22d3ee', test: /vae/i },
      { id: 'output', label: 'wsKindOutput', color: '#a3e635', test: /saveimage|previewimage|output/i },
    ]
    const WS_OTHER = { id: 'other', label: 'wsKindOther', color: '#94a3b8' }
    const kindOf = (classType) => WS_KINDS.find((k) => k.test.test(classType || '')) ?? WS_OTHER

    /** k124 扩展：任意可改参节点的字段 schema。只暴露标量/枚举输入，连线引用（数组）一律不暴露。 */
    const SEED_KEY = (inputs) => (inputs && typeof inputs === 'object' && 'noise_seed' in inputs ? 'noise_seed' : 'seed')
    const EDITABLE_SCHEMAS = [
      { test: /^KSamplerAdvanced$/, fields: [
        { key: 'steps', label: 'wsSteps', type: 'number' },
        { key: 'cfg', label: 'wsCfg', type: 'number', step: '0.1' },
        { key: 'noise_seed', label: 'wsSeed', type: 'number', keyOf: SEED_KEY },
        { key: 'denoise', label: 'wsDenoise', type: 'number', step: '0.01' },
        { key: 'sampler_name', label: 'wsSampler', type: 'enum', source: 'samplers' },
        { key: 'scheduler', label: 'wsScheduler', type: 'enum', source: 'schedulers' },
        { key: 'start_at_step', label: 'wsStartStep', type: 'number' },
        { key: 'end_at_step', label: 'wsEndStep', type: 'number' },
        { key: 'control_after_generate', label: 'wsControlAfterGenerate', type: 'text' },
        { key: 'add_noise', label: 'wsAddNoise', type: 'bool' },
        { key: 'return_with_leftover_noise', label: 'wsReturnLeftover', type: 'bool' },
      ] },
      { test: /^KSampler$/, fields: [
        { key: 'steps', label: 'wsSteps', type: 'number' },
        { key: 'cfg', label: 'wsCfg', type: 'number', step: '0.1' },
        { key: 'seed', label: 'wsSeed', type: 'number' },
        { key: 'denoise', label: 'wsDenoise', type: 'number', step: '0.01' },
        { key: 'sampler_name', label: 'wsSampler', type: 'enum', source: 'samplers' },
        { key: 'scheduler', label: 'wsScheduler', type: 'enum', source: 'schedulers' },
      ] },
      { test: /checkpointloader/i, fields: [{ key: 'ckpt_name', label: 'wsModel', type: 'enum', source: 'checkpoints' }] },
      { test: /unetloader/i, fields: [{ key: 'unet_name', label: 'wsModel', type: 'enum', source: 'diffusion_models' }] },
      { test: /vaeloader/i, fields: [{ key: 'vae_name', label: 'wsVae', type: 'enum', source: 'vae' }] },
      { test: /cliploader/i, fields: [
        { key: 'clip_name', label: 'wsModel', type: 'enum', source: 'text_encoders' },
        { key: 'type', label: 'wsNodeType', type: 'enum', source: 'clipTypes', fallback: ['stable_diffusion', 'sdxl', 'sd3', 'flux'] },
      ] },
      { test: /textencode/i, fields: [{ key: 'text', label: 'wsPrompt', type: 'textarea' }] },
      { test: /latent|noise/i, fields: [
        { key: 'width', label: 'wsWidth', type: 'number' },
        { key: 'height', label: 'wsHeight', type: 'number' },
        { key: 'batch_size', label: 'wsBatch', type: 'number' },
      ] },
      { test: /loraloader/i, fields: [
        { key: 'lora_name', label: 'wsLora', type: 'enum', source: 'loras' },
        { key: 'strength_model', label: 'wsLoraModelStrength', type: 'number', step: '0.05' },
        { key: 'strength_clip', label: 'wsLoraClipStrength', type: 'number', step: '0.05' },
      ] },
      { test: /saveimage|previewimage/i, fields: [{ key: 'filename_prefix', label: 'wsFilenamePrefix', type: 'text' }] },
    ]
    const isScalarInput = (v) => typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean'
    /** 取节点的字段定义：命中 schema 用它，否则把任意标量输入都变成可编辑字段。 */
    function editableFieldsOf(node) {
      const inputs = node?.inputs
      if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return []
      const schema = EDITABLE_SCHEMAS.find((s) => s.test.test(node.class_type ?? ''))
      let fields = schema
        ? schema.fields.map((f) => ({ ...f, key: f.keyOf ? f.keyOf(inputs) : f.key }))
        : Object.keys(inputs).filter((k) => isScalarInput(inputs[k])).map((k) => ({
            key: k, label: k, type: typeof inputs[k] === 'number' ? 'number'
              : (typeof inputs[k] === 'boolean' ? 'bool' : 'text'),
          }))
      return fields.filter((f) => f.key in inputs)
    }
    /** 字段下拉选项：后端快照真实值优先，当前值与内置兜底补位，避免选中丢失。 */
    function fieldOptions(field, sources, current) {
      if (field.type !== 'enum') return []
      const list = Array.isArray(sources?.[field.source]) ? [...sources[field.source]]
        : (Array.isArray(field.fallback) ? [...field.fallback] : [])
      const value = current === undefined || current === null ? '' : String(current)
      if (value && !list.includes(value)) list.unshift(value)
      return list.length ? list : [value]
    }

    /** 具体节点 → 用途说明的文案键；未命中则按类别兜底。 */
    const WS_NODE_HELP = [
      { test: /checkpointloader/i, key: 'wsHelpCheckpoint' },
      { test: /unetloader/i, key: 'wsHelpUnet' },
      { test: /loraloader/i, key: 'wsHelpLora' },
      { test: /textencode|cliptext/i, key: 'wsHelpClip' },
      { test: /emptylatent|latentimage/i, key: 'wsHelpLatent' },
      { test: /vaedecode/i, key: 'wsHelpVaeDecode' },
      { test: /vaeencode/i, key: 'wsHelpVaeEncode' },
      { test: /controlnet/i, key: 'wsHelpControlnet' },
      { test: /upscale|imagescale/i, key: 'wsHelpUpscale' },
      { test: /saveimage|save/i, key: 'wsHelpSave' },
      { test: /previewimage|preview/i, key: 'wsHelpPreview' },
      { test: /loadimage/i, key: 'wsHelpLoadImage' },
    ]
    const KIND_HELP = {
      loader: 'wsHelpKindLoader', clip: 'wsHelpKindClip', latent: 'wsHelpKindLatent',
      sampler: 'wsHelpKindSampler', lora: 'wsHelpKindLora', vae: 'wsHelpKindVae',
      output: 'wsHelpKindOutput', other: 'wsHelpKindOther',
    }
    const helpOf = (classType, t) => {
      const specific = WS_NODE_HELP.find((h) => h.test.test(classType || ''))
      const key = specific?.key ?? KIND_HELP[kindOf(classType).id]
      return key ? t(key) : ''
    }

    /**
     * 从 API 图建分层 DAG 布局：无入边的节点排最左，依赖它的依次往右；
     * 同层节点竖排。这样提示词 → 潜变量 → 采样器 → 输出的流向一眼可见。
     */
    function buildGraphLayout(graph) {
      const ids = Object.keys(graph ?? {})
      const idSet = new Set(ids)
      const preds = new Map(ids.map((id) => [id, []]))
      const links = []
      for (const id of ids) {
        const inputs = graph[id]?.inputs ?? {}
        for (const [name, value] of Object.entries(inputs)) {
          if (!Array.isArray(value) || typeof value[0] !== 'string' || !idSet.has(value[0]) || value[0] === id) continue
          preds.get(id).push(value[0])
          links.push({ from: value[0], to: id, input: name, slot: value[1] })
        }
      }
      // layer = max(所有前驱 layer) + 1；visiting 防止异常环导致死循环
      const layer = new Map(ids.map((id) => [id, 0]))
      const visiting = new Set()
      const layerOf = (id) => {
        if (visiting.has(id)) return 0
        visiting.add(id)
        let lv = 0
        for (const p of preds.get(id) ?? []) lv = Math.max(lv, layerOf(p) + 1)
        visiting.delete(id)
        return lv
      }
      for (const id of ids) layer.set(id, layerOf(id))
      const byLayer = new Map()
      for (const id of ids) {
        const lv = layer.get(id)
        if (!byLayer.has(lv)) byLayer.set(lv, [])
        byLayer.get(lv).push(id)
      }
      const cols = [...byLayer.keys()].sort((a, b) => a - b)
      const pos = new Map()
      cols.forEach((lv, col) => {
        byLayer.get(lv).sort().forEach((id, row) => pos.set(id, { col, row }))
      })
      const maxRows = Math.max(1, ...[...byLayer.values()].map((a) => a.length))
      return { ids, pos, links, cols, maxRows }
    }

    /** 节点图：分层布局 + 类别配色 + 箭头连线 + 输入/输出端口，零外部依赖。 */
    function GraphCanvas({ graph, t, highlight, selectedNodeId, onSelectNode }) {
      const { ids, pos, links, maxRows } = React.useMemo(() => buildGraphLayout(graph), [graph])
      const nodeW = 184
      const colGap = 92
      const rowGap = 14
      const headH = 20
      const cellW = nodeW + colGap
      const cellH = 96 + rowGap
      const maxCol = Math.max(0, ...ids.map((id) => pos.get(id)?.col ?? 0))
      const width = (maxCol + 1) * cellW + 12
      const height = maxRows * cellH + 12
      // 端口锚点在节点标题行中心，连线贴着端口走
      const anchor = (id, out) => {
        const p = pos.get(id) ?? { col: 0, row: 0 }
        return { x: p.col * cellW + (out ? nodeW : 0), y: p.row * cellH + headH / 2 + 4 }
      }
      const kinds = [...new Set([...WS_KINDS, WS_OTHER])]
      return h('div', { 'data-ws-graph': '', style: { width, height } },
        h('svg', { width, height, 'data-ws-edges': '' },
          h('defs', null, ...kinds.map((k) =>
            h('marker', {
              key: k.id, id: `ws-arrow-${k.id}`, viewBox: '0 0 8 8',
              refX: 7, refY: 4, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse',
            }, h('path', { d: 'M 0 0 L 8 4 L 0 8 z', fill: k.color })))),
          ...links.map((link, i) => {
            const a = anchor(link.from, true)
            const b = anchor(link.to, false)
            const mx = a.x + (b.x - a.x) * 0.5
            const kind = kindOf(graph[link.from]?.class_type)
            return h('path', {
              key: i,
              d: `M ${a.x} ${a.y} C ${mx} ${a.y}, ${mx} ${b.y}, ${b.x} ${b.y}`,
              fill: 'none',
              stroke: kind.color,
              'stroke-width': highlight && highlight === kind.id ? 2.6 : 1.6,
              'stroke-opacity': highlight && highlight !== kind.id ? 0.15 : 0.85,
              'data-ws-dim': highlight && highlight !== kind.id ? '' : undefined,
              'marker-end': `url(#ws-arrow-${kind.id})`,
            })
          })),
        ...ids.map((id) => {
          const node = graph[id]
          const p = pos.get(id)
          const inputs = node?.inputs ?? {}
          const kind = kindOf(node?.class_type)
          const help = helpOf(node?.class_type, t)
          const selectable = editableFieldsOf(node).length > 0
          const selected = !!selectable && String(selectedNodeId ?? '') === id
          const kvs = Object.entries(inputs)
            .filter(([, v]) => !Array.isArray(v) || typeof v[0] !== 'string')
            .slice(0, 3)
            .map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)])
          return h('div', {
            key: id,
            'data-ws-node': '',
            'data-ws-kind': kind.id,
            'data-ws-hl': highlight === kind.id ? '' : undefined,
            'data-ws-dim': highlight && highlight !== kind.id ? '' : undefined,
            'data-ws-selectable': selectable ? '' : undefined,
            'data-ws-selected': selected ? '' : undefined,
            role: selectable ? 'button' : undefined,
            tabIndex: selectable ? 0 : undefined,
            title: selectable ? `${node?.class_type ?? '?'} — ${t('wsSelectEditNodeHint')}` : `${node?.class_type ?? '?'} — ${help}`,
            onClick: selectable ? () => onSelectNode?.(selected ? null : id) : undefined,
            onKeyDown: selectable ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectNode?.(selected ? null : id) }
            } : undefined,
            style: { left: p.col * cellW, top: p.row * cellH, width: nodeW, '--ws-node-color': kind.color },
          },
            h('div', { 'data-ws-node-head': '', title: node?.class_type ?? '' },
              h('i', { 'data-ws-node-dot': '' }),
              h('span', null, node?.class_type ?? '?'),
              h('span', { 'data-ws-node-id': '' }, `#${id}`)),
            h('div', { 'data-ws-node-body': '' },
              help ? h('div', { 'data-ws-node-help': '', title: help }, help) : null,
              ...(kvs.length ? kvs : []).map(([k, v]) =>
                h('div', { 'data-ws-kv': '' },
                  h('span', { 'data-ws-k': '' }, k),
                  h('span', { 'data-ws-v': '', title: v }, v)))),
            h('span', { 'data-ws-port': '', 'data-ws-in': '' }),
            h('span', { 'data-ws-port': '', 'data-ws-out': '' }))
        }))
    }

    /** 图例：只显示这张图里实际出现的类别；点击高亮/取消该类节点。 */
    function GraphLegend({ graph, t, highlight, onHighlight }) {
      const present = new Set(Object.values(graph ?? {}).map((n) => kindOf(n?.class_type).id))
      return h('div', { 'data-ws-legend': '', title: t('wsLegendHint') },
        [...WS_KINDS, WS_OTHER].filter((k) => present.has(k.id)).map((k) =>
          h('button', {
            key: k.id,
            type: 'button',
            'data-ws-legend-item': '',
            'data-ws-hl': highlight === k.id ? '' : undefined,
            'data-ws-dim': highlight && highlight !== k.id ? '' : undefined,
            onClick: () => onHighlight?.(highlight === k.id ? null : k.id),
          },
            h('i', { style: { background: k.color } }),
            t(k.label))))
    }

    // LoRA 草稿提到视图层：增删走 params → rebuildLoraChain，与节点 edits 一起在「一并提交」落库。
    const loraListOf = (params) => (Array.isArray(params?.lora) ? params.lora : []).map((l) => ({
      id: l?.id ?? '',
      name: l?.name ?? '',
      strengthModel: l?.strengthModel ?? 1,
      strengthClip: l?.strengthClip ?? 1,
    }))
    const normalizedLoraList = (list) => list.map((it) => ({
      id: it.id, name: it.name,
      strengthModel: Number(it.strengthModel), strengthClip: Number(it.strengthClip),
    }))

    /**
     * LoRA 列表编辑器：挂在「节点参数」面板底部。列表是受控草稿，
     * 改动与节点参数改参一起由「一并提交」落库，不再单独提交。
     */
    function LoraEditor({ t, loras, loraList, onLoraChange, fitNote, fitLoading }) {
      const loraOptions = Array.isArray(loras) ? loras : []
      const setLora = (index, patch) => onLoraChange(loraList.map((it, i) => (i === index ? { ...it, ...patch } : it)))
      const addLora = () => onLoraChange([...loraList, {
        id: '', name: loraOptions[0] ?? '', strengthModel: 1, strengthClip: 1,
      }])
      const delLora = (index) => onLoraChange(loraList.filter((_, i) => i !== index))
      // 已有 LoRA 的名字若不在本机清单里（换了机器 / 文件被挪走），补进下拉，避免选中丢失
      const loraOptionsFor = (value) => value && !loraOptions.includes(value) ? [value, ...loraOptions] : loraOptions

      return h('div', { 'data-ws-lora-editor': '' },
        h('div', { 'data-ws-h': '' }, t('wsLora')),
        fitLoading ? h('div', { 'data-ws-muted': '' }, t('wsLoraFitLoading')) : null,
        !fitLoading && fitNote ? h('div', { 'data-ws-muted': '' }, fitNote) : null,
        loraList.length === 0
          ? h('div', { 'data-ws-muted': '' }, t('wsLoraNone'))
          : h('div', { 'data-ws-lora-list': '' }, ...loraList.map((item, i) =>
            h('div', { key: i, 'data-ws-lora-row': '' },
              h('label', { 'data-ws-field': '', 'data-ws-lora-pick': '' },
                h('span', { 'data-ws-label': '' }, `${t('wsLora')} ${i + 1}`),
                h('select', {
                  'data-comfy-input': '', 'data-ws-select': '',
                  value: item.name ?? '',
                  onChange: (e) => setLora(i, { name: e.target.value }),
                },
                  h('option', { value: '' }, t('wsLoraPick')),
                  ...loraOptionsFor(item.name).map((v) => h('option', { key: v, value: v }, v)))),
              h('label', { 'data-ws-field': '', 'data-ws-lora-sm': '' },
                h('span', { 'data-ws-label': '' }, t('wsLoraModelStrength')),
                h('input', {
                  'data-comfy-input': '', type: 'number', step: '0.05', min: '0', max: '2',
                  value: item.strengthModel ?? 1,
                  onChange: (e) => setLora(i, { strengthModel: e.target.value }),
                })),
              h('label', { 'data-ws-field': '', 'data-ws-lora-sc': '' },
                h('span', { 'data-ws-label': '' }, t('wsLoraClipStrength')),
                h('input', {
                  'data-comfy-input': '', type: 'number', step: '0.05', min: '0', max: '2',
                  value: item.strengthClip ?? 1,
                  onChange: (e) => setLora(i, { strengthClip: e.target.value }),
                })),
              h('button', {
                'data-comfy-chip': '', type: 'button', title: t('wsLoraDel'),
                'data-ws-lora-del': '',
                onClick: () => delLora(i),
              }, '×')))),
        h('button', {
          'data-comfy-chip': '', type: 'button', 'data-ws-lora-add': '',
          onClick: addLora,
        }, t('wsLoraAdd')))
    }

    /** k124 扩展：选中任意可改参节点 → 按 schema 渲染字段 → 暂存修改；多个节点都调完后一并提交。 */
    function NodeEditor({ record, selectedNodeId, t, stagedEdits, onStage, onClearStaged, onSubmitAll, submitting, sources, loras, loraList, onLoraChange, fitNote, fitLoading }) {
      const graph = record?.graph
      const entries = Object.entries(graph ?? {})
      const selectedEntry = entries.find(([id]) => id === String(selectedNodeId ?? ''))
      const fields = selectedEntry ? editableFieldsOf(selectedEntry[1]) : []
      const stagedOf = (id) => stagedEdits?.[id]
      const initialOf = (entry) => {
        if (!entry) return {}
        const [id, node] = entry
        const staged = stagedOf(id)
        return Object.fromEntries(editableFieldsOf(node).map((f) => [
          f.key,
          staged && f.key in staged ? staged[f.key] : (node.inputs?.[f.key] ?? ''),
        ]))
      }
      const [draft, setDraft] = React.useState(() => initialOf(selectedEntry))
      const stagedKey = selectedEntry ? JSON.stringify(stagedOf(selectedEntry[0]) ?? null) : ''
      React.useEffect(() => {
        setDraft(initialOf(Object.entries(graph ?? {}).find(([id]) => id === String(selectedNodeId ?? ''))))
      }, [selectedNodeId, graph, stagedKey])
      const dirty = selectedEntry ? fields.some((f) => {
        const s = stagedOf(selectedEntry[0])
        const v = s && f.key in s ? s[f.key] : (selectedEntry[1].inputs?.[f.key] ?? '')
        return String(draft[f.key] ?? '') !== String(v ?? '')
      }) : false

      const stagedCount = Object.keys(stagedEdits ?? {}).length
      // loraList 只放本次新增，行数即 LoRA 改动项
      const loraDirtyCount = loraList?.length ?? 0
      const totalDirty = stagedCount + loraDirtyCount
      const editableCount = entries.filter(([, n]) => editableFieldsOf(n).length > 0).length
      // LoRA 编辑器固定挂在「节点参数」面板底部（无论是否选中节点都在），
      // 这样加 LoRA 与改节点参数同屏，不用另外一列。
      const loraBlock = h(LoraEditor, { t, loras, loraList, onLoraChange, fitNote, fitLoading })
      const submitBar = h('div', { 'data-ws-actions': '' },
        totalDirty
          ? h('button', {
            'data-comfy-btn': '', 'data-clear': '', type: 'button', disabled: submitting,
            onClick: onClearStaged,
          }, t('wsClearStaged'))
          : null,
        h('button', {
          'data-comfy-btn': '', 'data-primary': '', type: 'button', disabled: submitting || !totalDirty,
          onClick: onSubmitAll,
        }, interp(t('wsSubmitAll'), { n: totalDirty })))
      const dirtyNote = totalDirty
        ? h('div', { 'data-ws-staged-note': '' }, interp(t('wsStagedHint'), { n: totalDirty }))
        : null

      if (!editableCount) return h('div', { 'data-ws-params': '' },
        h('div', { 'data-ws-h': '' }, t('wsNodeParams')),
        h('div', { 'data-ws-muted': '' }, t('wsNoEditableNodes')),
        submitBar, dirtyNote, loraBlock)

      const setField = (key, value) => setDraft((d) => ({ ...d, [key]: value }))
      const buildEdited = () => {
        const edited = {}
        for (const f of fields) {
          let v = draft[f.key]
          if (f.type === 'number') v = Number(v)
          else if (f.type === 'bool') {
            const raw = selectedEntry[1].inputs?.[f.key]
            v = typeof raw === 'string' ? String(v) : (v === true || v === 'true')
          }
          edited[f.key] = v
        }
        return edited
      }
      const actionBar = h('div', { 'data-ws-actions': '' },
        selectedEntry && fields.length
          ? h('button', {
            'data-comfy-btn': '', type: 'button', disabled: submitting || !graph || !dirty,
            onClick: () => onStage(selectedEntry[0], buildEdited()),
          }, t('wsStageEdit'))
          : null)

      if (!selectedEntry || !fields.length) return h('div', { 'data-ws-params': '' },
        h('div', { 'data-ws-h': '' }, t('wsNodeParams')),
        h('div', { 'data-ws-muted': '' }, stagedCount ? t('wsStagedHintPick') : t('wsPickEditNode')),
        stagedCount ? h('div', { 'data-ws-staged-list': '' },
          ...Object.keys(stagedEdits).map((id) => h('span', { key: id, 'data-ws-staged-chip': '' }, `#${id}`))) : null,
        actionBar, submitBar, dirtyNote, loraBlock)

      const control = (f) => {
        const value = draft[f.key] ?? ''
        if (f.type === 'enum') {
          const options = fieldOptions(f, sources, selectedEntry[1].inputs?.[f.key])
          return h('select', {
            'data-comfy-input': '', 'data-ws-select': '',
            value: String(value), onChange: (e) => setField(f.key, e.target.value),
          }, ...options.map((v) => h('option', { key: v, value: v }, v)))
        }
        if (f.type === 'bool') {
          // ComfyUI 的 enable/disable 是字符串开关，布尔节点才是 true/false；保留原值域
          const raw = selectedEntry[1].inputs?.[f.key]
          const strSwitch = typeof raw === 'string'
          const opts = strSwitch ? ['enable', 'disable'] : ['true', 'false']
          const cur = strSwitch ? (value === 'enable' ? 'enable' : 'disable')
            : (value === true || value === 'true' ? 'true' : 'false')
          return h('select', {
            'data-comfy-input': '', 'data-ws-select': '',
            value: cur, onChange: (e) => setField(f.key, e.target.value),
          }, ...opts.map((v) => h('option', { key: v, value: v }, v)))
        }
        if (f.type === 'textarea') {
          return h('textarea', {
            'data-comfy-input': '', 'data-ws-textarea': '', rows: 3,
            value: value, onChange: (e) => setField(f.key, e.target.value),
          })
        }
        return h('input', {
          'data-comfy-input': '', type: f.type === 'number' ? 'number' : 'text',
          step: f.step ?? undefined,
          value: value, onChange: (e) => setField(f.key, e.target.value),
        })
      }

      return h('div', { 'data-ws-params': '' },
        h('div', { 'data-ws-h': '' }, t('wsNodeParams')),
        h('div', { 'data-ws-note': '' }, interp(t('wsSelectedNode'), {
          id: selectedEntry[0], type: selectedEntry[1]?.class_type ?? '?',
        })),
        h('div', { 'data-ws-grid': '' },
          ...fields.map((f) => h('label', { key: f.key, 'data-ws-field': '' },
            h('span', { 'data-ws-label': '' }, t(f.label)),
            control(f)))),
        actionBar, submitBar, dirtyNote, loraBlock)
    }

    const imageKey = (img) => `${img?.type ?? 'output'}|${img?.subfolder ?? ''}|${img?.filename ?? ''}`

    /** 删除图片的红色小按钮；禁用态显示「删除中…」。 */
    function DeleteChip({ image, t, onDelete, disabled }) {
      return h('button', {
        'data-comfy-chip': '', 'data-danger': '', type: 'button',
        title: t('wsDeleteImage'), disabled: !!disabled,
        onClick: (e) => { e.stopPropagation(); onDelete?.(image) },
      }, disabled ? t('wsDeleting') : t('wsDeleteImage'))
    }

    /** 图库：缩略图 + 点击放大 + 「反查工作流」+「删除图片」。 */
    function ImageGallery({ generated, t, onFind, onEnlarge, onDelete, deleting }) {
      const images = []
      for (const rec of generated ?? []) {
        for (const f of rec.files ?? []) {
          images.push({ ...f, promptId: rec.promptId, createdAt: rec.createdAt, title: rec.title })
        }
      }
      if (images.length === 0) return h('div', { 'data-comfy-msg': '' }, t('wsEmpty'))
      return h('div', { 'data-ws-gallery': '' },
        ...images.map((img, i) => h('div', { key: `${img.promptId}-${i}`, 'data-ws-thumb': '' },
          h('img', {
            src: imageUrl(img), alt: img.filename, loading: 'lazy',
            'data-ws-img': '', onClick: () => onEnlarge(img),
          }),
          h('div', { 'data-ws-thumb-bar': '' },
            h('span', { 'data-ws-thumb-name': '', title: img.filename }, img.filename),
            h('button', {
              'data-comfy-chip': '', type: 'button',
              onClick: () => onFind({ promptId: img.promptId, filename: img.filename }),
            }, t('wsFindWorkflow')),
            h(DeleteChip, { image: img, t, onDelete, disabled: deleting?.has(imageKey(img)) })))))
    }

    /** 大图查看弹层 */
    function Lightbox({ image, t, onClose, onFind, onDelete, deleting }) {
      if (!image) return null
      return h('div', { 'data-ws-lightbox': '', onClick: onClose },
        h('div', { 'data-ws-lightbox-inner': '', onClick: (e) => e.stopPropagation() },
          h('img', { src: imageUrl(image), alt: image.filename }),
          h('div', { 'data-ws-lightbox-bar': '' },
            h('span', {}, image.filename),
            h('button', { 'data-comfy-chip': '', type: 'button', onClick: () => onFind({ promptId: image.promptId, filename: image.filename }) }, t('wsFindWorkflow')),
            h(DeleteChip, { image, t, onDelete, disabled: deleting?.has(imageKey(image)) }),
            h('button', { 'data-comfy-chip': '', type: 'button', onClick: onClose }, t('wsClose')))))
    }

    /** 队列面板 */
    /** 从队列项 / job 里抽出统一字段（ComfyUI 队列项是数组：[序号, prompt_id, 图, extra, 输出节点]）。 */
    function queueMeta(item) {
      if (Array.isArray(item)) {
        return {
          number: Number.isFinite(Number(item[0])) ? Number(item[0]) : null,
          promptId: String(item[1] ?? ''),
          graph: item[2] && typeof item[2] === 'object' ? item[2] : null,
          status: '',
        }
      }
      const graph = item?.prompt && typeof item.prompt === 'object' && !Array.isArray(item.prompt)
        ? item.prompt
        : (item?.graph && typeof item.graph === 'object' ? item.graph : null)
      return {
        number: Number.isFinite(Number(item?.number)) ? Number(item.number) : null,
        promptId: String(item?.id ?? item?.prompt_id ?? ''),
        graph,
        status: String(item?.status ?? ''),
      }
    }

    /** 从一张 API 图里粗略取个「人话」摘要：提示词首句 + 尺寸 + 步数。 */
    function graphSummary(graph) {
      if (!graph || typeof graph !== 'object') return { prompt: '', size: '', steps: '' }
      let prompt = ''
      let size = ''
      let steps = ''
      for (const node of Object.values(graph)) {
        const inputs = node?.inputs ?? {}
        const type = String(node?.class_type ?? '')
        if (!prompt && /clip.*text|text.*encode/i.test(type) && typeof inputs.text === 'string') prompt = inputs.text
        if (!size && Number.isFinite(Number(inputs.width)) && Number.isFinite(Number(inputs.height))) {
          size = `${inputs.width}×${inputs.height}`
        }
        if (!steps && Number.isFinite(Number(inputs.steps))) steps = String(inputs.steps)
      }
      return { prompt, size, steps }
    }

    function QueuePanel({ snapshot, t, onOpen, onEnlarge, onDelete, deleting }) {
      const running = snapshot?.queue?.running ?? []
      const pending = snapshot?.queue?.pending ?? []
      const jobs = snapshot?.jobs ?? []
      const generated = snapshot?.generated ?? []
      // prompt_id → 已产出的图（索引里有 files 才能出缩略图）
      const fileOf = React.useMemo(() => {
        const map = new Map()
        for (const rec of generated) {
          const first = Array.isArray(rec?.files) ? rec.files[0] : null
          if (rec?.promptId && first) map.set(String(rec.promptId), first)
        }
        return map
      }, [generated])
      // prompt_id → job（含后端算好的 duration）：运行/排队行本身没时间字段，靠它补上。
      const jobOf = React.useMemo(() => {
        const map = new Map()
        for (const job of jobs) {
          const id = String(job?.id ?? job?.prompt_id ?? '')
          if (id) map.set(id, job)
        }
        return map
      }, [jobs])

      const row = (item, index) => {
        const meta = queueMeta(item)
        const summary = graphSummary(meta.graph)
        const image = meta.promptId ? fileOf.get(meta.promptId) : null
        const job = meta.promptId ? jobOf.get(meta.promptId) : null
        const nodeCount = meta.graph ? Object.keys(meta.graph).length : 0
        const label = meta.promptId ? meta.promptId.slice(0, 8) : t('wsQUnknown')
        return h('div', { key: meta.promptId || index, 'data-ws-queue-item': '' },
          image
            ? h('img', {
                'data-ws-queue-thumb': '', src: imageUrl(image), alt: label,
                loading: 'lazy', onClick: () => onEnlarge?.({ ...image, promptId: meta.promptId }),
                title: t('wsClickImage'),
              })
            : h('span', { 'data-ws-queue-noimg': '' }, '—'),
          h('div', { 'data-ws-queue-main': '' },
            h('div', { 'data-ws-queue-title': '' },
              h('span', { 'data-ws-queue-id': '' }, label),
              meta.number !== null ? h('span', { 'data-ws-queue-num': '' }, `#${meta.number}`) : null,
              nodeCount ? h('span', { 'data-ws-queue-tag': '' }, interp(t('wsQNodes'), { n: nodeCount })) : null,
              meta.status ? h('span', { 'data-ws-queue-tag': '' }, meta.status) : null,
              summary.size ? h('span', { 'data-ws-queue-tag': '' }, summary.size) : null,
              summary.steps ? h('span', { 'data-ws-queue-tag': '' }, `${t('wsSteps')} ${summary.steps}`) : null,
              job?.duration ? h('span', { 'data-ws-queue-tag': '' }, `${job.durationLive ? t('wsQElapsed') : t('wsQDuration')} ${job.duration}`) : null),
            h('div', { 'data-ws-queue-prompt': '', title: summary.prompt || '' },
              summary.prompt ? summary.prompt.slice(0, 120) : t('wsQNoPrompt'))),
          h('div', { 'data-ws-queue-acts': '' },
            meta.promptId
              ? h('button', {
                  'data-comfy-chip': '', type: 'button', title: t('wsQOpen'),
                  onClick: () => onOpen?.({ promptId: meta.promptId }),
                }, t('wsQOpen'))
              : null,
            image
              ? h(DeleteChip, { image, t, onDelete, disabled: deleting?.has(imageKey(image)) })
              : null))
      }

      /** 「最近完成」的行：索引记录（带图 + 参数）优先，纯 job 只显示 id 与状态。 */
      const recordRow = (entry, index) => {
        const rec = entry.kind === 'record' ? entry.record : null
        let job = entry.kind === 'job' ? entry.job : null
        const promptId = String(rec?.promptId ?? job?.id ?? job?.prompt_id ?? '')
        const image = rec && Array.isArray(rec.files) && rec.files.length
          ? rec.files[0]
          : (Array.isArray(job?.images) && job.images.length ? job.images[0] : null)
        // 耗时优先用记录自带值（后端已从 history 回填），否则从关联 job 取。
        if (rec && !job) job = promptId ? jobOf.get(promptId) : null
        const duration = rec?.duration || job?.duration || ''
        const params = rec?.params ?? {}
        const nodeCount = rec?.graph ? Object.keys(rec.graph).length : 0
        const label = promptId ? promptId.slice(0, 8) : t('wsQUnknown')
        const promptText = String(params.prompt ?? '')
        return h('div', { key: promptId || index, 'data-ws-queue-item': '' },
          image
            ? h('img', {
                'data-ws-queue-thumb': '', src: imageUrl(image), alt: label, loading: 'lazy',
                onClick: () => onEnlarge?.({ ...image, promptId }),
                title: t('wsClickImage'),
              })
            : h('span', { 'data-ws-queue-noimg': '' }, '—'),
          h('div', { 'data-ws-queue-main': '' },
            h('div', { 'data-ws-queue-title': '' },
              h('span', { 'data-ws-queue-id': '' }, label),
              h('span', { 'data-ws-queue-tag': '' }, entry.status),
              nodeCount ? h('span', { 'data-ws-queue-tag': '' }, interp(t('wsQNodes'), { n: nodeCount })) : null,
              params.width && params.height ? h('span', { 'data-ws-queue-tag': '' }, `${params.width}×${params.height}`) : null,
              params.steps ? h('span', { 'data-ws-queue-tag': '' }, `${t('wsSteps')} ${params.steps}`) : null,
              duration ? h('span', { 'data-ws-queue-tag': '' }, `${t('wsQDuration')} ${duration}`) : null,
              params.model ? h('span', { 'data-ws-queue-tag': '' }, String(params.model).slice(0, 24)) : null),
            h('div', { 'data-ws-queue-prompt': '', title: promptText },
              promptText ? promptText.slice(0, 120) : t('wsQNoPrompt'))),
          h('div', { 'data-ws-queue-acts': '' },
            promptId
              ? h('button', {
                  'data-comfy-chip': '', type: 'button', title: t('wsQOpen'),
                  onClick: () => onOpen?.({ promptId }),
                }, t('wsQOpen'))
              : null,
            image
              ? h(DeleteChip, { image, t, onDelete, disabled: deleting?.has(imageKey(image)) })
              : null))
      }

      const doneSection = (rows) => h('div', { 'data-ws-queue-sec': '' },
        h('div', { 'data-ws-h': '' }, `${t('wsRecent')}${rows.length ? ` (${rows.length})` : ''}`),
        rows.length === 0
          ? h('div', { 'data-ws-muted': '' }, t('wsNoQueue'))
          : h('div', { 'data-ws-queue-list': '' }, ...rows.map(recordRow)))

      const section = (title, items) => h('div', { 'data-ws-queue-sec': '' },
        h('div', { 'data-ws-h': '' }, `${title}${items.length ? ` (${items.length})` : ''}`),
        items.length === 0
          ? h('div', { 'data-ws-muted': '' }, t('wsNoQueue'))
          : h('div', { 'data-ws-queue-list': '' }, ...items.map(row)))

      const done = jobs.filter((j) => ['completed', 'success', 'finished'].includes(String(j?.status ?? '').toLowerCase()))
      // 「最近完成」优先用索引里的生成记录：它们带产出文件（能出缩略图）与参数，
      // jobs 只用来补状态；索引没有的才退回 job 本身。
      const doneRows = React.useMemo(() => {
        const statusOf = new Map()
        for (const j of done) {
          const id = String(j?.id ?? j?.prompt_id ?? '')
          if (id) statusOf.set(id, String(j?.status ?? 'completed'))
        }
        const seen = new Set()
        const rows = []
        for (const rec of generated) {
          const id = String(rec?.promptId ?? '')
          if (!id || seen.has(id)) continue
          seen.add(id)
          rows.push({ kind: 'record', record: rec, status: statusOf.get(id) ?? 'completed' })
        }
        for (const j of done) {
          const id = String(j?.id ?? j?.prompt_id ?? '')
          if (!id || seen.has(id)) continue
          seen.add(id)
          rows.push({ kind: 'job', job: j, status: String(j?.status ?? 'completed') })
        }
        return rows
      }, [done, generated])

      return h('div', { 'data-ws-queue': '' },
        section(t('wsRunning'), running),
        section(t('wsPending'), pending),
        doneSection(doneRows))
    }

    // ── 模型页（会话视图「ComfyUI」页的第 4 个子页签）────────────────────────

    /** 模型页的数据路由 */
    const CATALOG_API = {
      snapshot: '/api/comfyui/model-catalog',
      refresh: '/api/comfyui/model-catalog/refresh',
      pairing: '/api/comfyui/model-catalog/pairing',
      defaultLora: '/api/comfyui/model-catalog/default-lora',
    }

    /** 左侧固定分类：id 与 i18n key（顺序即展示顺序） */
    const MC_CATEGORIES = [
      ['checkpoints', 'mcCatCheckpoints'],
      ['loras', 'mcCatLoras'],
      ['vae', 'mcCatVae'],
      ['embeddings', 'mcCatEmbeddings'],
      ['controlnet', 'mcCatControlnet'],
      ['text_encoders', 'mcCatTextEncoders'],
      ['clip_vision', 'mcCatClipVision'],
      ['upscale_models', 'mcCatUpscaleModels'],
      ['diffusion_models', 'mcCatDiffusionModels'],
      ['ipadapter', 'mcCatIpadapter'],
      ['style_models', 'mcCatStyleModels'],
      ['latent_upscale_models', 'mcCatLatentUpscaleModels'],
      ['audio_encoders', 'mcCatAudioEncoders'],
      ['diffusers', 'mcCatDiffusers'],
    ]

    function formatBytes(n) {
      if (!Number.isFinite(n) || n <= 0) return '—'
      if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`
      if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`
      return `${Math.max(1, Math.round(n / 1024))} KB`
    }

    function formatExt(name) {
      const i = String(name ?? '').lastIndexOf('.')
      return i >= 0 ? String(name).slice(i + 1).toUpperCase() : ''
    }

    function civitaiPageUrl(rec) {
      const modelId = rec?.modelId ?? rec?.versionId
      if (!modelId) return 'https://civitai.com/'
      return rec?.versionId
        ? `https://civitai.com/models/${modelId}?modelVersionId=${rec.versionId}`
        : `https://civitai.com/models/${modelId}`
    }

    /** 复制到剪贴板：优先 navigator.clipboard，失败退回 textarea + execCommand */
    async function copyToClipboard(text) {
      const value = String(text ?? '')
      try {
        if (globalThis.navigator?.clipboard?.writeText) {
          await globalThis.navigator.clipboard.writeText(value)
          return true
        }
      } catch { /* 走下面的兜底 */ }
      try {
        if (typeof document === 'undefined') return false
        const el = document.createElement('textarea')
        el.value = value
        el.setAttribute('readonly', '')
        el.style.position = 'fixed'
        el.style.opacity = '0'
        document.body.appendChild(el)
        el.select()
        const ok = document.execCommand('copy')
        el.remove()
        return Boolean(ok)
      } catch {
        return false
      }
    }

    /** 一个模型文件在详情里显示的「当前搭配」：用户手选优先，否则用架构规则自动配上的 */
    function pairingOf(file) {
      const auto = file?.pairing?.auto ?? {}
      const user = file?.pairing?.user
      return user
        ? { vae: user.vae ?? '', clip: user.clip ?? '', clipType: user.clipType ?? '' }
        : { vae: auto.vae ?? '', clip: auto.clip ?? '', clipType: auto.clipType ?? '' }
    }

    function modelStatusKey(status) {
      if (status === 'ready') return 'mcStatusReady'
      if (status === 'missing') return 'mcStatusMissing'
      if (status === 'error') return 'mcStatusError'
      return 'mcStatusPending'
    }

    /** 工作流里实际加载的生图模型（整合包优先，其次扩散模型） */
    function workflowBaseModel(graph) {
      if (!graph || typeof graph !== 'object') return ''
      let unet = ''
      for (const node of Object.values(graph)) {
        const inputs = node?.inputs
        if (!inputs || typeof inputs !== 'object') continue
        if (node.class_type === 'CheckpointLoaderSimple' && typeof inputs.ckpt_name === 'string' && inputs.ckpt_name.trim()) {
          return inputs.ckpt_name.trim()
        }
        if (node.class_type === 'UNETLoader' && typeof inputs.unet_name === 'string' && inputs.unet_name.trim()) {
          unet = inputs.unet_name.trim()
        }
      }
      return unet
    }

    /**
     * 模型页：左固定分类（带数量）｜中卡片网格（Civitai 封面 / 底模标签 / 名称 / 大小 / 格式）｜右详情抽屉。
     * 打开即拉一次快照（宿主同时把后台 SHA256 + Civitai 反查拉起来），enriching 期间每 1.5s 轮询一次。
     */
    function ModelCatalog({ t, form }) {
      const [snap, setSnap] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState('')
      const [category, setCategory] = React.useState('loras')
      const [search, setSearch] = React.useState('')
      const [sortBy, setSortBy] = React.useState('name')
      const [baseFilter, setBaseFilter] = React.useState('')
      const [selectedKey, setSelectedKey] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [msg, setMsg] = React.useState('')
      const [msgBad, setMsgBad] = React.useState(false)
      const [copyHint, setCopyHint] = React.useState('')
      // 详情里正在改的搭配：{ key, vae, clip, clipType }（只在选中模型上生效）
      const [pairDraft, setPairDraft] = React.useState(null)
      const alive = React.useRef(true)

      React.useEffect(() => () => { alive.current = false }, [])

      const load = React.useCallback(async () => {
        try {
          const res = await hostFetch(CATALOG_API.snapshot, { method: 'GET' })
          const data = await res.json().catch(() => null)
          if (!alive.current) return
          if (!data || data.ok !== true) {
            setError(data?.error ?? data?.reason ?? `HTTP ${res.status}`)
            setLoading(false)
            return
          }
          setError('')
          setSnap(data)
          setLoading(false)
        } catch (e) {
          if (!alive.current) return
          setError(String(e?.message ?? e))
          setLoading(false)
        }
      }, [])

      React.useEffect(() => { load() }, [load])

      // 后台还在补齐 → 轻量轮询，信息到了就刷到卡片上
      React.useEffect(() => {
        if (!snap?.enriching) return undefined
        const timer = setInterval(() => { if (alive.current) load() }, 1500)
        return () => clearInterval(timer)
      }, [snap?.enriching, load])

      const refresh = React.useCallback(async () => {
        if (busy) return
        setBusy('refresh')
        setMsg('')
        try {
          await hostFetch(CATALOG_API.refresh, { method: 'POST' })
          await load()
        } catch (e) {
          setMsgBad(true)
          setMsg(interp(t('mcLoadFailed'), { reason: String(e?.message ?? e) }))
        } finally {
          if (alive.current) setBusy('')
        }
      }, [busy, load, t])

      const files = Array.isArray(snap?.files) ? snap.files : []
      const counts = {}
      for (const c of (Array.isArray(snap?.categories) ? snap.categories : [])) counts[c.id] = c.count
      const baseSet = new Set()
      for (const f of files) {
        const base = f.civitai?.baseModel
        if (typeof base === 'string' && base.length > 0) baseSet.add(base)
      }
      const baseOptions = [...baseSet].sort((a, b) => a.localeCompare(b))
      const q = search.trim().toLowerCase()
      const matched = files.filter((f) => {
        if (f.folder !== category) return false
        if (q && !`${f.name} ${f.rel} ${f.civitai?.modelName ?? ''}`.toLowerCase().includes(q)) return false
        const base = f.civitai?.baseModel ?? ''
        if (baseFilter === '__none__') return base === ''
        if (baseFilter) return base === baseFilter
        return true
      })
      const sorted = [...matched].sort((a, b) => {
        if (sortBy === 'size') return (b.size ?? 0) - (a.size ?? 0) || a.name.localeCompare(b.name)
        if (sortBy === 'base') {
          const c = String(a.civitai?.baseModel ?? '').localeCompare(String(b.civitai?.baseModel ?? ''))
          return c !== 0 ? c : a.name.localeCompare(b.name)
        }
        return a.name.localeCompare(b.name, 'zh')
      })
      const selected = selectedKey ? files.find((f) => f.key === selectedKey) ?? null : null
      // 默认 LoRA 按勾选时间编号，列表角标与详情说明共用
      const defaultOrder = new Map(
        files.filter((f) => Number.isFinite(f.defaultLora))
          .sort((a, b) => a.defaultLora - b.defaultLora || a.key.localeCompare(b.key))
          .map((f, i) => [f.key, i + 1]),
      )

      const copy = async (text) => {
        const ok = await copyToClipboard(text)
        if (!alive.current) return
        setCopyHint(ok ? `✓ ${t('mcCopied')}` : t('mcCopyFailed'))
        setTimeout(() => { if (alive.current) setCopyHint('') }, 1800)
      }

      const savePairing = async (key, values) => {
        setBusy('pairing')
        setMsg('')
        try {
          const res = await hostFetch(CATALOG_API.pairing, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key, vae: values.vae, clip: values.clip, clipType: values.clipType }),
          })
          const data = await res.json().catch(() => null)
          if (!alive.current) return
          if (data?.ok) {
            setMsgBad(false)
            setMsg(t('mcPairSaved'))
            setPairDraft(null)
            await load()
          } else {
            setMsgBad(true)
            setMsg(interp(t('mcPairSaveFailed'), { reason: data?.reason ?? `HTTP ${res.status}` }))
          }
        } catch (e) {
          if (!alive.current) return
          setMsgBad(true)
          setMsg(interp(t('mcPairSaveFailed'), { reason: String(e?.message ?? e) }))
        } finally {
          if (alive.current) setBusy('')
        }
      }

      const applyPairing = async (values) => {
        if (!form || typeof form.mutate !== 'function') {
          setMsgBad(true)
          setMsg(interp(t('mcPairApplyFailed'), { reason: 'no config form' }))
          return
        }
        setBusy('apply')
        setMsg('')
        try {
          await form.mutate([
            { op: 'set', path: ['draw', 'vae'], value: values.vae },
            { op: 'set', path: ['draw', 'clip'], value: values.clip },
            { op: 'set', path: ['draw', 'clipType'], value: values.clipType },
          ])
          if (!alive.current) return
          setMsgBad(false)
          setMsg(t('mcPairApplied'))
          await load()
        } catch (e) {
          if (!alive.current) return
          setMsgBad(true)
          setMsg(interp(t('mcPairApplyFailed'), { reason: String(e?.message ?? e) }))
        } finally {
          if (alive.current) setBusy('')
        }
      }

      const toggleDefaultLora = async (file, enabled) => {
        setBusy('default')
        setMsg('')
        try {
          const res = await hostFetch(CATALOG_API.defaultLora, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key: file.key, enabled }),
          })
          const data = await res.json().catch(() => null)
          if (!alive.current) return
          if (data?.ok) {
            setMsgBad(false)
            setMsg('')
            await load()
          } else {
            setMsgBad(true)
            setMsg(interp(t('mcDefaultSaveFailed'), { reason: data?.reason ?? `HTTP ${res.status}` }))
          }
        } catch (e) {
          if (!alive.current) return
          setMsgBad(true)
          setMsg(interp(t('mcDefaultSaveFailed'), { reason: String(e?.message ?? e) }))
        } finally {
          if (alive.current) setBusy('')
        }
      }

      const effectiveOf = (file) => {
        if (pairDraft && pairDraft.key === file.key) return pairDraft
        return pairingOf(file)
      }

      const changePairing = (file, field, value) => {
        const current = effectiveOf(file)
        const next = {
          key: file.key,
          vae: current.vae ?? '',
          clip: current.clip ?? '',
          clipType: current.clipType ?? '',
          [field]: value,
        }
        setPairDraft(next)
        savePairing(file.key, next)
      }

      const kv = (label, value) => (
        value === '' || value === null || value === undefined
          ? null
          : h('div', { 'data-mc-kv': '' },
            h('span', { 'data-mc-k': '' }, label),
            h('span', { 'data-mc-v': '' }, String(value)))
      )

      const selectRow = (label, options, value, onChange) => {
        const opts = Array.isArray(options) ? options.filter((v) => typeof v === 'string' && v.length > 0) : []
        const list = value && !opts.includes(value) ? [value, ...opts] : opts
        return h('label', { 'data-mc-field': '' },
          h('span', { 'data-mc-field-label': '' }, label),
          h('select', {
            'data-comfy-select': '',
            'data-mc-select': '',
            value: value ?? '',
            onChange: (e) => onChange(e.target.value),
          },
            h('option', { value: '' }, t('mcPairPick')),
            ...list.map((v) => h('option', { key: v, value: v }, v))))
      }

      const renderPairing = (file) => {
        const kind = file.pairing?.kind ?? 'other'
        if (kind === 'checkpoint') {
          return h('div', { 'data-mc-sec': '', 'data-mc-pairing': '' },
            h('div', { 'data-mc-sec-title': '' }, t('mcPairing')),
            h('div', { 'data-ws-note': '' }, t('mcPairCheckpoint')))
        }
        if (kind !== 'diffusion') return null
        const p = file.pairing
        const eff = effectiveOf(file)
        const note = p.profiled
          ? interp(t('mcPairAutoNote'), { arch: p.architecture })
            + ((p.vaeTokens?.length || p.clipTokens?.length)
              ? ' · ' + interp(t('mcPairTokens'), { vae: (p.vaeTokens ?? []).join('/'), clip: (p.clipTokens ?? []).join('/') })
              : '')
          : interp(t(p.architecture && p.architecture !== 'unknown' ? 'mcPairUnprofiled' : 'mcPairUnknownArch'), { arch: p.architecture || 'unknown' })
        return h('div', { 'data-mc-sec': '', 'data-mc-pairing': '' },
          h('div', { 'data-mc-sec-title': '' }, t('mcPairing')),
          h('div', { 'data-ws-note': '' }, note),
          selectRow(t('mcPairVae'), snap?.options?.vae ?? [], eff.vae, (v) => changePairing(file, 'vae', v)),
          selectRow(t('mcPairClip'), snap?.options?.text_encoders ?? [], eff.clip, (v) => changePairing(file, 'clip', v)),
          selectRow(t('mcPairClipType'), snap?.options?.clipTypes ?? [], eff.clipType, (v) => changePairing(file, 'clipType', v)),
          h('div', { 'data-mc-detail-acts': '' },
            h('button', {
              'data-comfy-chip': '',
              type: 'button',
              disabled: busy === 'apply' || (!eff.vae && !eff.clip && !eff.clipType),
              onClick: () => applyPairing(eff),
            }, busy === 'apply' ? t('mcApplying') : t('mcPairApply'))))
      }

      const renderDetail = () => {
        if (!selected) {
          return h('aside', { 'data-mc-detail': '', 'data-mc-detail-empty': '' },
            h('div', { 'data-ws-muted': '' }, t('mcNoSelection')))
        }
        const f = selected
        const rec = f.civitai
        const loraTag = `<lora:${String(f.rel || f.name).replace(/\.[^.]+$/, '')}:1.0>`
        const triggers = Array.isArray(f.triggers) ? f.triggers : []
        return h('aside', { 'data-mc-detail': '' },
          h('div', { 'data-mc-detail-head': '' },
            h('div', { 'data-mc-detail-title': '' }, rec?.modelName || f.name),
            rec?.versionName ? h('div', { 'data-ws-note': '' }, rec.versionName) : null,
            h('div', { 'data-mc-detail-acts': '' },
              rec ? h('a', {
                'data-comfy-chip': '', href: civitaiPageUrl(rec), target: '_blank', rel: 'noreferrer',
              }, t('mcOpenCivitai')) : null,
              f.folder === 'loras' ? h('button', {
                'data-comfy-chip': '', type: 'button', onClick: () => copy(loraTag),
              }, t('mcCopyLora')) : null,
              triggers.length > 0 ? h('button', {
                'data-comfy-chip': '', type: 'button', onClick: () => copy(triggers.join(', ')),
              }, t('mcCopyTriggers')) : null,
              copyHint ? h('span', { 'data-mc-msg': '' }, copyHint) : null)),

          h('div', { 'data-mc-kvs': '' },
            kv(t('mcMetaType'), rec?.modelType ?? ''),
            kv(t('mcMetaBase'), rec?.baseModel ?? ''),
            kv(t('mcMetaVersion'), rec?.versionName ?? ''),
            kv(t('mcMetaSize'), formatBytes(f.size)),
            kv(t('mcMetaFormat'), formatExt(f.name)),
            kv(t('mcMetaFile'), f.rel),
            kv(t('mcMetaHash'), f.sha256 || ''),
            kv(t('mcStatusLabel'), t(modelStatusKey(f.status)))),

          renderPairing(f),

          f.folder === 'loras'
            ? h('div', { 'data-mc-sec': '', 'data-mc-default': '' },
                h('div', { 'data-mc-sec-title': '' }, t('mcDefaultLora')),
                h('label', { 'data-mc-default-row': '' },
                  h('input', {
                    type: 'checkbox',
                    'data-mc-default-check': '',
                    checked: Number.isFinite(f.defaultLora),
                    disabled: busy === 'default' || (!Number.isFinite(f.defaultLora) && !rec?.baseModel),
                    onChange: (e) => toggleDefaultLora(f, e.target.checked),
                  }),
                  h('span', null, rec?.baseModel
                    ? interp(t('mcDefaultLoraHint'), { base: rec.baseModel })
                    : t('mcDefaultLoraNoBase'))))
            : null,

          h('div', { 'data-mc-sec': '' },
            h('div', { 'data-mc-sec-title': '' }, t('mcTriggers')),
            triggers.length > 0
              ? triggers.map((word, i) => h('div', { key: `${i}:${word}`, 'data-mc-trigger': '' },
                h('span', { 'data-mc-trigger-text': '' }, word),
                h('button', {
                  'data-comfy-chip': '', type: 'button', onClick: () => copy(word),
                }, t('mcCopy'))))
              : h('div', { 'data-ws-muted': '' }, t('mcTriggersEmpty'))),

          rec?.images?.length
            ? h('div', { 'data-mc-sec': '' },
              h('div', { 'data-mc-sec-title': '' }, t('mcSamples')),
              h('div', { 'data-mc-samples': '' },
                ...rec.images.map((img) => h('a', {
                  key: img.url, 'data-mc-sample': '', href: img.url, target: '_blank', rel: 'noreferrer',
                }, h('img', { src: img.url, alt: '', loading: 'lazy' })))))
            : null,

          msg ? h('div', { 'data-mc-msg': '', 'data-bad': msgBad ? '' : undefined }, msg) : null)
      }

      if (loading && !snap) {
        return h('div', { 'data-ws-body': '' }, h('div', { 'data-comfy-msg': '' }, t('mcLoading')))
      }

      return h('div', { 'data-mc': '' },
        error ? h('div', { 'data-comfy-msg': '', 'data-bad': '' }, interp(t('mcLoadFailed'), { reason: error })) : null,
        snap && snap.online === false ? h('div', { 'data-ws-note': '' }, t('mcOffline')) : null,

        h('div', { 'data-mc-toolbar': '' },
          h('input', {
            'data-comfy-input': '', 'data-mc-search': '', type: 'search',
            placeholder: t('mcSearchPlaceholder'), value: search,
            onChange: (e) => setSearch(e.target.value),
          }),
          h('select', {
            'data-comfy-select': '', 'data-mc-sort': '', value: sortBy,
            onChange: (e) => setSortBy(e.target.value),
          },
            h('option', { value: 'name' }, t('mcSortName')),
            h('option', { value: 'size' }, t('mcSortSize')),
            h('option', { value: 'base' }, t('mcSortBase'))),
          h('select', {
            'data-comfy-select': '', 'data-mc-basefilter': '', value: baseFilter,
            onChange: (e) => setBaseFilter(e.target.value),
          },
            h('option', { value: '' }, t('mcFilterAllBase')),
            ...baseOptions.map((b) => h('option', { key: b, value: b }, b)),
            h('option', { value: '__none__' }, t('mcFilterUnknownBase'))),
          h('button', {
            'data-comfy-chip': '', type: 'button', disabled: Boolean(busy) || loading, onClick: refresh,
          }, busy === 'refresh' ? t('wsRefreshing') : t('wsRefresh')),
          snap?.progress
            ? h('span', { 'data-ws-note': '' }, interp(t('mcProgress'), {
              hashed: snap.progress.hashed ?? 0, fetched: snap.progress.fetched ?? 0, total: snap.progress.total ?? 0,
            }))
            : null,
          copyHint ? h('span', { 'data-mc-msg': '' }, copyHint) : null),

        msg && !selected ? h('div', { 'data-mc-msg': '', 'data-bad': msgBad ? '' : undefined }, msg) : null,

        h('div', { 'data-mc-body': '' },
          h('div', { 'data-mc-cats': '' },
            ...MC_CATEGORIES.map(([id, labelKey]) => h('button', {
              key: id, type: 'button', 'data-mc-cat': '',
              'data-on': category === id ? '' : undefined,
              onClick: () => { setCategory(id); setSelectedKey('') },
            },
              h('span', null, t(labelKey)),
              h('span', { 'data-mc-count': '' }, String(counts[id] ?? 0))))),
          h('div', { 'data-mc-main': '' },
            sorted.length === 0
              ? h('div', { 'data-ws-muted': '' }, t('mcEmptyCategory'))
              : h('div', { 'data-mc-grid': '' }, ...sorted.map((f) => {
                const rec = f.civitai
                const cover = rec?.images?.[0]?.url ?? ''
                const base = rec?.baseModel ?? ''
                return h('button', {
                  key: f.key, type: 'button', 'data-mc-card': '',
                  'data-on': selectedKey === f.key ? '' : undefined,
                  title: f.name,
                  onClick: () => { setSelectedKey(f.key); setMsg(''); setPairDraft(null) },
                },
                  h('div', { 'data-mc-cover': '' },
                    cover
                      ? h('img', { 'data-mc-cover-img': '', src: cover, alt: '', loading: 'lazy' })
                      : h('div', { 'data-mc-cover-ph': '' }, formatExt(f.name) || '?'),
                    base ? h('span', { 'data-mc-badge': '' }, base) : null,
                    defaultOrder.has(f.key)
                      ? h('span', { 'data-mc-default-badge': '' }, interp(t('mcDefaultBadge'), { order: defaultOrder.get(f.key) }))
                      : null),
                  h('div', { 'data-mc-card-body': '' },
                    h('div', { 'data-mc-name': '' }, f.name),
                    h('div', { 'data-mc-meta': '' },
                      h('span', null, formatBytes(f.size)),
                      formatExt(f.name) ? h('span', null, formatExt(f.name)) : null,
                      f.status !== 'ready' ? h('span', null, t(modelStatusKey(f.status))) : null)))
              }))),
          renderDetail()))
    }

    /**
     * 会话视图组件。conversation.view 的注册组件会收到注入的 props；
     * 这里只依赖 hostFetch（全局可用），不强依赖具体 props 形状。
     */
    function ComfyWorkspace({ t, form, sessionId }) {
      const [tab, setTab] = React.useState('workflow')
      const [snapshot, setSnapshot] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState('')
      const [selected, setSelected] = React.useState(null)
      const [lookup, setLookup] = React.useState({ loading: false, reason: '', source: '' })
      const [enlarged, setEnlarged] = React.useState(null)
      const [highlight, setHighlight] = React.useState(null)
      const [selectedNodeId, setSelectedNodeId] = React.useState('')
      const [stagedEdits, setStagedEdits] = React.useState({})
      // LoRA 草稿：只放本次新增的（不显示工作流里已有的）；提交时与已有 LoRA 合并落库
      const [loraDraft, setLoraDraft] = React.useState([])
      const [submitting, setSubmitting] = React.useState(false)
      const [submitMsg, setSubmitMsg] = React.useState('')
      const [deleteMsg, setDeleteMsg] = React.useState('')
      const [deleting, setDeleting] = React.useState(() => new Set())
      const [loraFit, setLoraFit] = React.useState({ model: '', fits: {}, loading: false })
      const alive = React.useRef(true)
      React.useEffect(() => () => { alive.current = false }, [])
      // 切换工作流时清掉图例高亮、节点选中和暂存修改；LoRA 草稿清空（只记本次新增）
      React.useEffect(() => {
        setHighlight(null)
        setSelectedNodeId('')
        setStagedEdits({})
        setLoraDraft([])
      }, [selected])

      // LoRA 下拉按「当前工作流的生图模型」过滤：只列适配的，与执行链同一套判定
      const fitBase = tab === 'workflow' && selected?.graph ? workflowBaseModel(selected.graph) : ''
      React.useEffect(() => {
        if (tab !== 'workflow' || !selected?.graph) return undefined
        let cancelled = false
        setLoraFit((prev) => ({ ...prev, loading: true }))
        hostFetch(WORKSPACE_API.loraFit, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: fitBase, sessionId: sessionId ?? '' }),
        }).then((res) => res.json()).then((data) => {
          if (cancelled || !alive.current) return
          setLoraFit({ model: data?.model ?? fitBase, fits: data?.fits ?? {}, loading: false })
        }).catch(() => {
          if (cancelled || !alive.current) return
          // 拿不到适配清单时不过滤，避免把 LoRA 下拉清空
          setLoraFit({ model: fitBase, fits: {}, loading: false })
        })
        return () => { cancelled = true }
      }, [tab, selected, fitBase, sessionId])

      const refresh = React.useCallback(async () => {
        setLoading(true)
        setError('')
        try {
          const res = await hostFetch(WORKSPACE_API.snapshot, { method: 'GET' })
          const data = await res.json()
          if (!alive.current) return
          if (!data?.ok) setError(data?.error ?? data?.reason ?? 'unknown')
          setSnapshot(data)
        } catch (e) {
          if (alive.current) setError(String(e?.message ?? e))
        } finally {
          if (alive.current) setLoading(false)
        }
      }, [])

      React.useEffect(() => { refresh() }, [refresh])

      // 队列页每 5s 轻量刷新一次：让运行中任务的「已用时」持续前进、完成后定格。
      React.useEffect(() => {
        if (tab !== 'queue') return undefined
        const timer = setInterval(() => { if (alive.current) refresh() }, 5000)
        return () => clearInterval(timer)
      }, [tab, refresh])

      // 默认选中最近一次生成记录的工作流
      React.useEffect(() => {
        if (selected || !snapshot?.generated?.length) return
        const first = snapshot.generated[0]
        if (first?.graph) {
          setSelected({ ...first, source: 'index' })
        } else {
          // 索引里没 graph（旧记录）→ 走反查
          hostFetch(`${WORKSPACE_API.workflow}?promptId=${encodeURIComponent(first.promptId)}`, { method: 'GET' })
            .then((r) => r.json())
            .then((data) => {
              if (alive.current && data?.ok) setSelected({ ...data, source: data.source })
            })
            .catch(() => {})
        }
      }, [snapshot, selected])

      const findWorkflow = React.useCallback(async ({ promptId, filename }) => {
        setLookup({ loading: true, reason: '', source: '' })
        setSubmitMsg('')
        try {
          const q = new URLSearchParams()
          if (promptId) q.set('promptId', promptId)
          if (filename) q.set('filename', filename)
          const res = await hostFetch(`${WORKSPACE_API.workflow}?${q.toString()}`, { method: 'GET' })
          const data = await res.json()
          if (!alive.current) return
          if (data?.ok) {
            setSelected({ ...data, source: data.source })
            setTab('workflow')
            setLookup({ loading: false, reason: '', source: data.source })
          } else {
            setLookup({ loading: false, reason: data?.reason ?? '查不到', source: '' })
          }
        } catch (e) {
          if (alive.current) setLookup({ loading: false, reason: String(e?.message ?? e), source: '' })
        }
      }, [])

      const stageEdit = React.useCallback((nodeId, edited) => {
        setStagedEdits((prev) => ({ ...prev, [nodeId]: edited }))
        setSubmitMsg('')
      }, [])

      const clearStaged = React.useCallback(() => {
        setStagedEdits({})
        setLoraDraft([])
        setSubmitMsg('')
      }, [])

      // 「一并提交」把节点 edits 与新增 LoRA 写进同一次 POST。
      // LoRA 列表只显示本次新增，提交时把工作流里已有的 LoRA 拼回去，
      // 否则 applyWorkflowParams → rebuildLoraChain 会把原有 LoRA 链删掉。
      const submitAll = React.useCallback(async () => {
        if (!selected?.graph || (!Object.keys(stagedEdits).length && !loraDraft.length)) return
        setSubmitting(true)
        setSubmitMsg('')
        try {
          const body = {
            graph: selected.graph,
            edits: Object.keys(stagedEdits).length ? stagedEdits : undefined,
            title: selected.title ?? '',
          }
          if (loraDraft.length) {
            body.params = { lora: normalizedLoraList([...loraListOf(selected.params), ...loraDraft]) }
          }
          const res = await hostFetch(WORKSPACE_API.submit, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          const data = await res.json()
          if (!alive.current) return
          if (data?.ok) {
            setSubmitMsg(interp(t('wsSubmitted'), { id: data.promptId }))
            setStagedEdits({})
            setLoraDraft([])
            refresh()
          } else {
            setSubmitMsg(data?.reason ?? '提交失败')
          }
        } catch (e) {
          if (alive.current) setSubmitMsg(String(e?.message ?? e))
        } finally {
          if (alive.current) setSubmitting(false)
        }
      }, [selected, stagedEdits, loraDraft, refresh, t])

      const deleteImage = React.useCallback(async (image) => {
        if (!image?.filename) return
        if (typeof globalThis.confirm === 'function' && !globalThis.confirm(t('wsDeleteConfirm'))) return
        const key = imageKey(image)
        setDeleting((prev) => new Set(prev).add(key))
        setDeleteMsg('')
        try {
          const res = await hostFetch(WORKSPACE_API.delete, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              filename: image.filename,
              subfolder: image.subfolder ?? '',
              type: image.type ?? 'output',
            }),
          })
          const data = await res.json()
          if (!alive.current) return
          if (data?.ok) {
            setDeleteMsg(interp(t('wsDeleted'), { name: image.filename }))
            setEnlarged(null)
            refresh()
          } else {
            setDeleteMsg(interp(t('wsDeleteFailed'), { reason: data?.reason ?? 'unknown' }))
          }
        } catch (e) {
          if (alive.current) setDeleteMsg(interp(t('wsDeleteFailed'), { reason: String(e?.message ?? e) }))
        } finally {
          if (alive.current) setDeleting((prev) => { const next = new Set(prev); next.delete(key); return next })
        }
      }, [refresh, t])

      const offline = snapshot && snapshot.online === false
      const allLoras = snapshot?.modelFolders?.loras ?? snapshot?.loras ?? []
      const hasFitData = Object.keys(loraFit.fits).length > 0
      const allowedLoras = Array.isArray(allLoras) && hasFitData
        ? allLoras.filter((name) => loraFit.fits[name]?.status !== 'unfit')
        : allLoras
      const fitNote = hasFitData && allowedLoras.length === 0 ? t('wsLoraFitNone') : ''
      return h('div', { 'data-comfy-workspace': '' },
        h('div', { 'data-ws-toolbar': '' },
          h('div', { 'data-ws-tabs': '' },
            ...[['workflow', 'wsWorkflow'], ['images', 'wsImages'], ['queue', 'wsQueue'], ['models', 'wsModels']].map(([key, label]) =>
              h('button', {
                key, 'data-comfy-chip': '', 'data-on': tab === key ? '' : undefined,
                type: 'button', onClick: () => setTab(key),
              }, t(label)))),
          tab === 'models' ? null : h('button', {
            'data-comfy-chip': '', type: 'button', disabled: loading,
            onClick: refresh,
          }, loading ? t('wsRefreshing') : t('wsRefresh'))),

        offline ? h('div', { 'data-comfy-msg': '', 'data-bad': '' }, interp(t('wsOffline'), { url: snapshot?.baseUrl ?? '' })) : null,
        error ? h('div', { 'data-comfy-msg': '', 'data-bad': '' }, interp(t('wsLoadFailed'), { reason: error })) : null,
        lookup.reason ? h('div', { 'data-comfy-msg': '', 'data-bad': '' }, interp(t('wsNoWorkflow'), { reason: lookup.reason })) : null,
        lookup.source ? h('div', { 'data-comfy-msg': '' }, t(lookup.source === 'index' ? 'wsSourceIndex' : 'wsSourceHistory')) : null,
        submitMsg ? h('div', { 'data-comfy-msg': '' }, submitMsg) : null,
        deleteMsg ? h('div', { 'data-comfy-msg': '' }, deleteMsg) : null,

        tab === 'workflow' ? h('div', { 'data-ws-body': '' },
          selected?.graph
            ? h('div', { 'data-ws-workflow': '' },
                h('div', { 'data-ws-left': '' },
                  h('div', { 'data-ws-graph-wrap': '' },
                    h('div', { 'data-ws-note': '' }, interp(t('wsNodeCount'), {
                      n: Object.keys(selected.graph).length,
                      m: buildGraphLayout(selected.graph).links.length,
                    })),
                    h('div', { 'data-ws-graph-scroll': '' }, h(GraphCanvas, {
                      graph: selected.graph, t, highlight, selectedNodeId, onSelectNode: setSelectedNodeId,
                    })),
                    h(GraphLegend, { graph: selected.graph, t, highlight, onHighlight: setHighlight })),
                  h('div', { 'data-ws-picker': '' },
                    (snapshot?.generated ?? []).length === 0
                      ? h('div', { 'data-ws-muted': '' }, t('wsPickEmpty'))
                      : h('div', { 'data-ws-pick-list': '' }, ...(snapshot?.generated ?? []).map((rec) => {
                        const params = rec?.params ?? {}
                        const promptText = String(params.prompt ?? '')
                        const thumb = Array.isArray(rec?.files) && rec.files.length ? rec.files[0] : null
                        const on = selected?.promptId === rec.promptId
                        return h('button', {
                          key: rec.promptId, type: 'button',
                          'data-ws-pick-row': '', 'data-on': on ? '' : undefined,
                          onClick: async () => {
                            if (rec.graph) { setSelected({ ...rec, source: 'index' }); return }
                            await findWorkflow({ promptId: rec.promptId })
                          },
                        },
                          thumb
                            ? h('img', { 'data-ws-pick-thumb': '', src: imageUrl(thumb), alt: '', loading: 'lazy' })
                            : h('span', { 'data-ws-pick-thumb': '', 'data-empty': '' }, '—'),
                          h('div', { 'data-ws-pick-main': '' },
                            h('div', { 'data-ws-pick-title': '' },
                              h('span', { 'data-ws-pick-id': '' }, String(rec.promptId).slice(0, 8)),
                              params.width && params.height
                                ? h('span', { 'data-ws-queue-tag': '' }, `${params.width}×${params.height}`) : null,
                              params.steps ? h('span', { 'data-ws-queue-tag': '' }, `${t('wsSteps')} ${params.steps}`) : null),
                            h('div', { 'data-ws-pick-prompt': '', title: promptText },
                              promptText ? promptText.slice(0, 140) : t('wsQNoPrompt'))))
                      })))),
                h(NodeEditor, {
                  record: selected, selectedNodeId, t,
                  stagedEdits, onStage: stageEdit, onClearStaged: clearStaged, onSubmitAll: submitAll, submitting,
                  // LoRA 编辑器只显示本次新增；增删走 params → rebuildLoraChain
                  loras: allowedLoras,
                  loraList: loraDraft,
                  onLoraChange: setLoraDraft,
                  fitNote: fitNote,
                  fitLoading: loraFit.loading,
                  sources: {
                    samplers: snapshot?.samplers?.length ? snapshot.samplers : FALLBACK_SAMPLERS,
                    schedulers: snapshot?.schedulers?.length ? snapshot.schedulers : FALLBACK_SCHEDULERS,
                    clipTypes: snapshot?.clipTypes,
                    checkpoints: snapshot?.modelFolders?.checkpoints,
                    diffusion_models: snapshot?.modelFolders?.diffusion_models,
                    vae: snapshot?.modelFolders?.vae,
                    text_encoders: snapshot?.modelFolders?.text_encoders,
                    loras: allowedLoras,
                  },
                }))
            : h('div', { 'data-comfy-msg': '' }, t('wsSelectWorkflow')))
          : null,

        tab === 'images' ? h('div', { 'data-ws-body': '' },
          h('div', { 'data-ws-note': '' }, t('wsClickImage')),
          h(ImageGallery, { generated: snapshot?.generated, t, onFind: findWorkflow, onEnlarge: setEnlarged, onDelete: deleteImage, deleting }))
          : null,

        tab === 'queue' ? h('div', { 'data-ws-body': '' }, h(QueuePanel, {
          snapshot, t, onEnlarge: setEnlarged, onDelete: deleteImage, deleting,
          onOpen: ({ promptId, filename }) => {
            if (promptId) findWorkflow({ promptId })
            else if (filename) findWorkflow({ filename })
            else setTab('workflow')
          },
        })) : null,

        // 模型页：本机模型目录 + Civitai 补齐 + 搭配。自己管数据与「刷新」按钮。
        tab === 'models' ? h('div', { 'data-ws-body': '' }, h(ModelCatalog, { t, form })) : null,

        h(Lightbox, { image: enlarged, t, onClose: () => setEnlarged(null), onFind: findWorkflow, onDelete: deleteImage, deleting })
      )
    }

    function installStyle() {
      if (typeof document === 'undefined') return () => {}
      const tagId = 'dsh-comfyui-link/settings'
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) !== null) return () => {}
      const style = document.createElement('style')
      style.dataset.plugin = 'dsh-comfyui-link'
      style.dataset.pluginCss = tagId
      style.textContent = CSS
      document.head.appendChild(style)
      return () => style.remove()
    }

    const inject = ['slots', 'locale', 'configForms']

    /** agent-preset-registry 的设置命名空间（出厂常量，读默认预设用） */
    const PRESET_NS = 'agent-preset-registry'

    /**
     * 读出「默认预设」的 id：新建会话还没记录 agentPreset 投影时用它兜底判断。
     * 空串 = 读不到（那就干脆不显示绘图控件，宁可不显示也别在别的模式里乱塞）。
     */
    function defaultPresetReader(ctx) {
      return async () => {
        const form = ctx.configForms.get(PRESET_NS)
        if (!form) return ''
        const snap = form.getSnapshot()
        const value = snap?.value || {}
        const id = typeof value.selectedDefault === 'string' && value.selectedDefault !== ''
          ? value.selectedDefault
          : (typeof value.default === 'string' ? value.default : '')
        return id
      }
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, LOCALES), 'comfyui: settings dictionaries')
      ctx.effect(() => installStyle(), 'comfyui: settings styles')

      const form = ctx.configForms.get('comfyui')
      const defaultPresetOf = defaultPresetReader(ctx)

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'comfyui',
        order: 40,
        label: () => t('nav'),
        locale: NS,
      }, () => h(Panel, { form, t })))

      // 输入框左侧：生图模型 + LoRA 开关 —— 只在「绘图模式」的会话里渲染。
      // inject(sessionId) 把会话 id 与 configForms 句柄透给组件；组件再用标准 prop
      // useSessions 读 agentPreset 投影，preset !== 'draw' 时直接不渲染。
      ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
        name: 'conversation.input.left',
        id: 'comfyui-draw',
        order: 60,
        label: () => t('drawBar'),
        locale: NS,
        inject: (sessionId) => ({ sessionId, form, defaultPresetOf }),
      }, DrawBar))

      // 会话视图顶部切换：「ComfyUI」页 —— 节点图 / 产出图 / 队列 / 图→工作流反查。
      // 视图 label 由 conversation.view 的注册项生成；数据源走宿主只读/提交路由。
      ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view',
        id: 'comfyui-workspace',
        order: 60,
        label: () => t('viewTab'),
        locale: NS,
        inject: (sessionId) => ({ t, form, sessionId }),
      }, ComfyWorkspace))
    }

    return { inject, apply }
  },
})
