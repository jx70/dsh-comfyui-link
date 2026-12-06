/**
 * lib/model-engine/runtime-inspector.mjs —— ComfyUI 动态运行环境检查引擎
 * ============================================================================
 * 职责：回答「当前 ComfyUI 环境实际有什么、支持什么节点、节点定义是什么」。
 *   不替模型做架构/依赖推断；不接主流程；不改旧接口。
 *
 * 统一入口：
 *   inspectRuntime(options, environment) → 环境快照
 *   inspectNodeCompatibility(workflow, snapshot) → 逐节点兼容性
 *   runtimeToEvidence(snapshot) → 可注入 ModelDetector 的证据对象
 *   getRuntimeSnapshot / invalidateRuntimeCache / refreshRuntimeSnapshot → 缓存包装
 *
 * 数据获取采用依赖注入（client / rawFetch），便于测试且不重复实现项目已有请求：
 *   · 有 client.objectInfo/systemStats 就复用；
 *   · /models/{folder} 用 rawFetch（或注入的 fetch）以区分「成功空列表」与「请求失败」——
 *     项目旧 client.models() 在 404/400 时返回 []，会混同失败与空列表，故不复用它。
 * ============================================================================
 */
import { RUNTIME_STATUS, FETCH_STATUS, NODE_STATUS, ISSUE_LEVEL, RUNTIME_EVIDENCE_SOURCE, MODEL_FOLDER_FIELDS } from './runtime-types.mjs'
import { normalizeObjectInfo, normalizeModelList, normalizeInputSpec } from './runtime-normalizer.mjs'
import { createRuntimeCache } from './runtime-cache.mjs'

const FOLDERS = Object.keys(MODEL_FOLDER_FIELDS)

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}
function safeStr(v, fallback = '') {
  return typeof v === 'string' ? v.slice(0, 2048) : fallback
}
function errorMessage(error) {
  if (!error) return ''
  if (typeof error === 'string') return safeStr(error)
  return safeStr(error?.message ?? error?.detail ?? String(error))
}

/**
 * 通过注入的 fetcher 请求 /models/{folder}，保留 HTTP 状态以区分失败与空。
 * @returns {Promise<{ok:true, list:string[]} | {ok:false, error:string, status:number|null}>}
 */
async function fetchModelFolder(fetcher, baseUrl, folder, signal) {
  const url = `${String(baseUrl ?? '').replace(/\/$/, '')}/models/${encodeURIComponent(folder)}`
  try {
    const res = await fetcher(url, { signal })
    if (res && typeof res.ok === 'boolean' && !res.ok) {
      return { ok: false, error: `HTTP ${res.status}`, status: typeof res.status === 'number' ? res.status : null }
    }
    let data
    if (res && typeof res.json === 'function') data = await res.json()
    else if (res && typeof res.text === 'function') data = JSON.parse(await res.text())
    else data = res
    if (!Array.isArray(data)) return { ok: false, error: '返回结构不是数组', status: res?.status ?? 200 }
    return { ok: true, list: data.filter((x) => typeof x === 'string'), status: res?.status ?? 200 }
  } catch (error) {
    return { ok: false, error: errorMessage(error), status: null }
  }
}

/** 从 systemStats 里保守提取版本/系统/设备信息（缺失给 null，不编造）。 */
function normalizeSystemStats(stats) {
  if (!isPlainObject(stats)) return { connected: false, version: null, system: null, device: null }
  const system = isPlainObject(stats.system) ? stats.system : {}
  const dev = Array.isArray(stats.devices) && isPlainObject(stats.devices[0]) ? stats.devices[0] : null
  const version = typeof system.comfyui_version === 'string' ? safeStr(system.comfyui_version) : null
  const sysOut = {
    python_version: typeof system.python_version === 'string' ? safeStr(system.python_version) : null,
    comfyui_version: version,
    // 不把整个 system 原样带入（可能含本机路径），只保留少量安全字段
    os: typeof system.os === 'string' ? safeStr(system.os) : null,
  }
  const device = dev ? {
    name: typeof dev.name === 'string' ? safeStr(dev.name) : null,
    vram_total: typeof dev.vram_total === 'number' && Number.isFinite(dev.vram_total) ? dev.vram_total : null,
    vram_free: typeof dev.vram_free === 'number' && Number.isFinite(dev.vram_free) ? dev.vram_free : null,
  } : null
  return { connected: true, version, system: sysOut, device }
}

