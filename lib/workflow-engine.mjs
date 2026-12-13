/**
 * lib/workflow-engine.mjs —— 智能工作流引擎（Workflow Engine）
 * ============================================================================
 * 职责（纯逻辑，零网络）：
 *   1. 识别绘图任务类型（文生图 / 图生图 / 局部重绘 / 放大 / 参考图编辑）；
 *   2. 分析已有工作流的节点结构与功能（复用 inspector 的解析/诊断）；
 *   3. 根据模型、节点、输入输出、依赖匹配工作流（结合 comfy_learn recall 的候选）；
 *   4. 提供多个候选工作流及推荐理由；
 *   5. 工作流兼容性预检查（节点/连线/参数校验，**绝不改图**）；
 *   6. 工作流保守修复（仅对明确可逆的窄修复：补输出节点 / 补 scheduler 默认 / 移除断链）。
 *
 * 关键约束：修复**不做节点类型改写、不改连线语义、不猜参数**，复杂/未知问题只给建议。
 * ============================================================================
 */
import { ComfyError } from './comfy.mjs'
import {
  CATEGORY,
  buildEdges,
  classifyNode,
  inspectWorkflow,
} from './inspector.mjs'

/** 任务类型识别：关键词 → 类型（确定性，不调 LLM）。 */
const TASK_KEYWORDS = [
  { type: 'inpaint', label: '局部重绘 / 蒙版修复', words: ['局部重绘', '局部遮罩', '遮罩', '蒙版', 'inpaint', 'mask', '局部修复'] },
  { type: 'img2img', label: '图生图 / 改图（复用工作流改提示词重新生图）', words: ['图生图', 'img2img', '重绘', '参考底图', '基于这张', '改图', '改成', '换成', '换', '去水印', '去遮挡', '去物体', '抹除', '修复'] },
  { type: 'reference_edit', label: '参考图指令编辑', words: ['参考图编辑', 'instruction edit', '按指令改', 'reference edit'] },
  { type: 'upscale', label: '放大 / 超分', words: ['放大', '超分', '高清', '提高分辨率', 'upscale', '4x'] },
  { type: 'txt2img', label: '文生图', words: ['文生图', '生图', '画一张', '生成', 'txt2img', 't2i', 'text to image'] },
  { type: 'controlnet', label: '条件控制（姿态/线稿/深度）', words: ['姿态', '线稿', '深度', 'controlnet', 'pose', 'canny', 'openpose', '控制'] },
]

/**
 * 识别任务类型。
 * @param {string} task 自然语言描述
 * @returns {{types:string[], primary:string, confidence:'high'|'medium'|'low'}}
 */
export function classifyTask(task) {
  const q = String(task ?? '').toLowerCase().trim()
  const hits = []
  for (const t of TASK_KEYWORDS) {
    if (t.words.some((w) => q.includes(w.toLowerCase()))) hits.push(t)
  }
  if (hits.length === 0) {
    return { types: ['txt2img'], primary: 'txt2img', confidence: 'low' }
  }
  // 命中多个时按「更具体优先」：inpaint/reference_edit > controlnet > img2img > upscale > txt2img
  const priority = ['inpaint', 'reference_edit', 'controlnet', 'img2img', 'upscale', 'txt2img']
  const primary = priority.find((p) => hits.some((h) => h.type === p)) ?? hits[0].type
  const confidence = hits.length === 1 ? 'high' : 'medium'
  return { types: hits.map((h) => h.type), primary, confidence }
}

/**
 * 分析一份工作流的功能画像（供推荐/校验用，复用 inspector）。
 * @param {object} graph API 格式图
 * @returns {{inspection:object, categories:string[], hasOutput:boolean, hasSampler:boolean, models:string[], loras:string[]}}
 */
