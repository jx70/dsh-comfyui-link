/**
 * lib/model-engine/internal-evidence.mjs —— 内部证据上下文（PHASE16 P0-1）
 * ============================================================================
 * 职责（纯逻辑，零 I/O）：在 DSH 内部执行链中，把「模型 / 运行时 / 依赖 /
 *   工作流 / 执行结果」的真实观测，组装成可传递、可校验、可消费的证据上下文；
 *   再把它转换成 CompatibilityAnalyzer 能消费的 options。
 *
 * 这解决 PHASE15 留下的「工具层与证据引擎零接线」问题的**内部**部分：
 *   证据不再要求用户在 MCP 参数里手动注入。真正可信的证据由本模块基于
 *   内部真实执行结果创建；工具调用者只能通过普通输入提供参数，不能决定等级。
 *
 * 立场（任务书硬约束，全部落实）：
 *   · 证据上下文由可信内部模块创建 —— createEvidenceContext 校验 executionContext.source。
 *   · 普通用户输入不能指定最高可信度 —— 非内部可信源的证据降级为 report_only。
 *   · 证据保留来源 / 范围 / 指纹 / 完整性 —— 原样透传 VerificationEvidence 字段。
 *   · 传递不丢失模型 / 依赖 / 工作流关联 —— 上下文字段整体不可变携带。
 *   · 不允许复制旧状态字段伪造当前验证 —— evidenceCurrent 只从传入的真实观测取，
 *     不从 evidence.validationLevel 反推。
 *   · 不允许把历史报告自动转真实证据 —— historical_report / report_only 一律不提升。
 *   · 证据缺失时保守 —— 缺 modelFingerprint 时 resolveContextValidity 不提升。
 *
 * 本模块不改 MCP Schema、不新增工具、不改 index.js 已有行为，是纯函数工具。
 * ============================================================================
 */
import {
  EVIDENCE_INTEGRITY,
  EVIDENCE_SOURCE,
  createVerificationEvidence,
  validateVerificationEvidence,
} from './verification-evidence.mjs'
import {
  evaluateEvidenceValidity,
  strongestValidEvidence,
} from './evidence-invalidation.mjs'
import { sanitizeValue } from './model-descriptor.mjs'

/** 只有这些内部源有权创建可提升可信度的证据。 */
export const TRUSTED_INTERNAL_SOURCES = Object.freeze([
  EVIDENCE_SOURCE.COMFYUI_EXECUTION,
  EVIDENCE_SOURCE.FILESYSTEM,
  EVIDENCE_SOURCE.RUNTIME_INSPECTOR,
  EVIDENCE_SOURCE.STATIC_ANALYSIS,
  EVIDENCE_SOURCE.UNIT_TEST,
])

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}

function safe(v) {
  const c = sanitizeValue(v)
  // sanitizeValue 用内部 SKIP symbol 表示"应丢弃该键"；顶层遇到时降级为 null。
  return c === undefined || typeof c === 'symbol' ? null : c
}

function isTrustedSource(source) {
  return typeof source === 'string' && TRUSTED_INTERNAL_SOURCES.includes(source)
}

/**
 * 创建内部证据上下文。
 *
 * @param {object} input
 *   modelDescriptor       {object} 模型描述符
 *   runtimeSnapshot       {object} 运行时快照
 *   dependencyResolution  {object} 依赖解析结果
 *   workflowContext       {object} 工作流上下文（fingerprint / nodes / loadingPath）
 *   executionContext      {object} 执行上下文，source 必须是可信内部源
 *   verificationEvidence  {object[]} 证据数组（每条经 createVerificationEvidence 规范化）
 *   evidenceCurrent       {object} 当前真实观测（modelFingerprint / workflowFingerprint / ...）
 * @returns {object} {modelDescriptor, runtimeSnapshot, ..., verificationEvidence, evidenceCurrent,
 *                    sourceTrusted, warnings}
 */
