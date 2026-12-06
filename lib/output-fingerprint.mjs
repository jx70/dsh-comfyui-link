/**
 * lib/output-fingerprint.mjs —— 输出文件 SHA256 指纹（PHASE17）
 * ============================================================================
 * 职责：给「真实生成证据」提供可复核的内容指纹。
 *
 * 设计约束：
 *   - 大文件（例如 6.9GB 的 checkpoint）必须走流式 hash，不能 readFile 一次性载入。
 *   - 这里是纯工具层，不做路径安全判定；路径白名单/realpath 由调用方负责。
 *   - 输入字节的 hash 与磁盘文件的 hash 用同一算法，便于 PHASE13 历史任务复核。
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'

const DEFAULT_ALGORITHM = 'sha256'
const DEFAULT_CHUNK = 8 * 1024 * 1024

/** 计算内存字节的指纹。 */
export function hashBytes(bytes, { algorithm = DEFAULT_ALGORITHM } = {}) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    return { algorithm, digest: '', bytes: 0, ok: false }
  }
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const digest = createHash(algorithm).update(buf).digest('hex')
  return { algorithm, digest, bytes: buf.length, ok: true }
}

/** 把任意 Readable 流按块喂给 hash，不把整个文件读进内存。 */
export async function hashReadable(readable, { algorithm = DEFAULT_ALGORITHM } = {}) {
  if (!readable || typeof readable[Symbol.asyncIterator] !== 'function') {
    return { algorithm, digest: '', bytes: 0, ok: false }
  }
  const hash = createHash(algorithm)
  let bytes = 0
  try {
    for await (const chunk of readable) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (buf.length === 0) continue
      hash.update(buf)
      bytes += buf.length
    }
    return { algorithm, digest: hash.digest('hex'), bytes, ok: true }
  } catch {
    return { algorithm, digest: '', bytes: 0, ok: false }
  }
}

/**
 * 流式计算磁盘文件指纹。超大文件（GB 级）也只占用一个 chunk 的内存。
 * @param {string} filePath 已经过安全解析的绝对路径
 */
export async function hashFileStream(filePath, { algorithm = DEFAULT_ALGORITHM, highWaterMark = DEFAULT_CHUNK } = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    return { algorithm, digest: '', bytes: 0, ok: false }
  }
  let size = 0
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return { algorithm, digest: '', bytes: 0, ok: false }
    size = info.size
  } catch {
    return { algorithm, digest: '', bytes: 0, ok: false }
  }
  let stream
  try {
    stream = createReadStream(filePath, { highWaterMark })
  } catch {
    return { algorithm, digest: '', bytes: 0, ok: false }
  }
  const result = await hashReadable(stream, { algorithm })
  return { ...result, bytes: result.ok ? (result.bytes || size) : 0, size }
}
