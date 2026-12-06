/**
 * lib/model-engine/dependency-types.mjs —— DependencyResolver 状态与类型标识
 * ============================================================================
 * 职责（纯常量 + 判定，零 I/O）：统一第五阶段的状态词表与依赖类型。
 * 所有值为普通字符串，可无损 JSON 序列化。
 * ============================================================================
 */

/** 依赖类别（依赖类别 ≠ 模型都需要；不强行补齐）。 */
export const DEPENDENCY_TYPE = Object.freeze({
  DIFFUSION_MODEL: 'diffusion_model',
  CHECKPOINT: 'checkpoint',
  TEXT_ENCODER: 'text_encoder',
  VAE: 'vae',
  LORA: 'lora',
  CONTROLNET: 'controlnet',
  CLIP_VISION: 'clip_vision',
  OTHER: 'other',
})

/** 依赖角色（用途）。 */
export const DEPENDENCY_ROLE = Object.freeze({
  TEXT_ENCODER: 'text_encoder',
  VAE: 'vae',
  LORA: 'lora',
  CONTROLNET: 'controlnet',
  CLIP_VISION: 'clip_vision',
  DIFFUSION_MODEL: 'diffusion_model',
  CHECKPOINT: 'checkpoint',
  OTHER: 'other',
})

/** 单个依赖的解析状态。 */
export const DEPENDENCY_STATUS = Object.freeze({
  SATISFIED: 'satisfied',               // 已可靠满足
  MISSING: 'missing',                   // 已确认缺少
  AMBIGUOUS: 'ambiguous',               // 多个合理候选
  UNKNOWN: 'unknown',                   // 证据不足
  INCOMPATIBLE: 'incompatible',         // 有充分证据证明不兼容
  NEEDS_CONFIRMATION: 'needs_confirmation', // 需用户确认
})

/** 整体解析状态。 */
export const RESOLUTION_STATUS = Object.freeze({
  READY: 'ready',
  NEEDS_SELECTION: 'needs_selection',
  NEEDS_CONFIRMATION: 'needs_confirmation',
  BLOCKED: 'blocked',
  UNKNOWN: 'unknown',
})

/** 证据来源（依赖解析）。 */
export const DEPENDENCY_EVIDENCE_SOURCE = Object.freeze({
  USER: 'user',
  MODEL_REQUIREMENTS: 'model_requirements',
  MODEL_DEPENDENCIES: 'model_dependencies',
  WORKFLOW: 'workflow',
  ADAPTER_RULE: 'adapter_rule',
  RUNTIME_NODE: 'runtime_node',
  RUNTIME_MODEL: 'runtime_model',
  MODEL_METADATA: 'model_metadata',
  WEAK_INFERENCE: 'weak_inference',
})

/** 证据强度。 */
export const EVIDENCE_STRENGTH = Object.freeze({
  STRONG: 'strong',
  MEDIUM: 'medium',
  WEAK: 'weak',
})

function inEnum(v, obj) {
  return typeof v === 'string' && Object.values(obj).includes(v)
}
export function isDependencyType(v) { return inEnum(v, DEPENDENCY_TYPE) }
export function isDependencyRole(v) { return inEnum(v, DEPENDENCY_ROLE) }
export function isDependencyStatus(v) { return inEnum(v, DEPENDENCY_STATUS) }
export function isResolutionStatus(v) { return inEnum(v, RESOLUTION_STATUS) }
export function isDependencyEvidenceSource(v) { return inEnum(v, DEPENDENCY_EVIDENCE_SOURCE) }
