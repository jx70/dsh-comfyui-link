/**
 * lib/model-engine/runtime-normalizer.mjs —— 运行时数据规范化（纯函数）
 * ============================================================================
 * 职责：把 ComfyUI 原始 /object_info 与 /models/{folder} 返回，规范化成
 *   稳定、可 JSON 序列化、保留关键信息的结构。
 *
 * 立场：
 *   · 不丢枚举、默认值、类型、输出类型（与旧 slimObjectInfo 不同）。
 *   · 无法识别的节点结构 → 记 warning，不静默构造错误定义。
 *   · 模型列表规范化时保留「成功空列表」与「请求失败」的区别，绝不混同。
 * ============================================================================
 */
import { FETCH_STATUS } from './runtime-types.mjs'

const MAX_DEPTH = 16
const MAX_ITEMS = 5000
const MAX_STR = 2048

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}
function safeStr(v, fallback = '') {
  return typeof v === 'string' ? v.slice(0, MAX_STR) : fallback
}
function safeNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/**
 * 规范化一个输入定义项。ComfyUI 的 required/optional 项形如：
 *   [type, meta]  其中 type 是字符串或枚举数组，meta 是 {default, min, max, ...}
 * @returns {{type:string|null, enumValues:any[], default:any, meta:object, rawType:string}}
 */
export function normalizeInputSpec(raw) {
  if (Array.isArray(raw)) {
    const [typeRaw, metaRaw] = raw
    let type = null
    let enumValues = []
    if (Array.isArray(typeRaw)) {
      enumValues = typeRaw.filter((x) => typeof x === 'string' || typeof x === 'number').slice(0, MAX_ITEMS)
      type = 'enum'
    } else if (typeof typeRaw === 'string') {
      type = typeRaw
    }
    const meta = {}
    if (isPlainObject(metaRaw)) {
      if ('default' in metaRaw) meta.default = normalizeScalar(metaRaw.default)
      if (safeNumber(metaRaw.min) !== null) meta.min = metaRaw.min
      if (safeNumber(metaRaw.max) !== null) meta.max = metaRaw.max
      if (safeNumber(metaRaw.step) !== null) meta.step = metaRaw.step
      if (typeof metaRaw.tooltip === 'string') meta.tooltip = safeStr(metaRaw.tooltip)
    }
    return {
      type,
      enumValues,
      default: 'default' in meta ? meta.default : null,
      meta,
      rawType: Array.isArray(typeRaw) ? 'enum-array' : (typeof typeRaw === 'string' ? 'string' : 'unknown'),
    }
  }
  if (typeof raw === 'string') {
    return { type: raw, enumValues: [], default: null, meta: {}, rawType: 'string' }
  }
  return { type: null, enumValues: [], default: null, meta: {}, rawType: 'unknown' }
}

function normalizeScalar(v, depth = 0) {
  if (depth > MAX_DEPTH) return null
  if (v === null || typeof v === 'boolean') return v
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string') return safeStr(v)
  if (Array.isArray(v)) return v.slice(0, MAX_ITEMS).map((x) => normalizeScalar(x, depth + 1))
  if (isPlainObject(v)) {
    const out = {}
    for (const [k, val] of Object.entries(v).slice(0, MAX_ITEMS)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
      out[k] = normalizeScalar(val, depth + 1)
    }
    return out
  }
  return null
}

/**
 * 规范化一个节点的完整定义。
 * @returns {{classType:string, displayName:string, category:string, description:string,
 *   required:object, optional:object, outputTypes:string[], outputNames:string[],
 *   inputOrder:{required:string[],optional:string[]}, parsed:boolean}}
 */