/**
 * 采集一次运行环境快照（不做缓存）。
 *
 * @param {object} options
 *   - client: 可选，含 objectInfo(opts) / systemStats(opts) 的 ComfyUI client
 *   - rawFetch: 可选，(url, init)=>Response；用于 /models 区分失败与空
 *   - baseUrl: 地址字符串（用于缓存隔离与 URL 拼接）
 *   - timeoutMs: 单次请求超时
 *   - signal: 外部取消信号
 * @param {object} environment 预留（本阶段不强制使用）
 * @returns {Promise<object>} 环境快照
 */
export async function inspectRuntime(options = {}, environment = {}) {
  const client = isPlainObject(options.client) ? options.client : null
  const rawFetch = typeof options.rawFetch === 'function' ? options.rawFetch : null
  const baseUrl = safeStr(options.baseUrl ?? (client?.baseUrl ?? ''))
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 20000
  const signal = options.signal
  const warnings = []
  const errors = []
  const evidence = []
  const inspectedAt = new Date().toISOString()

  // ── 1. 节点定义：优先复用 client.objectInfo ──────────────────────────
  let nodesData = { definitions: {}, available: [], warnings: [], unknownStructures: [] }
  let objectInfoOk = false
  if (client && typeof client.objectInfo === 'function') {
    try {
      const raw = await client.objectInfo({ signal })
      nodesData = normalizeObjectInfo(raw)
      objectInfoOk = isPlainObject(raw) && Object.keys(raw).length > 0
      warnings.push(...nodesData.warnings)
    } catch (error) {
      warnings.push(`/object_info 采集失败：${errorMessage(error)}`)
    }
  } else {
    warnings.push('没有可用的 client.objectInfo，节点定义不可用')
  }
  evidence.push({
    source: RUNTIME_EVIDENCE_SOURCE.OBJECT_INFO,
    status: objectInfoOk ? FETCH_STATUS.OK : FETCH_STATUS.FAILED,
    detail: objectInfoOk ? `取得 ${nodesData.available.length} 个节点定义，保留枚举/默认值/类型` : '节点定义未取得',
  })

  // ── 2. 系统状态 ──────────────────────────────────────────────────────
  let sys = { connected: false, version: null, system: null, device: null }
  let systemOk = false
  if (client && typeof client.systemStats === 'function') {
    try {
      const stats = await client.systemStats({ signal })
      sys = normalizeSystemStats(stats)
      systemOk = sys.connected
      if (!sys.version) warnings.push('ComfyUI 未提供版本信息（version=null）')
    } catch (error) {
      warnings.push(`/system_stats 采集失败：${errorMessage(error)}`)
    }
  } else {
    warnings.push('没有可用的 client.systemStats，运行状态未知')
  }
  evidence.push({
    source: RUNTIME_EVIDENCE_SOURCE.SYSTEM_STATS,
    status: systemOk ? FETCH_STATUS.OK : FETCH_STATUS.FAILED,
    detail: systemOk ? '取得运行状态' : '运行状态未取得',
  })

  // ── 3. 模型目录：用 rawFetch 区分成功空列表与失败 ──────────────────────
  const models = {}
  const modelEvidence = []
  for (const folder of FOLDERS) {
    const field = MODEL_FOLDER_FIELDS[folder]
    if (!rawFetch) {
      models[field] = normalizeModelList({ ok: false, error: '没有可用的 rawFetch，无法采集模型目录' })
      modelEvidence.push({ folder, status: FETCH_STATUS.FAILED, count: 0 })
      continue
    }
    const outcome = await fetchModelFolder(rawFetch, baseUrl, folder, signal)
    const normalized = normalizeModelList(outcome)
    models[field] = normalized
    modelEvidence.push({ folder, status: normalized.status, count: normalized.files.length, error: normalized.error })
    if (normalized.status === FETCH_STATUS.FAILED || normalized.status === FETCH_STATUS.UNSUPPORTED) {
      warnings.push(`模型目录 ${folder} 采集失败：${normalized.error}（不代表目录为空）`)
    }
    if (normalized.duplicates.length > 0) {
      warnings.push(`模型目录 ${folder} 有 ${normalized.duplicates.length} 个重复文件名，已去重`)
    }
  }
  evidence.push({ source: RUNTIME_EVIDENCE_SOURCE.MODELS, detail: modelEvidence })

  // ── 4. 汇总状态 ──────────────────────────────────────────────────────
  const modelCallsOk = modelEvidence.filter((m) => m.status === FETCH_STATUS.OK || m.status === FETCH_STATUS.EMPTY).length
  const modelCallsTotal = modelEvidence.length
  const allFailed = !objectInfoOk && !systemOk && modelCallsOk === 0
  const allOk = objectInfoOk && systemOk && modelCallsOk === modelCallsTotal
  const status = allFailed ? RUNTIME_STATUS.UNAVAILABLE
    : (allOk ? RUNTIME_STATUS.READY : RUNTIME_STATUS.PARTIAL)
  if (status === RUNTIME_STATUS.UNAVAILABLE) {
    errors.push('ComfyUI 运行环境不可用：节点、系统与模型目录均未取得')
  }

  return {
    status,
    inspectedAt,
    runtime: {
      connected: sys.connected,
      version: sys.version,
      system: sys.system,
      device: sys.device,
      baseUrl,
    },
    nodes: {
      available: nodesData.available,
      unavailable: nodesData.unknownStructures,
      definitions: nodesData.definitions,
    },
    models,
    capabilities: [], // 环境能力留空：本阶段不把节点存在转成模型能力/依赖
    evidence,
    warnings,
    errors,
    cache: { hit: false, ageMs: 0, invalidated: false },
  }
}

