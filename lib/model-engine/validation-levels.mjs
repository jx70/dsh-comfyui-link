/**
 * lib/model-engine/validation-levels.mjs —— 兼容性可信度分级与证据链
 * ============================================================================
 * 职责（纯逻辑，零 I/O）：把「判断结论」与「验证到什么程度」分离。
 *
 * 背景（第七阶段）：
 *   Analyzer 的 status=ready 只表示「静态结构 + 运行时 + 依赖」齐备，
 *   它不表示真实出图成功。本模块提供独立的 validationLevel 字段：
 *
 *     unverified           证据不足或尚未验证
 *     static_analyzed      仅完成静态结构分析
 *     runtime_verified     已验证真实运行环境与节点定义
 *     dependency_verified  关键依赖有充分证据确认
 *     workflow_verified    完整工作流结构通过验证
 *     generation_verified  对应配置已成功完成真实生成验证
 *
 * 立场（任务书硬约束）：
 *   · 级别不能简单相互等同；generation_verified 只能由真实生成结果注入，
 *     本模块绝不会因为"看起来能跑"就自动升级到它。
 *   · 单元测试通过 ≠ 真实运行验证；节点存在 ≠ 工作流通过；文件名匹配 ≠ 架构兼容。
 *   · 证据缺失返回 unverified；证据冲突降级并记 validationWarnings。
 *   · 每个重要结论带完整证据链（来源/强度/适用架构/模型类型/级别/规则版本/
 *     是否真实验证/是否生成验证/局限）。
 * ============================================================================
 */
import { ANALYZER_EVIDENCE_SOURCE as ES, ANALYSIS_EVIDENCE_STRENGTH as STRENGTH } from './adapter-types.mjs'

/** 验证级别（字符串枚举，可 JSON 序列化）。 */
export const VALIDATION_LEVEL = Object.freeze({
  UNVERIFIED: 'unverified',
  STATIC_ANALYZED: 'static_analyzed',
  RUNTIME_VERIFIED: 'runtime_verified',
  DEPENDENCY_VERIFIED: 'dependency_verified',
  WORKFLOW_VERIFIED: 'workflow_verified',
  GENERATION_VERIFIED: 'generation_verified',
})

/**
 * 级别顺序（偏序的线性近似，仅用于比较"更高/更低"，不代表可自动升级）。
 * 数字越大表示验证越充分。
 */
const LEVEL_RANK = Object.freeze({
  [VALIDATION_LEVEL.UNVERIFIED]: 0,
  [VALIDATION_LEVEL.STATIC_ANALYZED]: 1,
  [VALIDATION_LEVEL.RUNTIME_VERIFIED]: 2,
  [VALIDATION_LEVEL.DEPENDENCY_VERIFIED]: 3,
  [VALIDATION_LEVEL.WORKFLOW_VERIFIED]: 4,
  [VALIDATION_LEVEL.GENERATION_VERIFIED]: 5,
})

/** 规则版本：证据链里记录，便于追踪规则变更。 */
export const RULE_VERSION = Object.freeze({
  validation: 'validation-v1',
  checkpointComponents: 'checkpoint-components-v1',
})

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}
function clean(v, depth = 0, seen = new WeakSet()) {
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint') return undefined
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  if (typeof v === 'string') return v.slice(0, 4096)
  if (v === null || typeof v === 'boolean') return v
  if (depth > 10 || seen.has(v)) return '[Circular]'
  seen.add(v)
  try {
    if (Array.isArray(v)) return v.slice(0, 200).map((x) => clean(x, depth + 1, seen)).filter((x) => x !== undefined)
    if (isPlainObject(v)) {
      const out = {}
      for (const [k, val] of Object.entries(v)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        const c = clean(val, depth + 1, seen)
        if (c !== undefined) out[k] = c
      }
      return out
    }
    return String(v)
  } finally { seen.delete(v) }
}
function jsonSafe(v) {
  const c = clean(v)
  return c === undefined ? null : c
}

