/**
 * lib/draw-scope-store.mjs —— 每个会话自己的生图模型选择（k129）与 LoRA 开关（k142）
 * ============================================================================
 * 背景：绘图模式的生图模型与 LoRA 开关**都按会话独立** —— 每个会话自己存一份，换会话
 * 不继承，也没有一个改一处就影响所有人的全局值。一个 sessionId 一条，只在本机插件数据里存活。
 *
 * 默认态：{ unet: '', lora: true } —— 新会话默认「自动挑模型 + 允许挂 LoRA」。
 * 只有与默认不同的会话才落盘（unet 非空，或 LoRA 被显式关掉）。
 *
 * 优先级（判定点见 index.js 的 resolveDrawModel / loraAllowedFor）：
 *   本会话选的 > comfy_run 的 unet 参数 > 文件夹里第一个
 *
 * 存储：<DSH_HOME>/comfyui-link/draw-scope.json
 *   { "version": 1, "sessions": { "<sessionId>": { "unet": "x.safetensors", "lora": false, "updatedAt": 1734… } } }
 *
 * 三条硬要求：
 *   · 写盘串行 + 临时文件 rename 原子替换 —— 不会留下半截 JSON；
 *   · 文件缺失 / 损坏一律当空表，绝不因此让插件加载失败；
 *   · 条数有上限（默认 200），按 updatedAt 裁最旧，防 profile 目录无限长大。
 * ============================================================================
 */
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 这张表最多留多少条会话（超出按 updatedAt 裁最旧） */
export const MAX_SCOPES = 200
/** unet 文件名的长度上限：ComfyUI 的模型文件名不会比这更长 */
export const MAX_UNET_CHARS = 260
/** 新会话的 LoRA 开关默认值：开（k142 —— 用户要求「新建会话默认开」） */
export const DEFAULT_SCOPE_LORA = true

const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/

/**
 * 插件自己的数据文件放在哪：<DSH_HOME>/comfyui-link/draw-scope.json。
 * 优先用宿主注入的 ctx.dshHomePath（显式配置 > DSH_HOME > ~/.dsh）；
 * 宿主没提供时（独立脚本 / 老测试）才退回读环境变量。
 */
export function defaultScopePath(ctx) {
  if (typeof ctx?.dshHomePath === 'function') {
    try {
      const resolved = ctx.dshHomePath('comfyui-link', 'draw-scope.json')
      if (typeof resolved === 'string' && resolved.trim().length > 0) return resolved
    } catch { /* 退回环境变量 */ }
  }
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const home = configured.length > 0 ? configured : join(homedir(), '.dsh')
  return join(home, 'comfyui-link', 'draw-scope.json')
}

/** 供本插件其它持久数据复用的 DSH 数据目录（不依赖宿主是否设置 process.env.DSH_HOME） */
export function dshDataDir(ctx, ...segments) {
  if (typeof ctx?.dshHomePath === 'function') {
    try {
      const resolved = ctx.dshHomePath(...segments)
      if (typeof resolved === 'string' && resolved.trim().length > 0) return resolved
    } catch { /* 退回环境变量 */ }
  }
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const home = configured.length > 0 ? configured : join(homedir(), '.dsh')
  return join(home, ...segments)
}

/** sessionId 只接受字母数字与 _-（DSH 的会话 id 就是这种形状，顺带挡住路径穿越） */
export function isValidSessionId(value) {
  return typeof value === 'string' && SESSION_ID.test(value)
}

/** 模型名规范化：去首尾空白、挡 NUL 与超长；返回 '' 表示「清掉本会话的选择」 */
export function normalizeUnet(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed.length === 0) return ''
  if (trimmed.includes('\0')) return ''
  if (trimmed.length > MAX_UNET_CHARS) return ''
  return trimmed
}

/** LoRA 开关只认严格 boolean；undefined 表示「这次没给」 */
export function normalizeLora(value) {
  return value === true ? true : value === false ? false : undefined
}

/** 条目是否就是默认态（unet 空 + LoRA 开着）—— 是的话不用占一行 */
function isDefaultScope(unet, lora) {
  return unet.length === 0 && lora !== false
}