/**
 * 节点兼容性检查：逐节点对照运行时节点定义。
 * 只回答结构问题；不因节点存在认定兼容，也不因定义缺失认定不兼容。
 *
 * @param {object} workflow API 格式图 {id:{class_type,inputs}}
 * @param {object} snapshot inspectRuntime 的返回
 * @returns {{results:Array<{nodeId,classType,status,issues,evidence}>, summary:object}}
 */
export function inspectNodeCompatibility(workflow, snapshot) {
  const results = []
  if (!isPlainObject(workflow)) {
    return { results, summary: { total: 0, compatible: 0, incompatible: 0, unknown: 0, needs_confirmation: 0 }, warning: '工作流不是 API 格式对象' }
  }
  const defs = isPlainObject(snapshot?.nodes?.definitions) ? snapshot.nodes.definitions : {}
  const available = new Set(Array.isArray(snapshot?.nodes?.available) ? snapshot.nodes.available : [])

  for (const [nodeId, node] of Object.entries(workflow)) {
    if (nodeId === '__proto__' || nodeId === 'constructor' || nodeId === 'prototype') continue
    const classType = typeof node?.class_type === 'string' ? node.class_type : ''
    const inputs = isPlainObject(node?.inputs) ? node.inputs : {}
    const issues = []
    const ev = []
    let status = NODE_STATUS.COMPATIBLE

    if (classType === '') {
      status = NODE_STATUS.INCOMPATIBLE
      issues.push({ level: ISSUE_LEVEL.ERROR, code: 'NO_CLASS_TYPE', message: `节点 ${nodeId} 缺 class_type` })
    } else if (!available.has(classType) || !isPlainObject(defs[classType])) {
      // 节点定义不可获取 ≠ 节点不存在 ≠ 不兼容；保守标 unknown
      status = NODE_STATUS.UNKNOWN
      issues.push({ level: ISSUE_LEVEL.INFO, code: 'NODE_DEFINITION_UNAVAILABLE', message: `本机没有 ${classType} 的节点定义，无法确认兼容性` })
      ev.push({ source: RUNTIME_EVIDENCE_SOURCE.NODE_COMPATIBILITY, status: 'unavailable', classType })
    } else {
      const def = defs[classType]
      // 1. required 参数缺失
      for (const key of Object.keys(isPlainObject(def.required) ? def.required : {})) {
        if (!Object.prototype.hasOwnProperty.call(inputs, key) || inputs[key] === undefined || inputs[key] === '') {
          issues.push({ level: ISSUE_LEVEL.ERROR, code: 'MISSING_REQUIRED', message: `${classType}.${key} 缺必需输入` })
        }
      }
      // 2. 枚举值合法性 + 类型基础校验（只查标量，连线引用 ["id",slot] 跳过）
      const allSpecs = { ...(isPlainObject(def.required) ? def.required : {}), ...(isPlainObject(def.optional) ? def.optional : {}) }
      for (const [key, value] of Object.entries(inputs)) {
        const spec = allSpecs[key]
        if (!spec) continue // 未知参数：不擅自判错（版本差异）
        if (Array.isArray(value) && value.length === 2 && (typeof value[0] === 'string' || typeof value[0] === 'number')) continue // 连线
        const enums = Array.isArray(spec.enumValues) ? spec.enumValues : []
        if (enums.length > 0 && !enums.includes(value)) {
          issues.push({
            level: ISSUE_LEVEL.ERROR, code: 'ENUM_MISMATCH',
            message: `${classType}.${key} 的值 ${JSON.stringify(value)} 不在允许的枚举内`,
          })
        } else if (spec.type === 'INT' && !(typeof value === 'number' && Number.isInteger(value))) {
          issues.push({ level: ISSUE_LEVEL.ERROR, code: 'TYPE_MISMATCH', message: `${classType}.${key} 应为整数` })
        } else if (spec.type === 'FLOAT' && !(typeof value === 'number' && Number.isFinite(value))) {
          issues.push({ level: ISSUE_LEVEL.ERROR, code: 'TYPE_MISMATCH', message: `${classType}.${key} 应为数值` })
        } else if (spec.type === 'BOOLEAN' && typeof value !== 'boolean') {
          issues.push({ level: ISSUE_LEVEL.ERROR, code: 'TYPE_MISMATCH', message: `${classType}.${key} 应为布尔值` })
        } else if (spec.type === 'STRING' && typeof value !== 'string') {
          issues.push({ level: ISSUE_LEVEL.WARN, code: 'TYPE_MISMATCH', message: `${classType}.${key} 期望字符串，实际 ${typeof value}` })
        }
      }
      // 3. 输出类型可取得性
      if (!Array.isArray(def.outputTypes) || def.outputTypes.length === 0) {
        issues.push({ level: ISSUE_LEVEL.INFO, code: 'NO_OUTPUT_TYPES', message: `${classType} 没有声明输出类型` })
      }
      const hasError = issues.some((i) => i.level === ISSUE_LEVEL.ERROR)
      const hasWarn = issues.some((i) => i.level === ISSUE_LEVEL.WARN)
      status = hasError ? NODE_STATUS.INCOMPATIBLE
        : (hasWarn ? NODE_STATUS.NEEDS_CONFIRMATION : NODE_STATUS.COMPATIBLE)
      ev.push({ source: RUNTIME_EVIDENCE_SOURCE.NODE_COMPATIBILITY, status: 'checked', classType })
    }
    results.push({ nodeId: String(nodeId), classType, status, issues, evidence: ev })
  }

  const summary = { total: results.length, compatible: 0, incompatible: 0, unknown: 0, needs_confirmation: 0 }
  for (const r of results) {
    if (r.status === NODE_STATUS.COMPATIBLE) summary.compatible += 1
    else if (r.status === NODE_STATUS.INCOMPATIBLE) summary.incompatible += 1
    else if (r.status === NODE_STATUS.UNKNOWN) summary.unknown += 1
    else summary.needs_confirmation += 1
  }
  return { results, summary }
}

