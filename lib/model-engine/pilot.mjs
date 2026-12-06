/**
 * lib/model-engine/pilot.mjs —— 第八阶段：新引擎主流程试点接入
 * ============================================================================
 * 职责（纯逻辑，零 I/O、零网络、零副作用）：
 *   为「comfy_models」这个只读入口提供新引擎的架构识别，并与旧引擎结果并行对照。
 *
 * 设计立场（PHASE8 任务书）：
 *   · 只读试点：不参与 resolveModels / pickCompatible / checkDependencies 的决策。
 *   · 并行对照：旧结果（labelModel 用途标签）与新结果（ModelDetector 架构）各自保留，
 *     互不覆盖；差异只记录，不判谁错。
 *   · unknown 是一等公民：架构未知返回 unknown，绝不回退成 stable_diffusion/sdxl。
 *   · 能力标签不反推架构；文件名弱证据不伪装高置信度。
 *   · feature flag 默认开启 pilot，可关；关闭时退回旧行为（纯旧标签）。
 *   · 不重复读模型文件：detectModel 只吃文件名（不触 safetensors reader），
 *     同一文件名在一次调用内做内存去重缓存。
 * ============================================================================
 */
import { detectModel } from './model-detector.mjs'
import { ARCHITECTURE, isKnownArchitecture } from './model-types.mjs'
import { resolveArchitecture } from './architecture-registry.mjs'

/** 试点开关：默认开启；可用环境变量 DSH_COMFYUI_MODEL_ENGINE=off 关闭。 */
export const PILOT_ENV_KEY = 'DSH_COMFYUI_MODEL_ENGINE'

/** 试点默认值与启用/回滚说明（写进报告与代码，便于审查）。 */
export const PILOT_CONFIG = Object.freeze({
  defaultEnabled: true,
  envKey: PILOT_ENV_KEY,
  disableValue: 'off',
  scope: ['comfy_models'],
  note: '关闭后 comfy_models 退回纯旧标签；不影响任何其它工具',
})

/**
 * 判断试点是否启用。
 * @param {object} env 环境变量对象（默认 process.env，测试可注入）
 * @returns {{enabled:boolean, reason:string, source:string}}
 */
export function isPilotEnabled(env = undefined) {
  const source = env === undefined
    ? (typeof process !== 'undefined' && process.env ? process.env : {})
    : (env && typeof env === 'object' ? env : {})
  const raw = source[PILOT_ENV_KEY]
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { enabled: PILOT_CONFIG.defaultEnabled, reason: '未设置环境变量，采用默认值（开启）', source: 'default' }
  }
  const v = raw.trim().toLowerCase()
  if (v === PILOT_CONFIG.disableValue || v === '0' || v === 'false') {
    return { enabled: false, reason: `环境变量 ${PILOT_ENV_KEY}=${raw}，试点已关闭，退回旧行为`, source: 'env' }
  }
  return { enabled: true, reason: `环境变量 ${PILOT_ENV_KEY}=${raw}，试点开启`, source: 'env' }
}

/**
 * 用户/调用方声明了架构时，把声明与文件名证据一起交给新引擎，返回冲突信息。
 * 立场：声明是强证据，但**不静默覆盖**文件名证据的冲突事实 —— 冲突必须能被看到。
 *
 * @param {string} filename
 * @param {string} declaredArchitecture 用户/调用方声明的架构
 * @returns {object} {architecture, confidence, evidenceCount, conflict, unknown, declaredConflict}
 */
export function detectArchitectureWithDeclaration(filename, declaredArchitecture) {
  const name = typeof filename === 'string' ? filename : ''
  const declared = typeof declaredArchitecture === 'string' ? declaredArchitecture.trim() : ''
  const fileNameOnly = detectArchitectureForDisplay(name)
  if (declared === '' || !isKnownArchitecture(declared)) {
    return { ...fileNameOnly, declaredConflict: false }
  }
  try {
    const d = detectModel(name, { userArchitecture: declared })
    const filenameArch = fileNameOnly.architecture
    // 声明与文件名证据指向不同已知架构 → 记录冲突，不静默选一个
    const declaredConflict = isKnownArchitecture(filenameArch)
      && filenameArch !== declared
      && !fileNameOnly.conflict
    return {
      ...fileNameOnly,
      architecture: isKnownArchitecture(d.architecture) ? d.architecture : ARCHITECTURE.UNKNOWN,
      conflict: fileNameOnly.conflict || declaredConflict,
      declaredConflict,
    }
  } catch {
    return { ...fileNameOnly, declaredConflict: false, degraded: true }
  }
}

