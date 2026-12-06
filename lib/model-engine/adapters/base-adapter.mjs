/**
 * lib/model-engine/adapters/base-adapter.mjs —— Model Adapter 基类与共享工具
 * ============================================================================
 * 职责：提供所有 Adapter 共用的纯工具函数与默认实现骨架。
 *
 * Adapter 硬约束（任务书 5.1）：
 *   · 无副作用、不修改输入、不发网络请求；
 *   · 输出可 JSON 序列化（无 undefined/NaN/Infinity/函数/Symbol/循环）；
 *   · 明确记录判断依据；
 *   · 不允许静默回退到其他架构。
 *
 * 本文件只做清洗与默认骨架；具体架构规则由 sd15-adapter / sdxl-adapter 提供。
 * ============================================================================
 */
import { ADAPTER_STATUS, ANALYZER_EVIDENCE_SOURCE as ES, ANALYSIS_EVIDENCE_STRENGTH as STRENGTH } from '../adapter-types.mjs'
import { DEPENDENCY_ROLE } from '../dependency-types.mjs'

const SKIP = Symbol('skip')

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}

/** 递归清洗为可无损 JSON 序列化的值（与 model-descriptor 同策略）。 */
export function clean(value, { depth = 0, seen = new WeakSet() } = {}) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return SKIP
  if (typeof value === 'string') return value.slice(0, 4096)
  if (typeof value === 'boolean' || value === null) return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : SKIP
  if (depth >= 12) return '[Truncated]'
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const out = []
      for (const item of value.slice(0, 200)) {
        const c = clean(item, { depth: depth + 1, seen })
        if (c !== SKIP) out.push(c)
      }
      return out
    }
    if (isPlainObject(value)) {
      const out = {}
      for (const [k, v] of Object.entries(value)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        const c = clean(v, { depth: depth + 1, seen })
        if (c !== SKIP) out[k] = c
      }
      return out
    }
    return String(value)
  } finally { seen.delete(value) }
}

/** 输出清洗：SKIP 归 null。 */
export function jsonSafe(v) {
  const c = clean(v)
  return c === SKIP ? null : c
}

/** 安全字符串数组。 */
export function strArray(v) {
  if (!Array.isArray(v)) return []
  const out = []
  for (const item of v.slice(0, 100)) {
    if (typeof item !== 'string' || !item.trim()) continue
    const s = item.trim().slice(0, 512)
    if (s === '__proto__' || s === 'constructor' || s === 'prototype') continue
    if (!out.includes(s)) out.push(s)
  }
  return out
}

/**
 * 构造一条 Adapter 证据对象。
 * @param {string} source ANALYZER_EVIDENCE_SOURCE 之一
 * @param {string} strength STRENGTH 之一
 * @param {any} value 证据值
 * @param {string} reason 判断依据（必填，保证可解释）
 */
export function evidence(source, strength, value, reason) {
  return jsonSafe({
    source,
    strength,
    value: value ?? null,
    reason: String(reason ?? '').slice(0, 512),
  })
}

/**
 * Adapter 默认骨架。具体 Adapter 通过 override 提供规则。
 * 所有方法只读输入、返回可 JSON 序列化结构。
 */
export class BaseAdapter {
  constructor(spec = {}) {
    this.id = String(spec.id ?? 'base')
    this.name = String(spec.name ?? this.id)
    this.architecture = String(spec.architecture ?? 'unknown')
    this.architectureVersions = strArray(spec.architectureVersions)
    this.supportedCapabilities = strArray(spec.supportedCapabilities)
    this.supportedDependencyRoles = strArray(spec.supportedDependencyRoles)
    this.evidenceRequirements = jsonSafe(spec.evidenceRequirements ?? {})
  }

  /** 适用性判定：架构一致且置信度非 low 才算适用（弱文件名证据需确认）。 */
  detectApplicability(modelDescriptor = {}) {
    const model = isPlainObject(modelDescriptor) ? modelDescriptor : {}
    const arch = typeof model.architecture === 'string' ? model.architecture : 'unknown'
    const level = model.confidence?.level
    const ev = []
    if (arch !== this.architecture) {
      return jsonSafe({
        applicable: false,
        status: ADAPTER_STATUS.UNSUPPORTED_ADAPTER,
        architecture: arch,
        reason: `适配器 ${this.id} 只服务架构 ${this.architecture}，当前模型架构是 ${arch}`,
        evidence: ev,
      })
    }
    ev.push(evidence(ES.MODEL_DESCRIPTOR, STRENGTH.MEDIUM, arch, `ModelDescriptor.architecture=${arch}`))
    if (level === 'low') {
      ev.push(evidence(ES.MODEL_DESCRIPTOR, STRENGTH.WEAK, level, '架构置信度低，仅凭弱证据，需要确认'))
      return jsonSafe({
        applicable: true,
        status: ADAPTER_STATUS.NEEDS_CONFIRMATION,
        architecture: arch,
        reason: '架构匹配但置信度低，需确认后再用来指导工作流构建',
        evidence: ev,
      })
    }
    return jsonSafe({
      applicable: true,
      status: ADAPTER_STATUS.READY,
      architecture: arch,
      reason: `架构 ${arch} 与适配器 ${this.id} 匹配，置信度 ${String(level ?? 'unknown')}`,
      evidence: ev,
    })
  }

  /** 依赖要求：默认不生成依赖（子类按可靠规则覆盖）。 */
  resolveRequirements(_modelDescriptor = {}, _options = {}) {
    return jsonSafe({ dependencies: [], evidence: [], warnings: [], note: '基础适配器不生成依赖要求' })
  }

  /** 依赖检查：默认交给调用方提供的 resolver 结果，不自行判定。 */
  inspectDependencies(_modelDescriptor = {}, _runtimeSnapshot = {}) {
    return jsonSafe({ status: ADAPTER_STATUS.UNKNOWN, evidence: [], warnings: [], note: '基础适配器不检查依赖' })
  }

  /** 工作流要求：默认只列节点名，不判兼容。 */
  inspectWorkflowRequirements(_workflow = {}, _runtimeSnapshot = {}) {
    return jsonSafe({ nodes: [], evidence: [], warnings: [], note: '基础适配器不声明工作流节点要求' })
  }
}

/** 判断某个角色是否在该 Adapter 支持的依赖角色集合里。 */
export function supportsRole(adapter, role) {
  const list = Array.isArray(adapter?.supportedDependencyRoles) ? adapter.supportedDependencyRoles : []
  return list.includes(role) || list.includes(DEPENDENCY_ROLE.OTHER)
}
