/**
 * lib/default-lora.mjs —— 默认 LoRA 的匹配、强度解析与 graph/edit 注入
 * ============================================================================
 * 默认 LoRA 是用户为某个「底模」勾选的、每次用适配该底模的生图模型生图时
 * 自动挂载的 LoRA。本模块只放纯逻辑（零 I/O）：
 *   · strengthFromLoraDoc —— 从提示词文档的「推荐权重 / 默认…」行取强度；
 *   · defaultLoraKeysForBase —— 按勾选时间排序、按底模原文相等筛选；
 *   · injectLorasIntoGraph —— 在用户给的工作流 MODEL 链路串 LoraLoaderModelOnly。
 * ============================================================================
 */

export const DEFAULT_LORA_STRENGTH_FALLBACK = 0.8

const SAMPLER_TYPES = new Set(['KSampler', 'KSamplerAdvanced', 'SamplerCustom'])
const RECOMMEND_LINE = /(推荐权重|推荐强度|默认权重|默认强度|权重|强度|默认|default|lora[-_ ]?scale)/i
const LABEL = '(?:推荐权重|推荐强度|默认权重|默认强度|权重|强度|lora[-_ ]?scale)'
const DEFAULT_VALUE = /(?:默认|default)[^0-9\n]{0,10}(\d+(?:\.\d+)?)/i
const LABELED_RANGE = new RegExp(`${LABEL}\\s*[:：]?\\s*(\\d+(?:\\.\\d+)?)\\s*[-~～—至]\\s*(\\d+(?:\\.\\d+)?)`, 'i')
const LABELED_VALUE = new RegExp(`${LABEL}\\s*[:：]?\\s*(\\d+(?:\\.\\d+)?)`, 'i')
const RANGE = /(\d+(?:\.\d+)?)\s*[-~～—至]\s*(\d+(?:\.\d+)?)/
const NUM = /(?<![0-9A-Za-z_./-])(\d+(?:\.\d+)?)(?![0-9A-Za-z_./-])/

function clampStrength(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.min(2, Math.max(0.01, Math.round(n * 100) / 100))
}

/**
 * 从提示词文档原文解析作者推荐强度；解析不到返回 null（由调用方回退 lora_strength）。
 * 只认写明「推荐权重 / 推荐强度 / 默认…」的行，不猜散文或版本号里的数字。
 * 括号里的「默认 X」优先；区间取中值；否则取该行第一个合法数字。
 */
export function strengthFromLoraDoc(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null
  const lines = raw.split(/\r?\n/).slice(0, 400)
  for (const line of lines) {
    if (line.length > 300 || !RECOMMEND_LINE.test(line)) continue
    const explicit = line.match(DEFAULT_VALUE)
    if (explicit) {
      const s = clampStrength(explicit[1])
      if (s !== null) return s
    }
    const labeledRange = line.match(LABELED_RANGE)
    if (labeledRange) {
      const s = clampStrength((Number(labeledRange[1]) + Number(labeledRange[2])) / 2)
      if (s !== null) return s
    }
    const labeled = line.match(LABELED_VALUE)
    if (labeled) {
      const s = clampStrength(labeled[1])
      if (s !== null) return s
    }
    const range = line.match(RANGE)
    if (range) {
      const s = clampStrength((Number(range[1]) + Number(range[2])) / 2)
      if (s !== null) return s
    }
    const num = line.match(NUM)
    if (num) {
      const s = clampStrength(num[1])
      if (s !== null) return s
    }
  }
  return null
}

/**
 * 按勾选时间先后返回指定底模的默认 LoRA key 列表。
 * @param {string} baseModel 当前生图模型的 Civitai baseModel
 * @param {Record<string, number>} defaultLoras key('loras/<rel>') → 勾选时间戳
 * @param {(key:string)=>string} baseModelOf 查某个 LoRA key 的 Civitai baseModel
 */
export function defaultLoraKeysForBase(baseModel, defaultLoras, baseModelOf) {
  const base = typeof baseModel === 'string' ? baseModel.trim().toLowerCase() : ''
  if (!base || !defaultLoras || typeof defaultLoras !== 'object' || typeof baseModelOf !== 'function') return []
  return Object.entries(defaultLoras)
    .filter(([key, enabledAt]) => typeof key === 'string' && key.startsWith('loras/')
      && Number.isFinite(enabledAt) && typeof baseModelOf(key) === 'string'
      && baseModelOf(key).trim().toLowerCase() === base)
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .map(([key]) => key)
}

/**
 * 往用户提供的 API 格式工作流注入默认 LoRA：只在喂给采样器的 MODEL 链路串
 * LoraLoaderModelOnly，不动 CLIP 连线。找不到唯一注入点时跳过并说明，不硬插。
 * @param {object} graph API 格式工作流（原地修改）
 * @param {Array<{name:string, strength:number}>} chain
 * @returns {{ok:boolean, inserted:number, reason:string}}
 */
export function injectLorasIntoGraph(graph, chain = []) {
  const items = (Array.isArray(chain) ? chain : [])
    .filter((item) => item && typeof item.name === 'string' && item.name.trim().length > 0)
  if (items.length === 0) return { ok: true, inserted: 0, reason: '' }
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) {
    return { ok: false, inserted: 0, reason: '工作流不是合法 API 图' }
  }
  const samplers = []
  for (const [id, node] of Object.entries(graph)) {
    if (SAMPLER_TYPES.has(node?.class_type) && node?.inputs && typeof node.inputs === 'object') {
      samplers.push([id, node])
    }
  }
  if (samplers.length === 0) return { ok: false, inserted: 0, reason: '工作流里找不到采样器 MODEL 入口' }
  const refs = new Set()
  for (const [, node] of samplers) {
    const ref = node.inputs.model
    if (!Array.isArray(ref) || typeof ref[0] !== 'string' || !graph[ref[0]]) {
      return { ok: false, inserted: 0, reason: '采样器 MODEL 入口不是可接的连线' }
    }
    refs.add(`${ref[0]}:${ref[1]}`)
  }
  if (refs.size !== 1) {
    return { ok: false, inserted: 0, reason: '工作流有多个不同的采样器 MODEL 入口，不替你猜插在哪条链上' }
  }
  let prev = samplers[0][1].inputs.model.slice()
  let nextId = 1
  for (const key of Object.keys(graph)) {
    const n = Number(key)
    if (Number.isInteger(n) && n >= nextId) nextId = n + 1
  }
  for (const item of items) {
    const id = String(nextId++)
    graph[id] = {
      class_type: 'LoraLoaderModelOnly',
      inputs: {
        model: prev,
        lora_name: item.name,
        strength_model: Number.isFinite(Number(item.strength)) ? Number(item.strength) : DEFAULT_LORA_STRENGTH_FALLBACK,
      },
      _meta: { title: '默认 LoRA' },
    }
    prev = [id, 0]
  }
  for (const [, node] of samplers) node.inputs.model = prev.slice()
  return { ok: true, inserted: items.length, reason: '' }
}