/**
 * 只对「扩散模型 / 整合包」做架构识别。
 * Text Encoder / VAE / LoRA 没有架构语义（它们是组件而非底模），
 * 对这些目录不跑 detectModel，避免把 patch 文件误标架构。
 */
export const ARCHITECTURE_FOLDERS = Object.freeze(['diffusion_models', 'checkpoints'])

/**
 * 文件名 → 识别结果的内存缓存。
 * 目的：comfy_models 一次调用会对同一批文件名各查一次，反复调用之间也不该重算；
 * 并且绝不因为「想更准」去读模型文件内容（本阶段不读 header）。
 *
 * 键：basename；值：不可变结果对象 + 写入时刻。
 * 失效：TTL 过期，或显式 clearDetectionCache()。
 */
export const DETECTION_CACHE_CONFIG = Object.freeze({
  maxEntries: 512,
  ttlMs: 5 * 60 * 1000,
})

/** @type {Map<string, {value:object, at:number}>} */
const detectionCache = new Map()
const detectionStats = { hits: 0, misses: 0, evictions: 0, expired: 0 }

/** 清空架构识别缓存（测试与回滚用）。 */
export function clearDetectionCache() {
  detectionCache.clear()
}

/** 读缓存统计（只读快照，可序列化）。 */
export function getDetectionCacheStats() {
  return {
    size: detectionCache.size,
    maxEntries: DETECTION_CACHE_CONFIG.maxEntries,
    ttlMs: DETECTION_CACHE_CONFIG.ttlMs,
    ...detectionStats,
  }
}

/**
 * 识别单个模型文件的新引擎结果（精简、可 JSON 序列化、不含路径）。
 * 只读文件名，不读文件内容 —— 不触发 safetensors reader。
 *
 * @param {string} filename 模型文件名
 * @param {object} [options] { now?:number 注入时钟（测试用）, useCache?:boolean 默认 true }
 * @returns {object} {architecture, confidence, evidenceCount, conflict, unknown}
 */
export function detectArchitectureForDisplay(filename, options = {}) {
  const name = typeof filename === 'string' ? filename : ''
  const opts = (options && typeof options === 'object') ? options : {}
  const useCache = opts.useCache !== false
  const now = typeof opts.now === 'number' ? opts.now : Date.now()
  const key = safeBasename(name)

  if (name === '') {
    return { architecture: ARCHITECTURE.UNKNOWN, confidence: { level: 'low', score: null }, evidenceCount: 0, conflict: false, unknown: true }
  }

  if (useCache && key !== '') {
    const hit = detectionCache.get(key)
    if (hit) {
      if (now - hit.at <= DETECTION_CACHE_CONFIG.ttlMs) {
        detectionStats.hits += 1
        return hit.value
      }
      // 过期即失效
      detectionCache.delete(key)
      detectionStats.expired += 1
    }
    detectionStats.misses += 1
  }

  const computed = computeArchitecture(name)
  if (useCache && key !== '') {
    if (detectionCache.size >= DETECTION_CACHE_CONFIG.maxEntries) {
      // 简单 FIFO 淘汰（Map 保插入序）
      const oldest = detectionCache.keys().next()
      if (!oldest.done) {
        detectionCache.delete(oldest.value)
        detectionStats.evictions += 1
      }
    }
    detectionCache.set(key, { value: computed, at: now })
  }
  return computed
}

