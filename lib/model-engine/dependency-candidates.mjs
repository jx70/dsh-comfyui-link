/**
 * lib/model-engine/dependency-candidates.mjs —— 依赖候选查询
 * ============================================================================
 * 职责（纯逻辑）：从 RuntimeInspector 快照里，按依赖角色列出候选文件。
 *
 * 关键约束：
 *   · 目录 status=ok/empty 才是「成功获取」；failed/unsupported 不产生候选，
 *     且明确返回目录状态，供 resolver 区分「空」与「失败」。
 *   · 候选只是「本机存在该文件」，绝不因文件名就推断架构兼容。
 *   · 文件名含 qwen/flux/anima 等关键词只作弱信号，不自动绑定。
 * ============================================================================
 */
import { FETCH_STATUS, MODEL_FOLDER_FIELDS } from './runtime-types.mjs'
import { DEPENDENCY_ROLE } from './dependency-types.mjs'

/** role → 模型目录字段映射。 */
export const ROLE_FOLDER = Object.freeze({
  [DEPENDENCY_ROLE.TEXT_ENCODER]: 'textEncoders',
  [DEPENDENCY_ROLE.VAE]: 'vaes',
  [DEPENDENCY_ROLE.LORA]: 'loras',
  [DEPENDENCY_ROLE.CONTROLNET]: 'controlnet',   // 可选目录，快照可能没有
  [DEPENDENCY_ROLE.CLIP_VISION]: 'clip_vision', // 可选目录，快照可能没有
  [DEPENDENCY_ROLE.DIFFUSION_MODEL]: 'diffusionModels',
  [DEPENDENCY_ROLE.CHECKPOINT]: 'checkpoints',
})

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}

/**
 * 列出某角色的候选文件。
 * @param {object} runtimeSnapshot inspectRuntime 快照
 * @param {string} role DEPENDENCY_ROLE 之一
 * @returns {{available:boolean, status:string, files:string[], error:string|null, note:string}}
 */
export function listCandidates(runtimeSnapshot, role) {
  const folderField = ROLE_FOLDER[role]
  const note = []
  if (!folderField) return { available: false, status: FETCH_STATUS.UNSUPPORTED, files: [], error: null, note: `角色 ${role} 没有对应的模型目录映射` }
  if (!isPlainObject(runtimeSnapshot) || !isPlainObject(runtimeSnapshot.models)) {
    return { available: false, status: FETCH_STATUS.FAILED, files: [], error: null, note: '运行时快照缺失 models 数据' }
  }
  const entry = runtimeSnapshot.models[folderField]
  if (!isPlainObject(entry)) {
    return { available: false, status: FETCH_STATUS.UNSUPPORTED, files: [], error: null, note: `本机快照不含目录 ${folderField}（可能是可选目录）` }
  }
  const status = entry.status
  const files = Array.isArray(entry.files) ? entry.files.filter((f) => typeof f === 'string') : []
  if (status === FETCH_STATUS.OK) {
    note.push(`目录 ${folderField} 取得 ${files.length} 个候选（存在 ≠ 兼容）`)
  } else if (status === FETCH_STATUS.EMPTY) {
    note.push(`目录 ${folderField} 成功获取但为空`)
  } else if (status === FETCH_STATUS.FAILED) {
    note.push(`目录 ${folderField} 请求失败：${entry.error ?? '未知'}（不代表目录为空）`)
  } else if (status === FETCH_STATUS.UNSUPPORTED) {
    note.push(`目录 ${folderField} 当前接口不支持`)
  } else {
    note.push(`目录 ${folderField} 状态未知：${String(status)}`)
  }
  return {
    available: status === FETCH_STATUS.OK || status === FETCH_STATUS.EMPTY,
    status,
    files: status === FETCH_STATUS.OK ? files : [],
    error: typeof entry.error === 'string' ? entry.error : null,
    note: note.join('；'),
  }
}

/**
 * 判断候选文件名是否与给定架构关键词相容（弱信号，仅辅助，不单独定案）。
 * @returns {boolean|null} true=名字含架构线索 / false=不含 / null=架构未知无法判断
 */
export function filenameSuggestsArchitecture(filename, architecture) {
  if (typeof filename !== 'string' || typeof architecture !== 'string' || !architecture || architecture === 'unknown') return null
  return filename.toLowerCase().includes(architecture.toLowerCase())
}

/** 快照整体是否可用（connected + 非 unavailable）。 */
export function snapshotUsable(runtimeSnapshot) {
  if (!isPlainObject(runtimeSnapshot)) return false
  if (runtimeSnapshot.status === 'unavailable') return false
  // 空对象 / 没有 models 数据 / 没有明确 connected=true 的快照都不可用：
  // 不能把「无数据」当成「环境可用」或「没有模型」。
  if (!isPlainObject(runtimeSnapshot.models)) return false
  if (runtimeSnapshot.runtime?.connected === true) return true
  // 没有 runtime 字段时，若有 ready/partial 状态且有 models 数据也算可用
  return runtimeSnapshot.status === 'ready' || runtimeSnapshot.status === 'partial'
}