export function profileWorkflow(graph) {
  const inspection = inspectWorkflow(graph)
  const categories = new Set()
  const models = new Set()
  const loras = new Set()
  let hasOutput = false
  let hasSampler = false
  for (const [id, node] of Object.entries(graph)) {
    const cat = classifyNode(node.class_type)
    categories.add(cat)
    if (cat === CATEGORY.OUTPUT) hasOutput = true
    if (cat === CATEGORY.SAMPLER) hasSampler = true
    if (cat === CATEGORY.LOADER_UNET && typeof node.inputs?.unet_name === 'string') models.add(node.inputs.unet_name)
    if (cat === CATEGORY.CHECKPOINT && typeof node.inputs?.ckpt_name === 'string') models.add(node.inputs.ckpt_name)
    if (cat === CATEGORY.LORA && typeof node.inputs?.lora_name === 'string') loras.add(node.inputs.lora_name)
  }
  return {
    inspection,
    categories: [...categories],
    hasOutput,
    hasSampler,
    models: [...models],
    loras: [...loras],
  }
}

/**
 * 把一条诊断的严重级别（severity / 兼容旧 level）映射为 issue 的 level。
 * 纯函数，便于独立测试 error/warning/info/未知值四种口径。
 * @param {object} d 诊断对象（inspector / format-adapter / 第三方）
 * @returns {'error'|'warn'|null} null 表示不进 issues（info 及未知级别）
 */
export function severityToIssueLevel(d) {
  if (!d || typeof d !== 'object') return null
  const raw = (typeof d.severity === 'string' && d.severity !== '')
    ? d.severity
    : (typeof d.level === 'string' ? d.level : '')
  const severity = raw.toLowerCase()
  if (severity === 'error') return 'error'
  if (severity === 'warning' || severity === 'warn') return 'warn'
  // info 及其它未知级别：不进 issues，绝不误判为 error
  return null
}

/**
 * 对候选工作流做兼容性预检（只读，绝不改图）。
 * @param {object} graph API 格式图
 * @param {object} deps 依赖检查结果（model-manager.checkDependencies 的返回）
 * @returns {{ok:boolean, issues:[{kind,level,message}], diagnostics:object[]}}
 */
export function validateWorkflow(graph, deps = null) {
  const profile = profileWorkflow(graph)
  const issues = []
  const diagnostics = profile.inspection.diagnostics ?? []

  if (!profile.hasOutput) {
    issues.push({ kind: 'output', level: 'error', message: '工作流没有输出节点（SaveImage / PreviewImage），跑完也拿不到图' })
  }
  if (!profile.hasSampler) {
    issues.push({ kind: 'sampler', level: 'warn', message: '工作流没有采样器节点（KSampler），可能不是一张出图工作流' })
  }
  // 诊断严重级别统一走 severityToIssueLevel（优先 severity，兼容旧 level）。
  // 旧代码直接读 d.level，导致 inspector/format-adapter 的诊断全部被丢弃、不影响 ok。
  for (const d of diagnostics) {
    const level = severityToIssueLevel(d)
    if (level === null) continue
    issues.push({ kind: 'diagnostic', level, message: d.message ?? String(d) })
  }
  if (deps) {
    for (const i of deps.issues ?? []) issues.push({ kind: i.kind, level: i.level, message: i.message })
  }

  const hasError = issues.some((i) => i.level === 'error')
  return { ok: !hasError, issues, diagnostics }
}

/**
 * 工作流保守修复：只做三类**明确可逆**的窄修复，其余只给建议。
 *   · 补 SaveImage 输出节点（graph 里没有 output 节点时追加，不碰已有节点/连线）；
 *   · 补齐 KSampler 缺失的 scheduler 默认值（仅当该键缺失且 KSampler 需要）；
 *   · 移除「引用不存在节点」的断链（把该输入值置空，保留其余）。
 *
 * 不做：节点类型改写、连线重排、猜模型/提示词、删除未知节点。
 * @param {object} graph API 格式图
 * @param {object[]} [diagnostics] inspector 的诊断（缺省内部重算）
 * @returns {{graph:object, changes:string[], suggestions:string[], repaired:boolean}}
 */
