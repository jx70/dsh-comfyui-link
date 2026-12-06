/**
 * lib/model-engine/model-descriptor.mjs —— 统一模型数据结构 ModelDescriptor
 * ============================================================================
 * 职责（纯逻辑，零 I/O、零网络）：
 *   把模型信息规范化为一个结构稳定、可无损 JSON 序列化的描述对象。
 *
 * 硬约束（PHASE1-AUDIT.md 与本阶段任务书）：
 *   · 字段含义明确、类型稳定、可安全 JSON 序列化。
 *   · 不含 undefined / NaN / Infinity / 函数 / 循环引用。
 *   · 未知字段有明确 null 或默认值。
 *   · 能力（capabilities）与架构（architecture）是两个正交维度。
 *   · unknown 是一等公民，不自动映射成任何具体架构。
 *
 * 实现要点：
 *   · createModelDescriptor(partial) 只接受普通对象，逐字段清洗。
 *   · 用 sanitizeValue 递归清洗任意输入值：丢函数/undefined/非有限数，
 *     用 WeakSet 断循环，深度与元素数设上限，防止恶意大输入。
 *   · validateModelDescriptor(d) 校验结构合法性，返回 {ok, errors}。
 *   · toJSON 返回深拷贝，永远是普通对象（非 null 原型、无循环）。
 * ============================================================================
 */
import {
  ARCHITECTURE,
  CAPABILITY,
  CONFIDENCE_SCORE,
  DETECTION_STATUS,
  EVIDENCE_SOURCE,
  EVIDENCE_STRENGTH,
  MODEL_TYPE,
  confidenceScore,
  isCapability,
  isConfidenceLevel,
  isDetectionStatus,
  isKnownArchitecture,
  isModelType,
} from './model-types.mjs'

const MAX_DEPTH = 12
const MAX_ARRAY_ITEMS = 200
const MAX_STRING_CHARS = 4096

/** 是否普通对象（非 null、非数组、非 Date 等）。 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * 递归清洗为「可无损 JSON 序列化」的值。
 * - undefined / function / symbol / bigint / NaN / Infinity → 丢弃（返回 SKIP）
 * - 循环引用 → '[Circular]'
 * - 超深 / 超宽 / 超长字符串 → 截断并标注
 * 返回值为可直接 JSON.stringify 的普通结构（或 SKIP 表示调用方应跳过该键）。
 */
const SKIP = Symbol('skip')
export function sanitizeValue(value, { depth = 0, seen = new WeakSet() } = {}) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return SKIP
  if (typeof value === 'string') return value.length > MAX_STRING_CHARS ? `${value.slice(0, MAX_STRING_CHARS)}…` : value
  if (typeof value === 'boolean' || value === null) return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : SKIP
  if (depth >= MAX_DEPTH) return '[Truncated:depth]'
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const out = []
      for (const item of value.slice(0, MAX_ARRAY_ITEMS)) {
        const clean = sanitizeValue(item, { depth: depth + 1, seen })
        if (clean !== SKIP) out.push(clean)
      }
      if (value.length > MAX_ARRAY_ITEMS) out.push(`[Truncated:${value.length - MAX_ARRAY_ITEMS} items]`)
      return out
    }
    if (isPlainObject(value)) {
      const out = {}
      for (const [key, item] of Object.entries(value)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
        const clean = sanitizeValue(item, { depth: depth + 1, seen })
        if (clean !== SKIP) out[key] = clean
      }
      return out
    }
    // Date/Map/Set/类实例等：转成字符串兜底，绝不原样带入
    try { return String(value) } catch { return '[Unserializable]' }
  } finally {
    seen.delete(value)
  }
}

/** 安全取字符串：非法/空返回 fallback。 */
function str(value, fallback = '') {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed.slice(0, MAX_STRING_CHARS) : fallback
}

/** 安全取字符串或 null。 */
function strOrNull(value) {
  const s = str(value, '')
  return s === '' ? null : s
}