/** 构造一条证据链条目。所有字段都记录，禁止把弱证据升级。 */
export function validationEvidence({
  conclusion = '',
  source = ES.MODEL_DESCRIPTOR,
  strength = STRENGTH.WEAK,
  architecture = null,
  modelType = null,
  level = VALIDATION_LEVEL.STATIC_ANALYZED,
  ruleVersion = RULE_VERSION.validation,
  runtimeVerified = false,
  generationVerified = false,
  limitation = '',
  detail = '',
} = {}) {
  return jsonSafe({
    conclusion: String(conclusion).slice(0, 512),
    source,
    strength,
    architecture: typeof architecture === 'string' ? architecture : null,
    modelType: typeof modelType === 'string' ? modelType : null,
    level,
    ruleVersion,
    runtimeVerified: runtimeVerified === true,
    generationVerified: generationVerified === true,
    limitation: String(limitation).slice(0, 512),
    detail: String(detail).slice(0, 512),
  })
}

/**
 * 由分析各阶段的事实计算 validationLevel（保守取"已确认事实支持的最高等级"）。
 *
 * 输入：
 *   - architectureRecognized: 架构是否被强证据确认
 *   - runtime: {usable, connected}
 *   - dependencyVerified: 关键依赖是否都有充分证据（compatibilityVerified=true）
 *   - workflow: {analyzed, allCompatible}
 *   - generation: {verified} —— 只能来自外部真实生成结果注入
 *   - conflictingEvidence: 是否有证据冲突
 *
 * 输出：{level, rank, evidence[], warnings[], metadata}
 */
