/**
 * lib/model-engine/dependency-normalizer.mjs —— DependencyDescriptor 规范化
 * ============================================================================
 * 职责（纯逻辑）：把任意输入清洗成稳定、可 JSON 序列化、无 undefined/循环引用的
 *   DependencyDescriptor；并提供校验。
 * ============================================================================
 */
import {
  isDependencyType, isDependencyRole, isDependencyStatus,
  isDependencyEvidenceSource, EVIDENCE_STRENGTH,
} from './dependency-types.mjs'

const MAX_DEPTH = 12
const MAX_ITEMS = 200
const MAX_STR = 4096

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}
const SKIP = Symbol('skip')

/** 递归清洗为可无损 JSON 序列化的值。 */
export function sanitize(value, { depth = 0, seen = new WeakSet() } = {}) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return SKIP
  if (typeof value === 'string') return value.length > MAX_STR ? `${value.slice(0, MAX_STR)}…` : value
  if (typeof value === 'boolean' || value === null) return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : SKIP
  if (depth >= MAX_DEPTH) return '[Truncated]'
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const out = []
      for (const item of value.slice(0, MAX_ITEMS)) {
        const c = sanitize(item, { depth: depth + 1, seen })
        if (c !== SKIP) out.push(c)
      }
      if (value.length > MAX_ITEMS) out.push(`[Truncated:${value.length - MAX_ITEMS}]`)
      return out
    }
    if (isPlainObject(value)) {
      const out = {}
      for (const [k, v] of Object.entries(value)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        const c = sanitize(v, { depth: depth + 1, seen })
        if (c !== SKIP) out[k] = c
      }
      return out
    }
    return String(value)
  } finally { seen.delete(value) }
}

function str(v, fallback = '') {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, MAX_STR) : fallback
}
function strArray(v) {
  if (!Array.isArray(v)) return []
  const out = []
  const seen = new Set()
  for (const item of v.slice(0, MAX_ITEMS)) {
    if (typeof item !== 'string') continue
    const s = item.trim().slice(0, MAX_STR)
    if (!s || s === '__proto__' || s === 'constructor' || s === 'prototype' || seen.has(s)) continue
    seen.add(s); out.push(s)
  }
  return out
}

/**
 * 创建 DependencyDescriptor。
 * @param {object} partial
 * @returns {object} 稳定可序列化结构
 */
export function createDependencyDescriptor(partial = {}) {
  const src = isPlainObject(partial) ? partial : {}
  const id = str(src.id, 'dep')
  const evidence = Array.isArray(src.evidence)
    ? src.evidence.slice(0, MAX_ITEMS).map((e) => {
      if (!isPlainObject(e)) return null
      const source = isDependencyEvidenceSource(e.source) ? e.source : 'weak_inference'
      const strength = Object.values(EVIDENCE_STRENGTH).includes(e.strength) ? e.strength : EVIDENCE_STRENGTH.WEAK
      const value = sanitize(e.value ?? null)
      return {
        source,
        strength,
        value: value === SKIP ? null : value,
        reason: str(e.reason),
        detail: str(e.detail),
      }
    }).filter(Boolean)
    : []
  const candidates = Array.isArray(src.candidates)
    ? src.candidates.slice(0, MAX_ITEMS).map((c) => (c === null || typeof c !== 'object' ? null : sanitize(c))).filter((c) => c !== null && c !== SKIP)
    : []
  const selected = src.selected === null || src.selected === undefined ? null : (() => {
    const s = sanitize(src.selected)
    return s === SKIP ? null : s
  })()

  const d = {
    id,
    type: isDependencyType(src.type) ? src.type : 'other',
    role: isDependencyRole(src.role) ? src.role : 'other',
    required: typeof src.required === 'boolean' ? src.required : false,
    status: isDependencyStatus(src.status) ? src.status : 'unknown',
    // 第六阶段 4.2：区分「文件存在」与「架构兼容已验证」。
    // fileFound = 本机目录精确找到该文件；compatibilityVerified = 有架构兼容证据。
    // 文件名精确匹配只证明文件存在，绝不自动置 compatibilityVerified=true。
    // 默认 null/false，保证旧版数据兼容。
    fileFound: typeof src.fileFound === 'boolean' ? src.fileFound : null,
    compatibilityVerified: typeof src.compatibilityVerified === 'boolean' ? src.compatibilityVerified : false,
    architecture: str(src.architecture, null) || null,
    compatibleArchitectures: strArray(src.compatibleArchitectures),
    candidates,
    selected,
    evidence,
    confidence: isPlainObject(src.confidence) && typeof src.confidence.level === 'string'
      ? { level: ['high', 'medium', 'low'].includes(src.confidence.level) ? src.confidence.level : 'low', reason: str(src.confidence.reason) }
      : { level: 'low', reason: '' },
    warnings: strArray(src.warnings),
    errors: strArray(src.errors),
    resolutionReason: str(src.resolutionReason),
  }
  return /** @type {object} */ (sanitize(d))
}

/** 校验 DependencyDescriptor。 */
export function validateDependencyDescriptor(d) {
  const errors = []
  if (!isPlainObject(d)) return { ok: false, errors: ['descriptor 必须是对象'] }
  if (typeof d.id !== 'string' || !d.id) errors.push('id 必须是非空字符串')
  if (!isDependencyType(d.type)) errors.push(`type 非法：${String(d.type)}`)
  if (!isDependencyRole(d.role)) errors.push(`role 非法：${String(d.role)}`)
  if (typeof d.required !== 'boolean') errors.push('required 必须是布尔')
  if (!isDependencyStatus(d.status)) errors.push(`status 非法：${String(d.status)}`)
  if (d.fileFound !== null && typeof d.fileFound !== 'boolean') errors.push('fileFound 必须是 boolean|null')
  if (typeof d.compatibilityVerified !== 'boolean') errors.push('compatibilityVerified 必须是布尔')
  if (!Array.isArray(d.candidates)) errors.push('candidates 必须是数组')
  if (!Array.isArray(d.evidence)) errors.push('evidence 必须是数组')
  if (!Array.isArray(d.warnings) || !Array.isArray(d.errors)) errors.push('warnings/errors 必须是数组')
  if (!isPlainObject(d.confidence) || !['high', 'medium', 'low'].includes(d.confidence.level)) errors.push('confidence 非法')
  return { ok: errors.length === 0, errors }
}