/** 真正的识别计算（无缓存），异常安全降级为 unknown。PHASE 10：改用 registry（唯一架构来源）。 */
function computeArchitecture(name) {
  try {
    const probe = resolveArchitecture(name)
    return {
      architecture: isKnownArchitecture(probe.architecture) ? probe.architecture : ARCHITECTURE.UNKNOWN,
      confidence: {
        level: probe.confidence ?? 'low',
        score: null,
      },
      // evidenceCount 语义（PHASE 11 目标四澄清）：registry 只吃文件名，证据来源
      // 只有「文件名命中架构规则」这一条，所以它是真实的数量，取值恒为 0 或 1：
      //   命中单一架构 → 1；未命中 → 0；命中多架构（冲突）→ 0（架构保留 unknown）。
      // 它不是布尔伪装成数字；要判断「有没有证据」可直接 `evidenceCount > 0`。
      evidenceCount: probe.known ? 1 : 0,
      conflict: probe.conflict === true,
      unknown: !probe.known,
    }
  } catch {
    // 新引擎异常：安全降级为 unknown，绝不影响旧标签展示
    return { architecture: ARCHITECTURE.UNKNOWN, confidence: { level: 'low', score: null }, evidenceCount: 0, conflict: false, unknown: true, degraded: true }
  }
}

/**
 * 只保留文件名的最后一段（去目录），防止对照记录里出现本机绝对路径。
 * modelIndex 给的本就是相对文件名；这是纵深防御。
 */
export function safeBasename(name) {
  const s = typeof name === 'string' ? name.trim() : ''
  if (s === '') return ''
  const parts = s.split(/[\\/]/).filter((p) => p !== '')
  return parts.length > 0 ? parts[parts.length - 1].slice(0, 512) : ''
}

/**
 * 为一批文件生成「旧标签 + 新架构」的并行对照记录。
 * 旧结果（legacyLabels）与新结果（architecture）各自独立，互不覆盖。
 *
 * @param {string[]} files 文件名列表
 * @param {(f:string)=>string[]} legacyLabelFn 旧引擎标签函数（labelModel）
 * @returns {{records:object[], summary:object}}
 */
export function buildParityRecords(files, legacyLabelFn) {
  const list = Array.isArray(files) ? files.filter((f) => typeof f === 'string') : []
  const records = []
  const summary = { total: 0, known: 0, unknown: 0, conflict: 0, differing: 0 }
  for (const rawFile of list) {
    // 记录里只放 basename：绝不把本机目录结构写进对照日志
    const file = safeBasename(rawFile)
    if (file === '') continue
    let legacyLabels = []
    try {
      legacyLabels = typeof legacyLabelFn === 'function' ? (legacyLabelFn(file) ?? []) : []
    } catch { legacyLabels = [] }
    const modern = detectArchitectureForDisplay(file)
    // 差异判定：旧引擎是否有「架构词」标签而新引擎 unknown，或反之。
    // 只作记录，不判对错。
    const legacyMentionsArch = legacyLabels.some((l) => /文生图|参考图/.test(String(l))) && modern.unknown
    records.push({
      filename: file,
      legacyResult: { labels: legacyLabels.slice(0, 8) },
      modelDescriptor: { architecture: modern.architecture, confidence: modern.confidence },
      architecture: modern.architecture,
      confidence: modern.confidence,
      evidenceCount: modern.evidenceCount,
      conflicts: modern.conflict ? ['架构弱证据冲突，保留 unknown'] : [],
      validationLevel: 'static_analyzed',
      differs: false, // 由下方按规则填充
      differReason: '',
    })
    const r = records[records.length - 1]
    if (modern.unknown && legacyMentionsArch) {
      r.differs = true
      r.differReason = '旧引擎给出用途标签但新引擎架构 unknown（旧标签是用途不是架构，不冲突）'
      summary.differing += 1
    }
    summary.total += 1
    if (modern.unknown) summary.unknown += 1
    else summary.known += 1
    if (modern.conflict) summary.conflict += 1
  }
  return { records, summary }
}

/**
 * 生成给 comfy_models 文本输出用的一行架构后缀（短、不泄漏路径）。
 * unknown 明确写 unknown，绝不写 stable_diffusion/默认架构。
 */
export function architectureTag(modern) {
  if (!modern || typeof modern !== 'object') return ''
  if (modern.unknown) return '架构 unknown'
  const level = modern.confidence?.level
  const conf = level === 'high' ? '高' : level === 'medium' ? '中' : '低'
  return `架构 ${modern.architecture}（置信度${conf}）`
}
