/**
 * lib/model-engine/model-types.mjs —— 统一架构标识与证据/置信度类型
 * ============================================================================
 * 职责（纯常量 + 纯类型判定，零 I/O、零网络）：
 *   把散落在 comfy.mjs / model-manager.mjs / capabilities.mjs 三处的
 *   "架构名 / 能力名 / 证据来源 / 置信度"收敛成一套稳定标识，供
 *   ModelDescriptor 与 ModelDetector 共用。
 *
 * 立场（与 PHASE1-AUDIT.md 一致）：
 *   · 架构（architecture）与能力（capabilities）是两个正交维度，绝不混用。
 *   · 证据来源可区分强弱：文件名是弱证据，用户指定 / ComfyUI 是强证据。
 *   · unknown 是一等公民：证据不足时保留 unknown，不猜测、不默认映射。
 *   · 所有常量都是普通字符串，可直接 JSON 序列化。
 * ============================================================================
 */

/** 统一架构标识。unknown 表示证据不足，绝不自动映射成 sd15/sdxl/stable_diffusion。 */
export const ARCHITECTURE = Object.freeze({
  FLUX: 'flux',
  SD3: 'sd3',
  SDXL: 'sdxl',
  SD15: 'sd15',
  HUNYUAN: 'hunyuan',
  CASCADE: 'cascade',
  ANIMA: 'anima',
  KREA: 'krea',
  UNKNOWN: 'unknown',
})

/** 已知架构集合（不含 unknown）。 */
export const KNOWN_ARCHITECTURES = Object.freeze(
  Object.values(ARCHITECTURE).filter((a) => a !== ARCHITECTURE.UNKNOWN),
)

/** 证据来源。filename 只作弱证据；user / comfyui 为强证据。 */
export const EVIDENCE_SOURCE = Object.freeze({
  FILENAME: 'filename',
  METADATA: 'metadata',
  TENSOR_SHAPE: 'tensor_shape',
  COMFYUI: 'comfyui',
  USER: 'user',
  WORKFLOW: 'workflow',
  /** 能力标签只说明用途，绝不参与架构判定；单列以便追溯。 */
  CAPABILITY_LABEL: 'capability_label',
  /** 旧引擎（inferModelFamily）的对照结果，滞后时用于记录冲突。 */
  LEGACY_FAMILY: 'legacy_family',
})

/** 证据强度。 */
export const EVIDENCE_STRENGTH = Object.freeze({
  STRONG: 'strong',
  MEDIUM: 'medium',
  WEAK: 'weak',
})

/** 置信度等级。 */
export const CONFIDENCE_LEVEL = Object.freeze({
  HIGH: 'high',
  MEDIUM: 'medium',
  LOW: 'low',
})

/** 置信度分值（有限数，来自等级映射；unknown 时 score=null）。 */
export const CONFIDENCE_SCORE = Object.freeze({
  high: 0.9,
  medium: 0.6,
  low: 0.3,
})

/** 模型类型（对应 ComfyUI 的五个模型文件夹）。 */
export const MODEL_TYPE = Object.freeze({
  DIFFUSION_MODEL: 'diffusion_model',
  TEXT_ENCODER: 'text_encoder',
  VAE: 'vae',
  CHECKPOINT: 'checkpoint',
  LORA: 'lora',
  UNKNOWN: 'unknown',
})

/** 能力标识（与 capabilities.mjs 的 CAPABILITIES[].id 对齐，另补出图类型）。 */
export const CAPABILITY = Object.freeze({
  TXT2IMG: 'txt2img',
  IMG2IMG: 'img2img',
  INPAINT: 'inpaint',
  REFERENCE_EDIT: 'reference_edit',
  MATTING: 'matting',
  UPSCALE: 'upscale',
  CONTROLNET: 'controlnet',
})

/** 检测 / 兼容状态。统一 decision 词表，后续阶段复用。 */
export const DETECTION_STATUS = Object.freeze({
  READY: 'ready',
  NEEDS_CONFIRMATION: 'needs_confirmation',
  NEEDS_SELECTION: 'needs_selection',
  UNKNOWN: 'unknown',
})

/** 是否为已知架构（unknown 除外）。 */
export function isKnownArchitecture(value) {
  return typeof value === 'string' && KNOWN_ARCHITECTURES.includes(value)
}

/** 是否为合法置信度等级。 */
export function isConfidenceLevel(value) {
  return typeof value === 'string'
    && Object.prototype.hasOwnProperty.call(CONFIDENCE_SCORE, value)
}

/** 是否为合法模型类型。 */
export function isModelType(value) {
  return typeof value === 'string' && Object.values(MODEL_TYPE).includes(value)
}

/** 是否为合法能力标识。 */
export function isCapability(value) {
  return typeof value === 'string' && Object.values(CAPABILITY).includes(value)
}

/** 是否为合法检测状态。 */
export function isDetectionStatus(value) {
  return typeof value === 'string' && Object.values(DETECTION_STATUS).includes(value)
}

/** 等级 → 有限分值；非法等级返回 null。 */
export function confidenceScore(level) {
  return isConfidenceLevel(level) ? CONFIDENCE_SCORE[level] : null
}
