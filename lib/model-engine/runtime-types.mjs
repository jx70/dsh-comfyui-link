/**
 * lib/model-engine/runtime-types.mjs —— RuntimeInspector 的状态与类型标识
 * ============================================================================
 * 职责（纯常量 + 判定，零 I/O、零网络）：
 *   统一第四阶段的状态词表与目录映射，供 inspector / normalizer / cache 共用。
 *   所有值都是普通字符串，可无损 JSON 序列化。
 * ============================================================================
 */

/** 运行环境整体状态。 */
export const RUNTIME_STATUS = Object.freeze({
  READY: 'ready',       // 全部数据成功采集
  PARTIAL: 'partial',   // 部分采集成功、部分失败
  UNAVAILABLE: 'unavailable', // ComfyUI 连不上或全失败
})

/** 目录采集状态：区分「成功但为空」与「请求失败」。 */
export const FETCH_STATUS = Object.freeze({
  OK: 'ok',                       // 成功取得（可能有值也可能空）
  EMPTY: 'empty',                 // 成功取得但列表为空
  FAILED: 'failed',               // 请求失败 / 超时 / 服务未启动
  UNSUPPORTED: 'unsupported',     // 当前接口不支持该目录（如 404）
})

/** 节点兼容性状态。 */
export const NODE_STATUS = Object.freeze({
  COMPATIBLE: 'compatible',
  INCOMPATIBLE: 'incompatible',
  UNKNOWN: 'unknown',
  NEEDS_CONFIRMATION: 'needs_confirmation',
})

/** 节点兼容性问题级别。 */
export const ISSUE_LEVEL = Object.freeze({
  ERROR: 'error',
  WARN: 'warn',
  INFO: 'info',
})

/** 证据来源（运行时）。 */
export const RUNTIME_EVIDENCE_SOURCE = Object.freeze({
  OBJECT_INFO: 'object_info',
  MODELS: 'models',
  SYSTEM_STATS: 'system_stats',
  NODE_COMPATIBILITY: 'node_compatibility',
})

/** 模型目录 → RuntimeSnapshot.models 里的字段名。 */
export const MODEL_FOLDER_FIELDS = Object.freeze({
  diffusion_models: 'diffusionModels',
  checkpoints: 'checkpoints',
  text_encoders: 'textEncoders',
  vae: 'vaes',
  loras: 'loras',
})

/** 缓存状态。 */
export const CACHE_STATE = Object.freeze({
  FRESH: 'fresh',
  STALE: 'stale',
  INVALIDATED: 'invalidated',
  NONE: 'none',
})

export function isRuntimeStatus(v) {
  return typeof v === 'string' && Object.values(RUNTIME_STATUS).includes(v)
}
export function isFetchStatus(v) {
  return typeof v === 'string' && Object.values(FETCH_STATUS).includes(v)
}
export function isNodeStatus(v) {
  return typeof v === 'string' && Object.values(NODE_STATUS).includes(v)
}
export function isIssueLevel(v) {
  return typeof v === 'string' && Object.values(ISSUE_LEVEL).includes(v)
}
