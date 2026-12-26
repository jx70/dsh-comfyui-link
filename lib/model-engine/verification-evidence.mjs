/**
 * lib/model-engine/verification-evidence.mjs —— 验证证据数据模型
 * ============================================================================
 * 职责（纯逻辑，零 I/O、零网络）：统一描述「外部真实验证证据」的结构与来源，
 *   供 CompatibilityAnalyzer 在推导 compatibilityVerified / validationLevel 时使用。
 *
 * 背景（PHASE14）：
 *   PHASE13 取得第一条真实生成证据（fake-illustrious checkpoint 路径），但它必须
 *   绑定到「具体模型文件身份 + 具体依赖 + 具体工作流 + 具体运行环境 + 具体输出」，
 *   不能因为一次成功就自动推广到整个架构/所有工作流/所有尺寸。
 *
 * 立场（任务书硬约束）：
 *   · 证据来源分级：真实 ComfyUI 执行 > 文件系统 > RuntimeInspector > 静态分析 >
 *     用户声明 > 历史报告 > 单元测试。不同来源不得被当同等级。
 *   · 一段 Markdown 报告里的 "generation_verified" 文本不得直接解析成可信生成证据。
 *   · 报告声明可保留为历史记录（REPORT_ONLY），但绝不自动提升引擎可信度。
 *   · 证据必须携带 fingerprint，否则无法做失效判定（只能视为「不可校验的历史声明」）。
 * ============================================================================
 */

/** 证据类型（与四级 scope 对应）。 */
export const EVIDENCE_TYPE = Object.freeze({
  MODEL: 'model',               // 模型级证据（架构识别 + 静态结构）
  DEPENDENCY: 'dependency',     // 依赖级证据（TE/VAE/ControlNet 等兼容）
  WORKFLOW: 'workflow',         // 工作流级证据（节点结构通过 + 实际执行）
  GENERATION: 'generation',     // 生成级证据（真实出图成功）
})

/** 证据来源（可信度递减）。 */
export const EVIDENCE_SOURCE = Object.freeze({
  COMFYUI_EXECUTION: 'comfyui_execution',   // 真实 ComfyUI 执行记录（最强）
  FILESYSTEM: 'filesystem',                  // 文件系统（文件存在 + 可复现指纹）
  RUNTIME_INSPECTOR: 'runtime_inspector',    // RuntimeInspector 运行时证据
  STATIC_ANALYSIS: 'static_analysis',        // 静态分析证据
  USER_DECLARATION: 'user_declaration',      // 用户声明
  HISTORICAL_REPORT: 'historical_report',    // 历史报告记录（不可自动提升）
  UNIT_TEST: 'unit_test',                    // 单元测试证据
})

/** 证据完整性等级。 */
export const EVIDENCE_INTEGRITY = Object.freeze({
  COMPLETE: 'complete',         // 原始材料齐全，可重新计算验证
  PARTIAL: 'partial',           // 部分材料可验证
  REPORT_ONLY: 'report_only',   // 仅报告声明，无底层可验证材料
})

const MAX_DEPTH = 12
const MAX_ITEMS = 200
const MAX_STR = 4096
const SKIP = Symbol('skip')

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}

/** 递归清洗为可无损 JSON 序列化的值（与 dependency-normalizer 同语义）。 */
export function sanitizeEvidence(value, { depth = 0, seen = new WeakSet() } = {}) {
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
        const c = sanitizeEvidence(item, { depth: depth + 1, seen })
        if (c !== SKIP) out.push(c)
      }
      if (value.length > MAX_ITEMS) out.push(`[Truncated:${value.length - MAX_ITEMS}]`)
      return out
    }
    if (isPlainObject(value)) {
      const out = {}
      for (const [k, v] of Object.entries(value)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        const c = sanitizeEvidence(v, { depth: depth + 1, seen })
        if (c !== SKIP) out[k] = c
      }
      return out
    }
    return String(value)
  } finally { seen.delete(value) }
}

function jsonSafe(v) {
  const c = sanitizeEvidence(v)
  return c === SKIP ? null : c
}

function inEnum(v, obj) {
  return typeof v === 'string' && Object.values(obj).includes(v)
}

function str(v, fallback = '') {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, MAX_STR) : fallback
}