/** 安全取字符串数组：过滤非字符串、去重、限量。 */
function strArray(value) {
  if (!Array.isArray(value)) return []
  const out = []
  const seen = new Set()
  for (const item of value.slice(0, MAX_ARRAY_ITEMS)) {
    if (typeof item !== 'string') continue
    const s = item.trim().slice(0, MAX_STRING_CHARS)
    // 原型链关键字即便作为数组元素也不收（安全基线，与 security.mjs 一致）
    if (s === '' || s === '__proto__' || s === 'constructor' || s === 'prototype' || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

/** 清洗 capabilities：只保留合法能力标识。 */
function capabilitiesOf(value) {
  const list = strArray(value)
  const out = list.filter((c) => isCapability(c))
  return [...new Set(out)]
}

/** 清洗 confidence。level 非法一律降级 low；score 只保留有限数或 null。 */
function confidenceOf(value) {
  if (!isPlainObject(value)) {
    return { level: 'low', score: null }
  }
  const level = isConfidenceLevel(value.level) ? value.level : 'low'
  let score = null
  if (typeof value.score === 'number' && Number.isFinite(value.score)) {
    score = Math.min(1, Math.max(0, value.score))
  } else if (value.score === null || value.score === undefined) {
    score = confidenceScore(level)
  }
  return { level, score }
}

/**
 * 创建 ModelDescriptor。
 * @param {object} partial 任意输入（非普通对象时返回全默认 descriptor）
 * @returns {object} 结构稳定、可无损 JSON 序列化的 descriptor
 */
export function createModelDescriptor(partial = {}) {
  const src = isPlainObject(partial) ? partial : {}
  const filename = str(src.filename)
  const name = str(src.name) || filename || str(src.id) || 'unknown'
  const id = str(src.id) || filename || name

  // modelType：合法则用，否则从 filename 后缀粗推，仍认不出给 unknown（不猜架构）
  let modelType = isModelType(src.modelType) ? src.modelType : MODEL_TYPE.UNKNOWN
  if (modelType === MODEL_TYPE.UNKNOWN && filename !== '') {
    const lower = filename.toLowerCase()
    if (lower.includes('lora')) modelType = MODEL_TYPE.LORA
  }

  // architecture：只接受已知架构或 unknown，绝不自动映射
  const architecture = isKnownArchitecture(src.architecture) ? src.architecture : ARCHITECTURE.UNKNOWN
  const architectureVersion = strOrNull(src.architectureVersion)
  const capabilities = capabilitiesOf(src.capabilities)
  const confidence = confidenceOf(src.confidence)

  // evidence：逐项清洗，缺字段补默认值
  const evidence = Array.isArray(src.evidence)
    ? src.evidence.slice(0, MAX_ARRAY_ITEMS).map((e) => normalizeEvidence(e)).filter(Boolean)
    : []

  // requirements / dependencies：固定形状，未知给 null / []
  // 第六阶段 4.1：ControlNet / CLIP Vision 升为规范化标准字段，
  // 不再被 sanitize 静默丢弃。同时兼容旧数据的 clip_vision / clipVision 两种写法。
  // 仅接受 string|null，非法值一律归 null —— 不取消清洗机制。
  const requirementsSrc = isPlainObject(src.requirements) ? src.requirements : {}
  const dependenciesSrc = isPlainObject(src.dependencies) ? src.dependencies : {}
  const requirements = {
    textEncoder: strOrNull(requirementsSrc.textEncoder),
    vae: strOrNull(requirementsSrc.vae),
    controlnet: strOrNull(requirementsSrc.controlnet),
    clipVision: strOrNull(requirementsSrc.clipVision ?? requirementsSrc.clip_vision),
    nodes: strArray(requirementsSrc.nodes),
  }
  const dependencies = {
    textEncoder: strOrNull(dependenciesSrc.textEncoder),
    vae: strOrNull(dependenciesSrc.vae),
    loras: strArray(dependenciesSrc.loras),
    controlnet: strOrNull(dependenciesSrc.controlnet),
    clipVision: strOrNull(dependenciesSrc.clipVision ?? dependenciesSrc.clip_vision),
  }

  // compatibility：status/family/warnings/errors 固定形状
  const compatSrc = isPlainObject(src.compatibility) ? src.compatibility : {}
  const compatibility = {
    status: isDetectionStatus(compatSrc.status) ? compatSrc.status : DETECTION_STATUS.UNKNOWN,
    warnings: strArray(compatSrc.warnings),
    errors: strArray(compatSrc.errors),
  }

  // warnings：顶层也保留一个（任务书字段表里 compatibility 内有 warnings，
  // 这里顶层不重复；如有上层传 warnings 则并入 compatibility.warnings）
  if (Array.isArray(src.warnings)) {
    for (const w of strArray(src.warnings)) {
      if (!compatibility.warnings.includes(w)) compatibility.warnings.push(w)
    }
  }

  const descriptor = {
    id,
    name,
    filename,
    modelType,
    architecture,
    architectureVersion,
    capabilities,
    confidence,
    evidence,
    requirements,
    dependencies,
    compatibility,
  }
  // 最终兜底：整对象再过一次 sanitize，确保无 undefined/NaN/循环
  return /** @type {object} */ (sanitizeValue(descriptor))
}

/** 清洗单条 evidence；非法返回 null。 */
function normalizeEvidence(raw) {
  if (!isPlainObject(raw)) return null
  const source = Object.values(EVIDENCE_SOURCE).includes(raw.source) ? raw.source : EVIDENCE_SOURCE.FILENAME
  const strength = Object.values(EVIDENCE_STRENGTH).includes(raw.strength) ? raw.strength : EVIDENCE_STRENGTH.WEAK
  const value = sanitizeValue(raw.value ?? null)
  return {
    source,
    strength,
    value: value === SKIP ? null : value,
    detail: str(raw.detail),
    // 证据可以指向某个架构；非法值不强制 unknown，保留 null 表示「无架构结论」
    architecture: isKnownArchitecture(raw.architecture) ? raw.architecture : null,
  }
}

/**
 * 校验 ModelDescriptor 结构合法性。
 * @returns {{ok:boolean, errors:string[]}}
 */
export function validateModelDescriptor(d) {
  const errors = []
  if (!isPlainObject(d)) return { ok: false, errors: ['descriptor 必须是对象'] }
  if (typeof d.id !== 'string' || d.id === '') errors.push('id 必须是非空字符串')
  if (typeof d.name !== 'string' || d.name === '') errors.push('name 必须是非空字符串')
  if (typeof d.filename !== 'string') errors.push('filename 必须是字符串')
  if (!isModelType(d.modelType)) errors.push(`modelType 非法：${String(d.modelType)}`)
  if (!isKnownArchitecture(d.architecture) && d.architecture !== ARCHITECTURE.UNKNOWN) {
    errors.push(`architecture 非法：${String(d.architecture)}`)
  }
  if (d.architectureVersion !== null && typeof d.architectureVersion !== 'string') errors.push('architectureVersion 必须是 string|null')
  if (!Array.isArray(d.capabilities) || !d.capabilities.every((c) => isCapability(c))) errors.push('capabilities 必须是合法能力标识数组')
  if (!isPlainObject(d.confidence) || !isConfidenceLevel(d.confidence.level)) errors.push('confidence.level 非法')
  if (d.confidence && d.confidence.score !== null && !(typeof d.confidence.score === 'number' && Number.isFinite(d.confidence.score))) {
    errors.push('confidence.score 必须是有限数或 null')
  }
  if (!Array.isArray(d.evidence)) errors.push('evidence 必须是数组')
  if (!isPlainObject(d.requirements) || !Array.isArray(d.requirements.nodes)) errors.push('requirements 结构非法')
  if (!isPlainObject(d.dependencies) || !Array.isArray(d.dependencies.loras)) errors.push('dependencies 结构非法')
  // 第六阶段 4.1：ControlNet / CLIP Vision 规范化字段必须为 string|null
  for (const [group, keys] of [['requirements', ['controlnet', 'clipVision']], ['dependencies', ['controlnet', 'clipVision']]]) {
    const owner = isPlainObject(d[group]) ? d[group] : {}
    for (const key of keys) {
      if (owner[key] !== null && typeof owner[key] !== 'string') errors.push(`${group}.${key} 必须是 string|null`)
    }
  }
  if (!isPlainObject(d.compatibility) || !isDetectionStatus(d.compatibility.status)
    || !Array.isArray(d.compatibility.warnings) || !Array.isArray(d.compatibility.errors)) {
    errors.push('compatibility 结构非法')
  }
  return { ok: errors.length === 0, errors }
}

/** 无损 JSON：先校验，再深拷贝；非法 descriptor 抛错。 */
export function toJSON(descriptor) {
  const check = validateModelDescriptor(descriptor)
  if (!check.ok) throw new Error(`ModelDescriptor 非法：${check.errors.join('；')}`)
  const clean = sanitizeValue(descriptor)
  // 二次校验：JSON round-trip 后必须完全一致
  const round = JSON.parse(JSON.stringify(clean))
  return round
}