export function createEvidenceContext(input = {}) {
  const src = isPlainObject(input) ? input : {}
  const warnings = []

  const exec = isPlainObject(src.executionContext) ? src.executionContext : {}
  const source = typeof exec.source === 'string' ? exec.source : null
  const sourceTrusted = isTrustedSource(source)
  if (!sourceTrusted) {
    warnings.push(`执行上下文来源 ${source ?? '(未提供)'} 不是可信内部源，证据无法用于可信度提升`)
  }

  // 当前观测只从真实传入字段取，绝不从证据的 validationLevel 反推。
  const cur = isPlainObject(src.evidenceCurrent) ? src.evidenceCurrent : {}
  const evidenceCurrent = safe({
    modelFingerprint: typeof cur.modelFingerprint === 'string' ? cur.modelFingerprint : null,
    workflowFingerprint: typeof cur.workflowFingerprint === 'string' ? cur.workflowFingerprint : null,
    runtimeFingerprint: typeof cur.runtimeFingerprint === 'string' ? cur.runtimeFingerprint : null,
    comfyuiVersion: typeof cur.comfyuiVersion === 'string' ? cur.comfyuiVersion : null,
    outputFingerprint: typeof cur.outputFingerprint === 'string' ? cur.outputFingerprint : null,
    outputFileExists: typeof cur.outputFileExists === 'boolean' ? cur.outputFileExists : null,
    dimensions: isPlainObject(cur.dimensions) ? {
      width: Number.isFinite(cur.dimensions.width) ? cur.dimensions.width : null,
      height: Number.isFinite(cur.dimensions.height) ? cur.dimensions.height : null,
      batch: Number.isFinite(cur.dimensions.batch) ? cur.dimensions.batch : null,
    } : null,
    loadingPath: typeof cur.loadingPath === 'string' ? cur.loadingPath : null,
    dependencyFingerprints: isPlainObject(cur.dependencyFingerprints)
      ? safe(cur.dependencyFingerprints) : {},
    nodesFingerprint: typeof cur.nodesFingerprint === 'string' ? cur.nodesFingerprint : null,
    dependencyArchitectures: isPlainObject(cur.dependencyArchitectures)
      ? safe(cur.dependencyArchitectures) : {},
  })

  // 证据规范化 + 来源守卫：非内部可信源的高等级证据一律降级 report_only。
  const rawEvidence = Array.isArray(src.verificationEvidence) ? src.verificationEvidence : []
  const verificationEvidence = []
  for (const item of rawEvidence) {
    const ev = createVerificationEvidence(isPlainObject(item) ? item : {})
    const fromTrusted = isTrustedSource(ev.evidenceSource)
    if (!fromTrusted && ev.integrity !== EVIDENCE_INTEGRITY.REPORT_ONLY) {
      warnings.push(`证据 ${ev.evidenceId} 来源 ${ev.evidenceSource} 非内部可信源，已降级为 report_only`)
      ev.integrity = EVIDENCE_INTEGRITY.REPORT_ONLY
    }
    if (!validateVerificationEvidence(ev).ok) {
      warnings.push(`证据 ${ev.evidenceId} 结构校验未通过，保守忽略`)
      continue
    }
    verificationEvidence.push(ev)
  }

  return safe({
    modelDescriptor: isPlainObject(src.modelDescriptor) ? src.modelDescriptor : null,
    runtimeSnapshot: isPlainObject(src.runtimeSnapshot) ? src.runtimeSnapshot : null,
    dependencyResolution: isPlainObject(src.dependencyResolution) ? src.dependencyResolution : null,
    workflowContext: isPlainObject(src.workflowContext) ? src.workflowContext : null,
    executionContext: safe(exec),
    verificationEvidence,
    evidenceCurrent,
    sourceTrusted,
    warnings,
  })
}

/** 不可变地附加一条证据；不修改传入上下文。 */
export function attachEvidence(context, evidence) {
  const ctx = isPlainObject(context) ? context : createEvidenceContext()
  const ev = createVerificationEvidence(isPlainObject(evidence) ? evidence : {})
  return safe({
    ...ctx,
    verificationEvidence: [...(Array.isArray(ctx.verificationEvidence) ? ctx.verificationEvidence : []), ev],
  })
}

/** 对上下文内全部证据做有效性判定，返回最强证据（按 scope）。 */
export function resolveContextValidity(context, scopeKey = 'generation') {
  const ctx = isPlainObject(context) ? context : {}
  const list = Array.isArray(ctx.verificationEvidence) ? ctx.verificationEvidence : []
  const current = isPlainObject(ctx.evidenceCurrent) ? ctx.evidenceCurrent : {}
  const verdicts = list.map((ev) => ({
    evidenceId: isPlainObject(ev) ? ev.evidenceId ?? null : null,
    verdict: evaluateEvidenceValidity(ev, current),
  }))
  const strongest = strongestValidEvidence(list, current, scopeKey)
  return safe({
    sourceTrusted: ctx.sourceTrusted === true,
    hasModelFingerprint: typeof current.modelFingerprint === 'string' && Boolean(current.modelFingerprint),
    verdicts,
    strongest: strongest ? { evidenceId: strongest.evidence.evidenceId, level: strongest.level } : null,
  })
}

/**
 * 把内部上下文转换成 CompatibilityAnalyzer 的 options。
 * 只暴露证据与当前观测，不包含任何允许调用方覆盖可信度的开关。
 */
export function contextToAnalyzerOptions(context) {
  const ctx = isPlainObject(context) ? context : {}
  return safe({
    verificationEvidence: Array.isArray(ctx.verificationEvidence) ? ctx.verificationEvidence : [],
    evidenceCurrent: isPlainObject(ctx.evidenceCurrent) ? ctx.evidenceCurrent : {},
    // executionContext 只作为来源标注传给调用方自检，不参与可信度计算。
    evidenceOrigin: isPlainObject(ctx.executionContext) ? ctx.executionContext.source ?? null : null,
  })
}