function strOrNull(v) {
  const s = str(v)
  return s || null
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

/** FNV-1a 32 位哈希（确定性，用于缺省 evidenceId）。 */
function fnv1a(str) {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** 规范化一条依赖证据。 */
function normalizeDependencyEvidence(item) {
  if (!isPlainObject(item)) return null
  const role = str(item.role)
  if (!role) return null
  return jsonSafe({
    role,
    filename: strOrNull(item.filename),
    fingerprint: strOrNull(item.fingerprint),
    compatible: typeof item.compatible === 'boolean' ? item.compatible : null,
  })
}

/** 规范化 modelIdentity。 */
function normalizeModelIdentity(v) {
  if (!isPlainObject(v)) return jsonSafe({ filename: null, architecture: null, modelType: null })
  return jsonSafe({
    filename: strOrNull(v.filename),
    architecture: strOrNull(v.architecture),
    modelType: strOrNull(v.modelType),
  })
}

/** 规范化 evidenceScope（明确适用范围）。 */
function normalizeEvidenceScope(v) {
  if (!isPlainObject(v)) return jsonSafe({ model: false, dependency: false, workflow: false, generation: false })
  return jsonSafe({
    model: v.model === true,
    dependency: v.dependency === true,
    workflow: v.workflow === true,
    generation: v.generation === true,
    dimensions: jsonSafe(isPlainObject(v.dimensions) ? {
      width: typeof v.dimensions.width === 'number' ? v.dimensions.width : null,
      height: typeof v.dimensions.height === 'number' ? v.dimensions.height : null,
      batch: typeof v.dimensions.batch === 'number' ? v.dimensions.batch : null,
    } : null),
    loadingPath: strOrNull(v.loadingPath), // 'checkpoint' | 'diffusion_three_part' | null
  })
}

/**
 * 创建一条 VerificationEvidence。
 * @param {object} partial 原始证据字段
 * @returns {object} 稳定、可 JSON 序列化的证据记录
 */
export function createVerificationEvidence(partial = {}) {
  const src = isPlainObject(partial) ? partial : {}
  const evidenceType = inEnum(src.evidenceType, EVIDENCE_TYPE) ? src.evidenceType : EVIDENCE_TYPE.MODEL
  const integrity = inEnum(src.integrity, EVIDENCE_INTEGRITY) ? src.integrity : EVIDENCE_INTEGRITY.REPORT_ONLY
  const source = inEnum(src.evidenceSource, EVIDENCE_SOURCE) ? src.evidenceSource : EVIDENCE_SOURCE.HISTORICAL_REPORT
  const validationLevel = str(src.validationLevel)

  // 缺省 evidenceId 由内容指纹派生，保证确定性与可追溯。
  const contentSeed = JSON.stringify([
    evidenceType, integrity, source, validationLevel,
    src.modelFingerprint ?? null,
    src.workflowFingerprint ?? null,
    src.result ?? null,
  ])
  const evidenceId = str(src.evidenceId, `ev-${evidenceType}-${fnv1a(contentSeed)}`)

  const dependencyEvidence = Array.isArray(src.dependencyEvidence)
    ? src.dependencyEvidence.slice(0, MAX_ITEMS).map(normalizeDependencyEvidence).filter(Boolean)
    : []

  const d = {
    evidenceId,
    evidenceType,
    integrity,
    validationLevel,
    modelIdentity: normalizeModelIdentity(src.modelIdentity),
    modelFingerprint: strOrNull(src.modelFingerprint),
    architecture: strOrNull(src.architecture),
    adapterId: strOrNull(src.adapterId),
    adapterVersion: strOrNull(src.adapterVersion),
    dependencyEvidence,
    workflowFingerprint: strOrNull(src.workflowFingerprint),
    runtimeFingerprint: strOrNull(src.runtimeFingerprint),
    comfyuiVersion: strOrNull(src.comfyuiVersion),
    evidenceSource: source,
    verifiedAt: strOrNull(src.verifiedAt),
    evidenceScope: normalizeEvidenceScope(src.evidenceScope),
    // PHASE16 P0-4：节点定义级与依赖架构级指纹，供 evidence-invalidation 做
    // 针对性失效判定（无关节点/依赖变化不误伤）。只接受 字符串→字符串 映射。
    nodesFingerprint: isPlainObject(src.nodesFingerprint)
      ? jsonSafe(Object.fromEntries(Object.entries(src.nodesFingerprint)
        .filter(([k, v]) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && typeof v === 'string')
        .slice(0, 200))) : null,
    dependencyArchitectures: isPlainObject(src.dependencyArchitectures)
      ? jsonSafe(Object.fromEntries(Object.entries(src.dependencyArchitectures)
        .filter(([k, v]) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && typeof v === 'string')
        .slice(0, 50))) : {},
    result: jsonSafe(src.result ?? null),
    invalidationConditions: strArray(src.invalidationConditions),
    importedAt: strOrNull(src.importedAt),
    importOrigin: strOrNull(src.importOrigin),
    provenanceNote: str(src.provenanceNote),
  }
  return jsonSafe(d)
}

/** 校验 VerificationEvidence。 */
export function validateVerificationEvidence(d) {
  const errors = []
  if (!isPlainObject(d)) return { ok: false, errors: ['evidence 必须是对象'] }
  if (typeof d.evidenceId !== 'string' || !d.evidenceId) errors.push('evidenceId 必须是非空字符串')
  if (!inEnum(d.evidenceType, EVIDENCE_TYPE)) errors.push(`evidenceType 非法：${String(d.evidenceType)}`)
  if (!inEnum(d.integrity, EVIDENCE_INTEGRITY)) errors.push(`integrity 非法：${String(d.integrity)}`)
  if (!inEnum(d.evidenceSource, EVIDENCE_SOURCE)) errors.push(`evidenceSource 非法：${String(d.evidenceSource)}`)
  if (!isPlainObject(d.modelIdentity)) errors.push('modelIdentity 必须是对象')
  if (!isPlainObject(d.evidenceScope)) errors.push('evidenceScope 必须是对象')
  if (!Array.isArray(d.dependencyEvidence)) errors.push('dependencyEvidence 必须是数组')
  if (!Array.isArray(d.invalidationConditions)) errors.push('invalidationConditions 必须是数组')
  if (d.validationLevel !== '' && typeof d.validationLevel !== 'string') errors.push('validationLevel 必须是字符串')
  return { ok: errors.length === 0, errors }
}

/** 证据是否支撑某个验证级别（按 validationLevel 字符串判断，缺省为 false）。 */
export function evidenceSupportsLevel(evidence, level) {
  if (!isPlainObject(evidence)) return false
  return typeof evidence.validationLevel === 'string'
    && evidence.validationLevel === level
}