/**
 * 把运行时快照转成可追溯的证据对象（供未来注入 ModelDetector / 兼容性分析）。
 * 关键：节点/模型存在只作证据，architecture 恒为 null，绝不确认架构。
 */
export function runtimeToEvidence(snapshot) {
  if (!isPlainObject(snapshot)) return []
  const out = []
  if (Array.isArray(snapshot.nodes?.available)) {
    out.push({
      source: RUNTIME_EVIDENCE_SOURCE.OBJECT_INFO,
      strength: 'weak',
      value: snapshot.nodes.available.slice(0, 200),
      detail: '本机可用节点清单（节点存在不代表模型架构或依赖）',
      architecture: null,
    })
  }
  for (const [field, entry] of Object.entries(isPlainObject(snapshot.models) ? snapshot.models : {})) {
    out.push({
      source: RUNTIME_EVIDENCE_SOURCE.MODELS,
      strength: 'weak',
      value: { field, status: entry?.status, count: Array.isArray(entry?.files) ? entry.files.length : 0 },
      detail: '本机模型目录状态（存在不代表适用于当前模型）',
      architecture: null,
    })
  }
  if (snapshot.runtime?.version !== null && snapshot.runtime?.version !== undefined) {
    out.push({
      source: RUNTIME_EVIDENCE_SOURCE.SYSTEM_STATS,
      strength: 'weak',
      value: snapshot.runtime.version,
      detail: 'ComfyUI 版本信息',
      architecture: null,
    })
  }
  return out
}

/**
 * 创建带缓存的 RuntimeInspector 实例。
 * @param {object} opts {ttlMs?:number, client?, rawFetch?, baseUrl?, timeoutMs?}
 */
export function createRuntimeInspector(opts = {}) {
  const cache = createRuntimeCache({ ttlMs: opts.ttlMs })
  const baseOpts = {
    client: opts.client,
    rawFetch: opts.rawFetch,
    baseUrl: opts.baseUrl ?? opts.client?.baseUrl ?? '',
    timeoutMs: opts.timeoutMs,
  }
  return {
    cache,
    /** 取快照（TTL 内复用）。 */
    async getRuntimeSnapshot({ signal, force = false, environment = {} } = {}) {
      return cache.getOrLoad(baseOpts.baseUrl, () => inspectRuntime({ ...baseOpts, signal }, environment), { force })
    },
    /** 主动失效。 */
    invalidateRuntimeCache() { return cache.invalidate() },
    /** 强制刷新。 */
    async refreshRuntimeSnapshot({ signal, environment = {} } = {}) {
      cache.invalidate()
      return this.getRuntimeSnapshot({ signal, force: true, environment })
    },
  }
}
