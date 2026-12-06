/**
 * lib/model-engine/safetensors-reader.mjs —— safetensors header 的安全只读读取
 * ============================================================================
 * 职责（只读、零执行、零外部依赖）：
 *   只读取 safetensors 文件的「8 字节长度字段 + JSON header」，解析出
 *   metadata 与 tensor 结构信息（name/dtype/shape/data_offsets）。
 *   绝不读取权重数据、绝不 mmap、绝不反序列化张量、绝不执行模型文件、绝不启动外部程序。
 *
 * safetensors 格式（https://github.com/huggingface/safetensors）：
 *   [0..8)   little-endian uint64 = JSON header 的字节长度 N
 *   [8..8+N) UTF-8 JSON header: { "__metadata__"?: {...}, "<tensor name>": {dtype, shape, data_offsets} }
 *   [8+N..)  张量权重数据（本模块永远不碰）
 *
 * 安全上限集中在 LIMITS，集中配置，避免多处不同阈值。
 * 路径安全复用项目既有机制（绝对路径 + 目录白名单 + realpath 边界 + lstat 拒符号链接）。
 * ============================================================================
 */
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'

/** 集中安全上限（改这里，不要散落各处）。 */
export const LIMITS = Object.freeze({
  /** header JSON 最大字节数（超过直接拒绝，不分配内存读剩余内容）。 */
  MAX_HEADER_BYTES: 2 * 1024 * 1024, // 2 MiB
  /** 只接受 .safetensors 扩展名。 */
  ALLOWED_EXT: '.safetensors',
  /** JSON 最大解析深度。 */
  MAX_JSON_DEPTH: 24,
  /** tensor 条目最大数量。 */
  MAX_TENSOR_ENTRIES: 20000,
  /** 单个 tensor shape 最大维度数。 */
  MAX_SHAPE_DIMS: 8,
  /** 单个字符串最大长度（tensor 名 / metadata 值）。 */
  MAX_STRING_CHARS: 4096,
  /** 文件路径最大长度。 */
  MAX_PATH_CHARS: 1024,
})

const isDirInside = (dir, parent) => dir === parent || dir.startsWith(parent + sep)

/** 计算对象最大嵌套深度（数组/对象都算一层），超限时返回 Infinity。 */
function jsonDepth(value, depth = 0, seen = new WeakSet()) {
  if (depth > LIMITS.MAX_JSON_DEPTH) return depth
  if (value === null || typeof value !== 'object') return depth
  if (seen.has(value)) return Infinity
  seen.add(value)
  let max = depth
  for (const child of Object.values(value)) {
    max = Math.max(max, jsonDepth(child, depth + 1, seen))
    if (max > LIMITS.MAX_JSON_DEPTH) return max
  }
  seen.delete(value)
  return max
}

/**
 * 校验并规范化模型文件路径。
 * - 只接受绝对路径；
 * - 拒 URL / NUL / 超长；
 * - 只接受 .safetensors；
 * - lstat 原始路径即拒符号链接；
 * - realpath 后必须落在 roots 之一内（roots 也 realpath）。
 * @returns {Promise<{ok:true, path:string} | {ok:false, error:string}>}
 */
export async function resolveSafeModelPath(path, roots = []) {
  const raw = typeof path === 'string' ? path.trim() : ''
  if (!raw) return { ok: false, error: '模型文件路径为空' }
  if (raw.length > LIMITS.MAX_PATH_CHARS) return { ok: false, error: '模型文件路径过长' }
  if (raw.includes('\0')) return { ok: false, error: '模型文件路径含非法字符' }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) return { ok: false, error: '只接受本地文件路径，不接受 URL' }
  if (!isAbsolute(raw)) return { ok: false, error: '请用绝对路径（safetensors 文件的完整路径）' }
  if (!raw.toLowerCase().endsWith(LIMITS.ALLOWED_EXT)) return { ok: false, error: `只接受 ${LIMITS.ALLOWED_EXT} 文件` }

  // 先 lstat 原始路径：realpath 会把符号链接解析成目标，之后再 lstat 就查不出链接，
  // 所以必须在 realpath 之前判（与 safe-json-file.mjs 一致）。
  let rawInfo
  try {
    rawInfo = await lstat(raw)
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, error: '文件不存在' }
    if (error?.code === 'EACCES' || error?.code === 'EPERM') return { ok: false, error: '文件权限不足' }
    return { ok: false, error: '文件不可读' }
  }
  if (rawInfo.isSymbolicLink()) return { ok: false, error: '拒绝符号链接指向的模型文件' }
  if (!rawInfo.isFile()) return { ok: false, error: '不是普通文件' }

  let candidate
  try {
    candidate = await realpath(raw)
  } catch (error) {
    if (error?.code === 'ELOOP') return { ok: false, error: '拒绝符号链接指向的模型文件' }
    return { ok: false, error: '文件不可读' }
  }
  const allowed = []
  for (const item of (Array.isArray(roots) ? roots : [])) {
    if (typeof item !== 'string' || !isAbsolute(item)) continue
    try { allowed.push(await realpath(item)) } catch { /* 白名单目录不存在就跳过 */ }
  }
  if (allowed.length === 0) return { ok: false, error: '没有可用的模型目录白名单，拒绝读取任意路径' }
  if (!allowed.some((root) => isDirInside(candidate, root))) {
    return { ok: false, error: '模型文件不在允许的模型目录内' }
  }
  return { ok: true, path: candidate }
}