/** 把磁盘上读到的东西收成干净的会话表：形状不对的条目直接丢掉 */
function sanitizeSessions(raw) {
  const out = Object.create(null)
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, entry] of Object.entries(raw)) {
    if (!isValidSessionId(key)) continue
    if (entry === null || typeof entry !== 'object') continue
    const unet = normalizeUnet(entry.unet)
    // 只有严格 false 才算关掉；缺字段 / 坏值一律按默认（开）读，旧 k129 文件因此自动升到新语义
    const lora = entry.lora === false ? false : DEFAULT_SCOPE_LORA
    if (isDefaultScope(unet, lora)) continue
    const updatedAt = Number.isFinite(entry.updatedAt) ? Number(entry.updatedAt) : 0
    out[key] = { unet, lora, updatedAt }
  }
  return out
}

/** 按 updatedAt 裁到 maxScopes 条，保留最近的 */
function trimSessions(sessions, maxScopes) {
  const entries = Object.entries(sessions)
  if (entries.length <= maxScopes) return sessions
  entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0))
  const out = Object.create(null)
  for (const [key, entry] of entries.slice(0, maxScopes)) out[key] = entry
  return out
}

/** 会话记录对外长这样：永远给全两个字段，调用方不用自己补默认值 */
const scopeOf = (entry) => ({
  ok: true,
  unet: entry ? entry.unet : '',
  lora: entry ? entry.lora === false ? false : DEFAULT_SCOPE_LORA : DEFAULT_SCOPE_LORA,
})

/**
 * 会话级绘图偏好表（每个会话一份，互不影响）。
 *
 * @param {object} [options]
 * @param {string} [options.filePath] 数据文件路径（测试注入 tmpdir）
 * @param {number} [options.maxScopes] 条数上限
 * @returns {{
 *   path: string,
 *   get: (sessionId: string) => Promise<{ok:true, unet:string, lora:boolean} | {ok:false, reason:string}>,
 *   set: (
 *     sessionId: string,
 *     patch: string | {unet?: string, lora?: boolean},
 *   ) => Promise<{ok:true, unet:string, lora:boolean} | {ok:false, reason:string}>,
 *   clear: (sessionId: string) => Promise<{ok:true, unet:string, lora:boolean} | {ok:false, reason:string}>,
 *   snapshot: () => Promise<{ok:true, sessions: Record<string, {unet:string, lora:boolean}>} | {ok:false, reason:string}>,
 * }}
 */
