/**
 * lib/model-engine/adapter-types.mjs —— Model Adapter 状态与类型标识
 * ============================================================================
 * 职责（纯常量 + 判定，零 I/O）：统一第六阶段 Adapter / Analyzer 的状态词表。
 * 所有值为普通字符串，可无损 JSON 序列化。
 *
 * 立场：
 *   · unsupported_adapter 表示「当前没有可用适配器」，不等于模型本身不支持。
 *   · unknown 不会被自动转成 ready 或 blocked。
 * ============================================================================
 */

/** Adapter 判定状态。 */
export const ADAPTER_STATUS = Object.freeze({
  READY: 'ready',                         // 适配器可用，有可靠规则
  NEEDS_CONFIRMATION: 'needs_confirmation', // 适配器可用但证据需确认
  UNSUPPORTED_ADAPTER: 'unsupported_adapter', // 没有可用适配器（≠ 模型不支持）
  UNKNOWN: 'unknown',                     // 证据不足
})

/** 整体兼容性状态（任务书 6.1）。 */
export const COMPATIBILITY_STATUS = Object.freeze({
  READY: 'ready',
  NEEDS_SELECTION: 'needs_selection',
  NEEDS_CONFIRMATION: 'needs_confirmation',
  BLOCKED: 'blocked',
  UNKNOWN: 'unknown',
})

/** 证据来源（Adapter / Analyzer）。 */
export const ANALYZER_EVIDENCE_SOURCE = Object.freeze({
  MODEL_DESCRIPTOR: 'model_descriptor',
  MODEL_DETECTOR: 'model_detector',
  ADAPTER_RULE: 'adapter_rule',
  RUNTIME_INSPECTION: 'runtime_inspection',
  DEPENDENCY_RESOLVER: 'dependency_resolver',
  NODE_COMPATIBILITY: 'node_compatibility',
  USER: 'user',
  WORKFLOW: 'workflow',
})

/** 结论强度（与 EVIDENCE_STRENGTH 对齐，单列避免跨模块硬耦合）。 */
export const ANALYSIS_EVIDENCE_STRENGTH = Object.freeze({
  STRONG: 'strong',
  MEDIUM: 'medium',
  WEAK: 'weak',
})

function inEnum(v, obj) {
  return typeof v === 'string' && Object.values(obj).includes(v)
}
export function isAdapterStatus(v) { return inEnum(v, ADAPTER_STATUS) }
export function isCompatibilityStatus(v) { return inEnum(v, COMPATIBILITY_STATUS) }
export function isAnalyzerEvidenceSource(v) { return inEnum(v, ANALYZER_EVIDENCE_SOURCE) }