/** 从 buffer 的前 8 字节读 header 长度（little-endian uint64）。 */
export function readHeaderLength(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return null
  // Node 的 readBigUInt64LE 非 0n，且必须 <= Number.MAX_SAFE_INTEGER 才安全转 number
  const big = buffer.readBigUInt64LE(0)
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null
  const n = Number(big)
  if (n <= 0 || n > LIMITS.MAX_HEADER_BYTES) return null
  return n
}

/**
 * 安全读取 safetensors header（只读前 8 + N 字节，绝不读权重）。
 * @param {object} opts
 * @param {string} opts.path 绝对路径（必须在 roots 白名单内）
 * @param {string[]} [opts.roots] 允许的模型目录（绝对路径）
 * @returns {Promise<{ok:true, header:object, metadata:object, tensors:object[], meta:{headerBytes,size}} |
 *                   {ok:false, error:string, warnings:string[]}>}
 */
export async function readSafetensorsHeader({ path, roots = [] } = {}) {
  const warnings = []
  const located = await resolveSafeModelPath(path, roots)
  if (!located.ok) return { ok: false, error: located.error, warnings }

  let handle
  try {
    handle = await open(located.path, 'r')
    // 文件大小：header + 权重，文件至少要 8 字节
    const stat = await handle.stat()
    if (stat.size < 8) {
      return { ok: false, error: '文件太短，不是合法的 safetensors', warnings }
    }
    // 先读 8 字节长度字段
    const lenBuf = Buffer.alloc(8)
    const lenRead = await handle.read(lenBuf, 0, 8, 0)
    if (lenRead?.bytesRead !== 8) {
      return { ok: false, error: '读取 header 长度失败（文件被替换或读取中断）', warnings }
    }
    const headerBytes = readHeaderLength(lenBuf)
    if (headerBytes === null) {
      return { ok: false, error: `header 长度非法或超过上限（${LIMITS.MAX_HEADER_BYTES} 字节）`, warnings }
    }
    // 文件必须至少包含 8 + headerBytes，否则 header 被截断
    if (stat.size < 8 + headerBytes) {
      return { ok: false, error: 'header JSON 被截断（文件不完整）', warnings }
    }
    // 只读 header 本身，绝不读 8+N 之后的内容
    const jsonBuf = Buffer.alloc(headerBytes)
    const jsonRead = await handle.read(jsonBuf, 0, headerBytes, 8)
    if (jsonRead?.bytesRead !== headerBytes) {
      return { ok: false, error: '读取 header JSON 失败（文件被替换或读取中断）', warnings }
    }
    let raw
    try {
      raw = JSON.parse(jsonBuf.toString('utf8').replace(/^\uFEFF/, ''))
    } catch {
      return { ok: false, error: 'header JSON 格式错误', warnings }
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'header 顶层不是对象', warnings }
    }
    if (jsonDepth(raw) > LIMITS.MAX_JSON_DEPTH) {
      return { ok: false, error: 'header JSON 嵌套过深', warnings }
    }

    // 拆分 __metadata__ 与 tensor 条目
    const metadata = {}
    if (Object.prototype.hasOwnProperty.call(raw, '__metadata__')) {
      const meta = raw.__metadata__
      if (meta !== null && typeof meta === 'object' && !Array.isArray(meta)) {
        for (const [k, v] of Object.entries(meta)) {
          if (typeof v === 'string') metadata[k] = v.slice(0, LIMITS.MAX_STRING_CHARS)
          else if (typeof v === 'number' && Number.isFinite(v)) metadata[k] = v
          else if (typeof v === 'boolean') metadata[k] = v
          // 复杂结构丢弃，不进 descriptor
        }
      } else {
        warnings.push('__metadata__ 不是对象，已忽略')
      }
    }
    const tensors = []
    let count = 0
    for (const [name, entry] of Object.entries(raw)) {
      if (name === '__metadata__') continue
      count += 1
      if (count > LIMITS.MAX_TENSOR_ENTRIES) {
        warnings.push(`tensor 条目超过上限（${LIMITS.MAX_TENSOR_ENTRIES}），其余已忽略`)
        break
      }
      if (name.length > LIMITS.MAX_STRING_CHARS) {
        warnings.push('存在超长 tensor 名称，已跳过该条目')
        continue
      }
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        warnings.push(`tensor「${name.slice(0, 60)}」条目结构异常，已跳过`)
        continue
      }
      const shape = Array.isArray(entry.shape) ? entry.shape : []
      if (shape.length > LIMITS.MAX_SHAPE_DIMS) {
        warnings.push(`tensor「${name.slice(0, 60)}」shape 维度超过上限，已截断`)
      }
      const cleanShape = shape.slice(0, LIMITS.MAX_SHAPE_DIMS).map((d) => (
        typeof d === 'number' && Number.isInteger(d) && d >= 0 ? d : 0
      ))
      tensors.push({
        name,
        dtype: typeof entry.dtype === 'string' ? entry.dtype.slice(0, 64) : '',
        shape: cleanShape,
        data_offsets: Array.isArray(entry.data_offsets) && entry.data_offsets.length === 2
          ? entry.data_offsets.map((d) => (typeof d === 'number' && Number.isFinite(d) ? d : 0))
          : null,
      })
    }
    return {
      ok: true,
      header: raw,
      metadata,
      tensors,
      meta: { headerBytes, size: stat.size },
      warnings,
    }
  } catch (error) {
    // 任何读取异常都安全降级，不崩溃
    return { ok: false, error: `读取模型 header 失败：${error?.code ?? error?.message ?? '未知错误'}`, warnings }
  } finally {
    if (handle) {
      try { await handle.close() } catch { /* 关闭失败不影响结果 */ }
    }
  }
}