export function createDrawScopeStore({ filePath = defaultScopePath(), maxScopes = MAX_SCOPES } = {}) {
  const limit = Number.isInteger(maxScopes) && maxScopes > 0 ? maxScopes : MAX_SCOPES
  /** @type {{mtimeMs:number, size:number, sessions:Record<string, {unet:string, lora:boolean, updatedAt:number}>} | null} */
  let cache = null
  /** 写操作串行：一个接一个落盘，永不并发 */
  let queue = Promise.resolve()

  const bad = (reason) => ({ ok: false, reason })

  /** 读当前会话表；文件不存在/读不了/不是合法 JSON 都当空表 */
  async function load() {
    let info
    try {
      info = await stat(filePath)
    } catch {
      cache = null
      return Object.create(null)
    }
    if (cache !== null && cache.mtimeMs === info.mtimeMs && cache.size === info.size) {
      return cache.sessions
    }
    let text
    try {
      text = await readFile(filePath, 'utf8')
    } catch {
      return Object.create(null)
    }
    let parsed = null
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch {
      parsed = null
    }
    const sessions = sanitizeSessions(parsed?.sessions)
    cache = { mtimeMs: info.mtimeMs, size: info.size, sessions }
    return sessions
  }

  /** 原子落盘：先写同目录临时文件，再 rename 顶替 */
  async function persist(sessions) {
    await mkdir(dirname(filePath), { recursive: true })
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
    const body = `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`
    await writeFile(tmp, body, 'utf8')
    try {
      await rename(tmp, filePath)
    } catch (error) {
      await unlink(tmp).catch(() => {})
      throw error
    }
    // 落盘后让缓存失效：下次读按新的 mtime 重新取，别拿旧快照骗人
    cache = null
  }

  /** 排队执行一次「读 → 改 → 写」，整段串行 */
  function enqueue(mutate) {
    const run = queue.then(async () => {
      const sessions = await load()
      const next = { ...sessions }
      const result = await mutate(next)
      if (result?.changed === true) {
        await persist(trimSessions(next, limit))
      }
      return result?.value
    })
    // 队列本身不能因为一次失败就断掉：失败只回传给这次调用方
    queue = run.then(() => undefined, () => undefined)
    return run
  }

  /** 把一次 set 的入参收成 { unet?: string, lora?: boolean }；形状不对返回 null */
  function readPatch(patch) {
    if (typeof patch === 'string') {
      const unet = normalizeUnet(patch)
      if (patch.trim().length > 0 && unet.length === 0) return null
      return { unet }
    }
    if (patch === null || typeof patch !== 'object') return null
    const out = {}
    if ('unet' in patch) {
      const unet = normalizeUnet(patch.unet)
      if (typeof patch.unet === 'string' && patch.unet.trim().length > 0 && unet.length === 0) return null
      out.unet = unet
    }
    if ('lora' in patch) {
      const lora = normalizeLora(patch.lora)
      if (lora === undefined) return null
      out.lora = lora
    }
    return out
  }

  return {
    path: filePath,

    async get(sessionId) {
      if (!isValidSessionId(sessionId)) return bad('会话 id 不合法')
      const sessions = await load()
      return scopeOf(sessions[sessionId])
    },

    /**
     * 写这个会话的偏好。
     *   · 传字符串 = 只改模型（旧语义，传空串回到自动）；
     *   · 传对象 = 只改给了的字段（unet / lora 各自独立，互不覆盖）。
     */
    async set(sessionId, patch) {
      if (!isValidSessionId(sessionId)) return bad('会话 id 不合法')
      const wanted = readPatch(patch)
      if (wanted === null) {
        const looksLikeLora = patch !== null && typeof patch === 'object' && 'lora' in patch
        return bad(looksLikeLora ? 'lora 必须是 true/false' : '模型名不合法')
      }
      if (!('unet' in wanted) && !('lora' in wanted)) return bad('没有要写入的字段')
      return enqueue((sessions) => {
        const prev = sessions[sessionId]
        const unet = 'unet' in wanted ? wanted.unet : prev ? prev.unet : ''
        const lora = 'lora' in wanted ? wanted.lora : prev ? prev.lora : DEFAULT_SCOPE_LORA
        const value = { ok: true, unet, lora }
        if (isDefaultScope(unet, lora)) {
          if (!(sessionId in sessions)) return { changed: false, value }
          delete sessions[sessionId]
          return { changed: true, value }
        }
        // 值没变也刷新一下 updatedAt：正在用的会话不该被裁剪掉
        sessions[sessionId] = { unet, lora, updatedAt: Date.now() }
        return { changed: true, value }
      })
    },

    /** 清掉这个会话的偏好，回到默认（自动挑模型 + LoRA 开） */
    async clear(sessionId) {
      if (!isValidSessionId(sessionId)) return bad('会话 id 不合法')
      return enqueue((sessions) => {
        if (!(sessionId in sessions)) return { changed: false, value: scopeOf(null) }
        delete sessions[sessionId]
        return { changed: true, value: scopeOf(null) }
      })
    },

    /** 调试/测试用：整张表（sessionId → { unet, lora }），默认态的会话不在里面 */
    async snapshot() {
      try {
        const sessions = await load()
        const out = {}
        for (const [key, entry] of Object.entries(sessions)) {
          out[key] = { unet: entry.unet, lora: entry.lora === false ? false : DEFAULT_SCOPE_LORA }
        }
        return { ok: true, sessions: out }
      } catch (error) {
        return bad(error?.message ?? String(error))
      }
    },
  }
}
