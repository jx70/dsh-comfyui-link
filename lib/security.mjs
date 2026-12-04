/**
 * lib/security.mjs —— 安全原语（Security Layer）
 * ============================================================================
 * 集中放置全仓共用的安全判断，避免「同一类校验散落各处、改一处漏一处」。
 * 本文件零依赖、零 I/O、纯函数，可脱离 DSH 单独测。
 *
 * 覆盖三类风险：
 *   1. 原型污染 —— 工作流节点 id 直接来自外部 JSON，`__proto__`/`constructor`/
 *      `prototype` 会走对象原型链（comfy.mjs / format-adapter.mjs / inspector.mjs
 *      里多处 `graph[id] = ...` / `graph[id]`）。统一用 null-prototype 表 +
 *      hasOwn 判定 + 节点 id 白名单挡住。
 *   2. 文件名 / 子目录 —— 纯文件名白名单（拒 `..` `/` `\` 前导 `.` **以及 NTFS
 *      ADS 的 `:`**）；子目录拒 `..` `\` 前导 `/` 与 `:`。
 *   3. 日志 / 回显脱敏 —— 底层错误串里常带 baseUrl、本机绝对路径、模型文件名，
 *      进模型上下文前统一 redact。
 * ============================================================================
 */

/** 命中这些 key 就走对象原型链，绝不允许作为节点 id。 */
const UNSAFE_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** 判断一个 key 是否可作为安全的对象自有属性名（不落到原型链）。 */
export function isSafeNodeId(id) {
  const s = typeof id === 'string' ? id.trim() : ''
  if (s.length === 0 || s.length > 512) return false
  if (UNSAFE_PROTO_KEYS.has(s)) return false
  return true
}

/**
 * 校验工作流节点 id：非法时抛 ComfyError(code='GRAPH') 风格的 Error。
 * 这里不 import comfy.mjs（避免反向依赖），抛普通 Error，由调用方决定要不要包。
 * @param {string} id 节点 id
 * @param {string} label 报错上下文（如 graph key、prompt_node 参数）
 */
export function assertSafeNodeId(id, label = '节点 id') {
  if (!isSafeNodeId(id)) {
    throw new Error(`${label} 非法：空值或保留了原型链关键字（__proto__/constructor/prototype）`)
  }
  return String(id).trim()
}

/** 建一个 null-prototype 的空对象，用来收集外部来的键值，杜绝原型污染。 */
export function safeNodeTable() {
  return Object.create(null)
}

/** 安全地判断对象自有属性（不触发原型链）。 */
export function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

/**
 * 把外部 API 图重建为 null-prototype 节点表（浅拷贝节点 + 深拷贝 inputs）。
 * 非法节点 id 直接抛错，绝不静默吞掉。供 comfy.mjs / format-adapter 复用。
 * @param {object} graph API 格式图：{ 节点id: { class_type, inputs } }
 * @param {(id:string, node:object)=>void} [onNode] 每个合法节点回调（可选）
 */
export function sanitizeGraph(graph, onNode) {
  if (graph === null || typeof graph !== 'object' || Array.isArray(graph)) {
    throw new Error('graph 必须是一个对象')
  }
  const out = safeNodeTable()
  for (const [id, node] of Object.entries(graph)) {
    assertSafeNodeId(id, `节点 id`)
    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      throw new Error(`graph[${id}] 不是节点对象`)
    }
    if (typeof node.class_type !== 'string' || node.class_type.length === 0) {
      throw new Error(`graph[${id}] 缺 class_type`)
    }
    if (node.inputs === null || typeof node.inputs !== 'object' || Array.isArray(node.inputs)) {
      throw new Error(`graph[${id}].inputs 必须是对象`)
    }
    // inputs 用普通对象即可（键是 ComfyUI 参数名，不会出现 __proto__），
    // 但为一致性也建 null-prototype，杜绝参数名 `__proto__` 的注入面。
    const inputs = safeNodeTable()
    for (const [k, v] of Object.entries(node.inputs)) inputs[k] = v
    const copy = { ...node, inputs }
    out[id] = copy
    if (typeof onNode === 'function') onNode(id, copy)
  }
  return out
}

/**
 * 纯文件名白名单：只接受「不包含路径分隔符 / 穿越 / 隐藏点 / NTFS ADS 冒号」的
 * 单个文件名。失败返回 ''（调用方据此拒绝）。
 * 注意：本函数与 workspace-store 的 safeFilename 保持语义一致（它拒绝 `:`），
 * 这里是独立副本，避免 security.mjs 与 store 互相 import。
 */
export function assertSafeFilename(name) {
  const s = String(name ?? '').trim()
  if (!s || s.length > 512) return ''
  if (s.includes('..') || s.includes('/') || s.includes('\\') || s.startsWith('.')) return ''
  if (s.includes(':')) return '' // NTFS 备用数据流（ADS）：file.txt:stream
  return s
}

/** 子目录白名单：拒 `..` / `\` / 前导 `/` / `:`；返回布尔。 */
export function assertSafeSubfolder(subfolder) {
  const s = typeof subfolder === 'string' ? subfolder : ''
  if (s === '') return true
  if (s.includes('..') || s.includes('\\') || s.startsWith('/') || s.includes(':')) return false
  return true
}

/**
 * 日志/回显脱敏：去掉绝对路径、盘符路径、UNC、常见用户目录、token/key。
 * 用于把底层错误串（含 baseUrl、本机路径）在进模型上下文前洗一遍。
 * 保守策略：命中即替换成占位符，宁多勿漏。
 */
export function redactLog(message) {
  let s = String(message ?? '')
  s = s.replace(/[A-Za-z]:[\\/][^\s"'<>|]+/g, '[路径已脱敏]')
  s = s.replace(/\\\\[^\\/\s]+(?:\\[^\\/\s]+)+/g, '[路径已脱敏]')
  s = s.replace(/(?:[A-Za-z]:)?[\\/](?:Users|home|Documents|Desktop|Downloads|tmp|Temp|mnt|media|var|opt|etc)[\\/][^\s"'<>|]+/gi, '[路径已脱敏]')
  s = s.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, '[已脱敏]')
  return s
}