export function normalizeNodeDefinition(classType, raw) {
  const name = safeStr(classType)
  if (!isPlainObject(raw)) {
    return {
      classType: name, displayName: '', category: '', description: '',
      required: {}, optional: {}, outputTypes: [], outputNames: [],
      inputOrder: { required: [], optional: [] }, parsed: false,
    }
  }
  const input = isPlainObject(raw.input) ? raw.input : {}
  const normalizeGroup = (group) => {
    const out = {}
    const src = isPlainObject(input[group]) ? input[group] : {}
    for (const [key, spec] of Object.entries(src).slice(0, MAX_ITEMS)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
      out[safeStr(key)] = normalizeInputSpec(spec)
    }
    return out
  }
  const required = normalizeGroup('required')
  const optional = normalizeGroup('optional')
  // input_order 保留 ComfyUI 声明的参数顺序
  const order = isPlainObject(raw.input_order) ? raw.input_order : {}
  return {
    classType: name,
    displayName: safeStr(raw.display_name),
    category: safeStr(raw.category),
    description: safeStr(raw.description),
    required,
    optional,
    outputTypes: Array.isArray(raw.output) ? raw.output.filter((x) => typeof x === 'string').slice(0, MAX_ITEMS) : [],
    outputNames: Array.isArray(raw.output_name) ? raw.output_name.filter((x) => typeof x === 'string').slice(0, MAX_ITEMS) : [],
    inputOrder: {
      required: Array.isArray(order.required) ? order.required.filter((x) => typeof x === 'string').slice(0, MAX_ITEMS) : Object.keys(required),
      optional: Array.isArray(order.optional) ? order.optional.filter((x) => typeof x === 'string').slice(0, MAX_ITEMS) : Object.keys(optional),
    },
    parsed: true,
  }
}

/**
 * 规范化整个 /object_info 响应。
 * @returns {{definitions:object, available:string[], warnings:string[], unknownStructures:string[]}}
 */
export function normalizeObjectInfo(raw) {
  const warnings = []
  const unknownStructures = []
  const definitions = {}
  if (!isPlainObject(raw)) {
    warnings.push('/object_info 返回顶层不是对象，节点定义不可用')
    return { definitions, available: [], warnings, unknownStructures }
  }
  const entries = Object.entries(raw)
  if (entries.length === 0) {
    warnings.push('/object_info 返回空对象（没有节点定义）')
  }
  for (const [classType, nodeRaw] of entries) {
    if (!classType || classType === '__proto__' || classType === 'constructor' || classType === 'prototype') continue
    if (!isPlainObject(nodeRaw)) {
      unknownStructures.push(classType)
      continue
    }
    const def = normalizeNodeDefinition(classType, nodeRaw)
    if (def.parsed) definitions[classType] = def
    else unknownStructures.push(classType)
  }
  if (unknownStructures.length > 0) {
    warnings.push(`${unknownStructures.length} 个节点定义结构无法识别，已跳过：${unknownStructures.slice(0, 5).join('、')}`)
  }
  return { definitions, available: Object.keys(definitions), warnings, unknownStructures }
}

/**
 * 规范化一个 /models/{folder} 的返回。
 * fetchOutcome: {ok:true, list:string[]} | {ok:false, error:string, status?:number}
 * @returns {{status:string, files:string[], error:string|null, duplicates:string[]}}
 */
export function normalizeModelList(fetchOutcome) {
  if (!fetchOutcome || fetchOutcome.ok !== true) {
    const status = fetchOutcome?.status === 404 || fetchOutcome?.status === 400
      ? FETCH_STATUS.UNSUPPORTED : FETCH_STATUS.FAILED
    return {
      status,
      files: [],
      error: safeStr(fetchOutcome?.error ?? '请求失败'),
      duplicates: [],
    }
  }
  const list = Array.isArray(fetchOutcome.list) ? fetchOutcome.list.filter((x) => typeof x === 'string') : []
  const seen = new Set()
  const files = []
  const duplicates = []
  for (const f of list) {
    if (seen.has(f)) { if (!duplicates.includes(f)) duplicates.push(f); continue }
    seen.add(f)
    files.push(f)
  }
  return {
    status: files.length === 0 ? FETCH_STATUS.EMPTY : FETCH_STATUS.OK,
    files,
    error: null,
    duplicates,
  }
}
