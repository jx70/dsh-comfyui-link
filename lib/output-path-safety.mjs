/**
 * lib/output-path-safety.mjs —— ComfyUI 输出文件路径安全校验（PHASE17）
 * ============================================================================
 * 职责：把 history 声明的 filename/subfolder 解析成磁盘路径时，
 * 复用与 readSafeJsonFile / resolveSafeModelPath 同款防线：
 *   assertSafeFilename + assertSafeSubfolder + type 白名单 + lstat 拒链接 + realpath containment。
 *
 * 不做的事：不下载、不读取内容、不修改文件。只给出「可以安全读取的绝对路径」或明确拒绝原因。
 */

import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { lstat, realpath } from 'node:fs/promises'
import { assertSafeFilename, assertSafeSubfolder } from './security.mjs'

const ALLOWED_TYPES = new Set(['output', 'temp'])

function isInside(candidate, root) {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel) && !rel.startsWith(sep))
}

/**
 * 安全解析输出图路径。
 * @param {{root:string|null, subfolder?:string, filename:string, type?:string, allowedRoots?:string[]}} input
 * @returns {Promise<{ok:boolean, path?:string, status?:'verified'|'path_rejected'|'missing'|'unreadable', reason?:string}>}
 */
export async function safeOutputResolve({ root, subfolder = '', filename, type = 'output', allowedRoots = [] } = {}) {
  // assertSafeFilename 返回清洗后的文件名（非法返回 ''），assertSafeSubfolder 返回 boolean。
  // 两个函数都不抛异常，按返回值判定。
  const safeName = assertSafeFilename(filename)
  if (!safeName) return { ok: false, status: 'path_rejected', reason: '文件名不合法' }
  if (!assertSafeSubfolder(subfolder)) return { ok: false, status: 'path_rejected', reason: '子目录不合法' }
  const safeSub = typeof subfolder === 'string' ? subfolder : ''
  if (!ALLOWED_TYPES.has(String(type))) {
    return { ok: false, status: 'path_rejected', reason: `输出类型不合法：${String(type)}` }
  }
  if (typeof root !== 'string' || !root) {
    return { ok: false, status: 'path_rejected', reason: 'ComfyUI 输出根目录未知' }
  }

  const rootCandidate = resolve(root)
  let realRoot
  try {
    realRoot = await realpath(rootCandidate)
  } catch {
    return { ok: false, status: 'missing', reason: '输出根目录不存在或不可读' }
  }

  // temp 类型按 ComfyUI 惯例落在 output 根的兄弟 temp 目录。
  const baseRoot = type === 'temp' ? resolve(realRoot, '..', 'temp') : realRoot
  let realBase
  try {
    realBase = await realpath(baseRoot)
  } catch {
    return { ok: false, status: 'missing', reason: '输出类型目录不存在或不可读' }
  }

  const candidate = resolve(realBase, safeSub, safeName)
  if (!isInside(candidate, realBase)) {
    return { ok: false, status: 'path_rejected', reason: '输出路径越界' }
  }

  let rawInfo
  try {
    rawInfo = await lstat(candidate)
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, status: 'missing', reason: '输出文件不存在' }
    return { ok: false, status: 'unreadable', reason: '输出文件不可读' }
  }
  if (rawInfo.isSymbolicLink()) return { ok: false, status: 'path_rejected', reason: '拒绝符号链接指向的输出文件' }
  if (!rawInfo.isFile()) return { ok: false, status: 'path_rejected', reason: '不是普通文件' }
  if (rawInfo.size <= 0) return { ok: false, status: 'unreadable', reason: '输出文件为空' }

  let realFile
  try {
    realFile = await realpath(candidate)
  } catch {
    return { ok: false, status: 'unreadable', reason: '输出文件不可读' }
  }
  const allowed = []
  for (const item of [realRoot, ...allowedRoots]) {
    if (typeof item !== 'string' || !item) continue
    try { allowed.push(await realpath(item)) } catch { /* 白名单目录不存在就跳过 */ }
  }
  if (allowed.length === 0 || !allowed.some((r) => isInside(realFile, r))) {
    return { ok: false, status: 'path_rejected', reason: '输出文件不在允许目录内' }
  }
  return { ok: true, path: realFile, status: 'verified', size: rawInfo.size }
}