export function repairWorkflow(graph, diagnostics = null) {
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) {
    throw new ComfyError('graph 必须是 API 格式对象', { code: 'GRAPH' })
  }
  // 深拷贝（null-prototype 表），绝不改调用方对象
  const out = Object.create(null)
  for (const [id, node] of Object.entries(graph)) {
    out[id] = { ...node, inputs: { ...(node.inputs ?? {}) } }
  }

  const changes = []
  const suggestions = []

  const profile = profileWorkflow(out)
  const edgesResult = buildEdges(out)

  // 1. 补输出节点
  if (!profile.hasOutput) {
    let nextId = 1
    while (Object.prototype.hasOwnProperty.call(out, String(nextId))) nextId += 1
    const lastNodeId = String(nextId - 1)
    // 优先接到 VAEDecode 的输出（0 号是 IMAGE）；找不到 VAEDecode 就接到第一个非输入节点。
    let srcId = null
    let srcSlot = 0
    for (const [id, node] of Object.entries(out)) {
      if (classifyNode(node.class_type) === CATEGORY.VAE_DECODE) { srcId = id; break }
    }
    if (!srcId) {
      for (const [id, node] of Object.entries(out)) {
        if (classifyNode(node.class_type) === CATEGORY.SAMPLER) { srcId = id; break }
      }
    }
    if (srcId) {
      out[String(nextId)] = {
        class_type: 'SaveImage',
        inputs: { images: [srcId, srcSlot], filename_prefix: 'dsh/repair' },
      }
      changes.push(`补了一个 SaveImage 输出节点 ${nextId}（接自 ${srcId}）`)
    } else {
      suggestions.push('没有输出节点，但也没找到可接入的 VAEDecode/KSampler，请手动补 SaveImage')
    }
  }

  // 2. 补齐 KSampler 缺失的 scheduler（ComfyUI 对缺失 scheduler 会直接报错）
  for (const [id, node] of Object.entries(out)) {
    if (classifyNode(node.class_type) !== CATEGORY.SAMPLER) continue
    if (!node.inputs || typeof node.inputs !== 'object') continue
    if (!Object.prototype.hasOwnProperty.call(node.inputs, 'scheduler') || node.inputs.scheduler == null || node.inputs.scheduler === '') {
      node.inputs.scheduler = 'normal'
      changes.push(`给 ${id}(${node.class_type}) 补了 scheduler=normal`)
    }
  }

  // 3. 移除断链（引用不存在节点）—— 用 buildEdges 的 dangling 数组（含 to/toSlot）
  const dangling = edgesResult.dangling ?? []
  for (const d of dangling) {
    const to = d.to
    const toSlot = d.toSlot
    const node = out[to]
    if (node && node.inputs && Object.prototype.hasOwnProperty.call(node.inputs, toSlot)) {
      // 必须真正删除键，不能赋 undefined：undefined 无法无损序列化为 JSON，
      // 宿主会把含 undefined 的工具返回值判为 "value is not lossless JSON"。
      delete node.inputs[toSlot]
      changes.push(`移除了 ${to}.${toSlot} 指向不存在节点的断链`)
    }
  }

  // 复杂/未知诊断只给建议，不改。
  // 直接用诊断自带的 message：它包含完整的节点/槽位/期望类型信息，且不会拼出不存在的
  // 字段（此前用 d.toSlot 拼文案，而 TYPE_MISMATCH 诊断里该字段叫 slot / 在 message 里，
  // 结果拼出 "5.undefined"，让返回文本出现 undefined 字面量）。
  for (const d of (diagnostics ?? edgesResult.diagnostics)) {
    if (d?.code === 'TYPE_MISMATCH') {
      suggestions.push(`${d.message ?? '连线类型不匹配'}，请人工确认`)
    }
    if (d?.code === 'MISSING_REQUIRED_INPUT') {
      suggestions.push(`${d.message ?? `节点 ${d.node} 缺必需输入`}，请人工补上`)
    }
  }

  return { graph: out, changes, suggestions, repaired: changes.length > 0 }
}