export function computeValidationLevel(input = {}) {
  // 异常输入归一化：null/非对象一律按空对象处理，绝不崩溃。
  const opts = isPlainObject(input) ? input : {}
  const {
    architectureRecognized = false,
    runtime = {},
    dependencyVerified = false,
    workflow = {},
    generation = {},
    conflictingEvidence = false,
    hasStaticAnalysis = true,
  } = opts
  const warnings = []
  const chain = []
  let level = VALIDATION_LEVEL.UNVERIFIED

  if (conflictingEvidence) {
    warnings.push('存在证据冲突，验证级别被限制在 unverified，需人工确认')
    chain.push(validationEvidence({
      conclusion: '证据冲突', source: ES.MODEL_DETECTOR, strength: STRENGTH.STRONG,
      level: VALIDATION_LEVEL.UNVERIFIED, limitation: '强证据冲突时不做猜测',
      detail: 'computeValidationLevel 因 conflictingEvidence 提前降级',
    }))
    return jsonSafe({
      level, rank: LEVEL_RANK[level], evidence: chain, warnings,
      metadata: { ruleVersion: RULE_VERSION.validation, degradedBy: 'conflicting_evidence' },
    })
  }

  // 1. 静态分析：只要完成结构分析就到 static_analyzed（前提是有架构识别）
  if (hasStaticAnalysis && architectureRecognized) {
    level = VALIDATION_LEVEL.STATIC_ANALYZED
    chain.push(validationEvidence({
      conclusion: '完成静态结构分析', source: ES.MODEL_DESCRIPTOR, strength: STRENGTH.MEDIUM,
      level, limitation: '仅静态分析，未验证运行环境与真实生成',
      detail: '架构被识别，进入 static_analyzed',
    }))
  } else {
    warnings.push('架构未被强证据确认，验证级别为 unverified')
    chain.push(validationEvidence({
      conclusion: '缺少架构识别', source: ES.MODEL_DESCRIPTOR, strength: STRENGTH.WEAK,
      level: VALIDATION_LEVEL.UNVERIFIED, limitation: 'unknown 架构不升级验证级别',
    }))
    return jsonSafe({
      level, rank: LEVEL_RANK[level], evidence: chain, warnings,
      metadata: { ruleVersion: RULE_VERSION.validation, degradedBy: 'no_architecture' },
    })
  }

  // 2. 运行时验证：快照可用且 connected
  if (runtime?.usable === true && runtime?.connected === true) {
    level = VALIDATION_LEVEL.RUNTIME_VERIFIED
    chain.push(validationEvidence({
      conclusion: '真实运行环境与节点定义已验证', source: ES.RUNTIME_INSPECTION, strength: STRENGTH.MEDIUM,
      level, runtimeVerified: true, limitation: '节点存在不代表工作流可运行',
      detail: 'inspectRuntime 快照 usable=true 且 connected=true',
    }))
  } else {
    warnings.push('运行环境不可用，验证级别停留在 static_analyzed')
  }

  // 3. 依赖验证：关键依赖有充分证据（compatibilityVerified=true）
  if (level === VALIDATION_LEVEL.RUNTIME_VERIFIED && dependencyVerified === true) {
    level = VALIDATION_LEVEL.DEPENDENCY_VERIFIED
    chain.push(validationEvidence({
      conclusion: '关键依赖有充分证据确认', source: ES.DEPENDENCY_RESOLVER, strength: STRENGTH.MEDIUM,
      level, runtimeVerified: true, limitation: '文件名存在不等于架构兼容已验证',
      detail: '所有关键依赖 compatibilityVerified=true',
    }))
  } else if (level === VALIDATION_LEVEL.RUNTIME_VERIFIED) {
    warnings.push('关键依赖缺乏充分证据，验证级别停留在 runtime_verified')
  }

  // 4. 工作流验证：完整工作流结构通过（analyzed + 全兼容）
  if (level === VALIDATION_LEVEL.DEPENDENCY_VERIFIED && workflow?.analyzed === true && workflow?.allCompatible === true) {
    level = VALIDATION_LEVEL.WORKFLOW_VERIFIED
    chain.push(validationEvidence({
      conclusion: '完整工作流结构通过验证', source: ES.WORKFLOW, strength: STRENGTH.MEDIUM,
      level, runtimeVerified: true, limitation: '结构通过不代表真实出图成功',
      detail: 'workflow.analyzed=true 且所有节点 compatible',
    }))
  } else if (level === VALIDATION_LEVEL.DEPENDENCY_VERIFIED) {
    warnings.push('未提供完整工作流或节点未全部兼容，验证级别停留在 dependency_verified')
  }

  // 5. 生成验证：只能由外部真实生成结果注入，绝不自动升级
  if (generation?.verified === true) {
    if (level === VALIDATION_LEVEL.WORKFLOW_VERIFIED) {
      level = VALIDATION_LEVEL.GENERATION_VERIFIED
      chain.push(validationEvidence({
        conclusion: '对应配置已成功完成真实生成验证', source: ES.WORKFLOW, strength: STRENGTH.STRONG,
        level, runtimeVerified: true, generationVerified: true,
        limitation: '仅限本次提交的具体模型/工作流/参数组合',
        detail: '由外部 generation.verified=true 注入（必须来自真实生成结果）',
      }))
    } else {
      warnings.push('虽有生成结果注入，但前置验证级别不足，验证级别不升级到 generation_verified')
    }
  } else {
    warnings.push('未执行真实生成验证，验证级别不会达到 generation_verified')
  }

  return jsonSafe({
    level,
    rank: LEVEL_RANK[level],
    evidence: chain,
    warnings,
    metadata: {
      ruleVersion: RULE_VERSION.validation,
      levelRank: LEVEL_RANK,
      degradedBy: null,
      generationVerified: level === VALIDATION_LEVEL.GENERATION_VERIFIED,
    },
  })
}

/** 级别比较：a 是否至少和 b 一样高。 */
export function levelAtLeast(a, b) {
  return (LEVEL_RANK[a] ?? -1) >= (LEVEL_RANK[b] ?? -1)
}

export { LEVEL_RANK }
