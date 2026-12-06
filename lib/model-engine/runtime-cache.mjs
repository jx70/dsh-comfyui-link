/**
 * lib/model-engine/runtime-cache.mjs —— 可靠的运行环境缓存
 * ============================================================================
 * 职责：缓存 RuntimeInspector 采集到的环境快照，供多次检查复用。
 *
 * 解决第一阶段审计发现的 slimNodesCache 缺陷：
 *   · endpoint 隔离（不同 ComfyUI 实例不共用缓存）
 *   · TTL + 主动失效（invalidate）
 *   · 内容指纹（节点定义 / 模型列表变化即视为陈旧）
 *   · 并发复用（同一时刻的重复采集共享 in-flight promise）
 *   · 采集失败不写入缓存，绝不把失败结果当最新数据
 *
 * 本模块只管缓存，不做采集、不碰主流程、不修改 index.js 的 slimNodesCache。
 * ============================================================================
 */
import { CACHE_STATE } from './runtime-types.mjs'

/** 集中配置。 */
export const CACHE_CONFIG = Object.freeze({
  DEFAULT_TTL_MS: 5 * 60 * 1000, // 5 分钟，与旧 slimNodesCache 一致
})

/** 稳定的内容指纹（不依赖对象键顺序，有限深度，避免把随机值当版本）。 */
export function snapshotFingerprint(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return ''
  const stable = (value, depth = 0) => {
    if (depth > 12) return '"[depth]"'
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return JSON.stringify(value)
    if (typeof value === 'string') return JSON.stringify(value)
    if (Array.isArray(value)) {
      // PHASE 11 修复：不得 `slice(0, 2000)` 截断 —— 超大 object_info（>2000 个节点）
      // 会漏掉第 2001 个之后的节点变化，导致「节点定义变了但指纹没变」的假新鲜。
      // 这里对全部元素做完整哈希；FNV-1a 是 O(n) 单次线性开销，代价可接受。
      return `[${value.map((v) => stable(v, depth + 1)).join(',')}]`
    }
    if (typeof value === 'object') {
      // inspectedAt / cache 等元数据不参与指纹（否则每次都变）
      const skip = new Set(['inspectedAt', 'cache', 'warnings', 'errors', 'evidence'])
      const keys = Object.keys(value).filter((k) => !skip.has(k)).sort()
      return `{${keys.map((k) => `${JSON.stringify(k)}:${stable(value[k], depth + 1)}`).join(',')}}`
    }
    return 'null'
  }
  // 简易字符串哈希（FNV-1a），仅用于变化检测，非加密用途
  const text = stable(snapshot)
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `${hash.toString(16)}-${text.length}`
}

/**
 * 创建运行环境缓存。
 * @param {object} opts {ttlMs?:number, now?:()=>number}
 */
export function createRuntimeCache(opts = {}) {
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : CACHE_CONFIG.DEFAULT_TTL_MS
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now()
  /** @type {Map<string, {snapshot:object, fingerprint:string, createdAt:number}>} */
  const entries = new Map()
  /** @type {Map<string, Promise<object>>} 并发去重的进行中采集 */
  const inflight = new Map()

  const keyOf = (endpoint) => String(endpoint ?? '').trim() || '(default)'

  return {
    /** 读取当前条目（不做 TTL 判断），供诊断。 */
    peek(endpoint) {
      return entries.get(keyOf(endpoint)) ?? null
    },

    /**
     * 取缓存；返回 {state, snapshot, ageMs, fingerprint}。
     * state: fresh | stale | invalidated | none。
     * currentFingerprint 给定时，指纹不符也算 stale（节点/模型变化）。
     */
    get(endpoint, currentFingerprint = null) {
      const entry = entries.get(keyOf(endpoint))
      if (!entry) return { state: CACHE_STATE.NONE, snapshot: null, ageMs: 0, fingerprint: '' }
      const ageMs = Math.max(0, nowFn() - entry.createdAt)
      if (ageMs >= ttlMs) return { state: CACHE_STATE.STALE, snapshot: null, ageMs, fingerprint: entry.fingerprint }
      if (currentFingerprint !== null && currentFingerprint !== entry.fingerprint) {
        return { state: CACHE_STATE.INVALIDATED, snapshot: null, ageMs, fingerprint: entry.fingerprint }
      }
      return { state: CACHE_STATE.FRESH, snapshot: entry.snapshot, ageMs, fingerprint: entry.fingerprint }
    },

    /**
     * 写入采集结果。采集失败（status=unavailable）不写入，避免伪造最新。
     * @returns {boolean} 是否成功写入
     */
    set(endpoint, snapshot) {
      if (!snapshot || typeof snapshot !== 'object') return false
      if (snapshot.status === 'unavailable') return false
      // 至少要成功采到节点或模型之一，才算可用快照
      const hasNodes = Array.isArray(snapshot.nodes?.available) && snapshot.nodes.available.length > 0
      const hasModels = snapshot.models && Object.values(snapshot.models).some((v) => Array.isArray(v?.files) && v.files.length > 0)
      if (!hasNodes && !hasModels) return false
      const fp = snapshotFingerprint(snapshot)
      entries.set(keyOf(endpoint), {
        snapshot: JSON.parse(JSON.stringify(snapshot)), // 存副本，防外部修改
        fingerprint: fp,
        createdAt: nowFn(),
      })
      return true
    },

    /**
     * 主动失效。不给 endpoint 时清空全部。
     */
    invalidate(endpoint = null) {
      if (endpoint === null) {
        const n = entries.size
        entries.clear()
        inflight.clear()
        return n
      }
      const k = keyOf(endpoint)
      const had = entries.delete(k)
      inflight.delete(k)
      return had ? 1 : 0
    },

    /**
     * 取或加载：TTL 内且有缓存直接返回；否则复用 in-flight 或调用 loader。
     * loader 失败时抛出，绝不返回伪造快照。
     * @returns {Promise<object>} 环境快照
     */
    async getOrLoad(endpoint, loader, { force = false } = {}) {
      const k = keyOf(endpoint)
      if (!force) {
        const hit = this.get(endpoint)
        if (hit.state === CACHE_STATE.FRESH) return { ...hit.snapshot, cache: { hit: true, ageMs: hit.ageMs, invalidated: false, endpoint: k } }
      }
      if (inflight.has(k)) {
        const shared = await inflight.get(k)
        return { ...shared, cache: { hit: true, ageMs: 0, invalidated: true, endpoint: k, shared: true } }
      }
      const task = (async () => {
        const snapshot = await loader()
        this.set(endpoint, snapshot)
        return snapshot
      })()
      inflight.set(k, task)
      try {
        const snapshot = await task
        return { ...snapshot, cache: { hit: false, ageMs: 0, invalidated: force, endpoint: k } }
      } finally {
        inflight.delete(k)
      }
    },

    /** 当前缓存条目数（诊断用）。 */
    size() { return entries.size },
  }
}
