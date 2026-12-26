/**
 * lib/model-catalog.mjs —— 模型页的数据层
 * ============================================================================
 * 模型页（会话视图「ComfyUI」页的第 4 个子页签）要用的东西都在这里，全部零宿主依赖：
 *   1. 固定分类名单（Kano 同款 14 类）与目录扫描（listModelFiles）；
 *   2. 流式 SHA256（sha256File）；
 *   3. Civitai by-hash 反查 + 记录压缩（lookupCivitaiByHash / compactCivitaiRecord）；
 *      直连走 fetch，设置页填了代理就走 HTTP CONNECT 隧道（只支持 http:// 代理）；
 *   4. 搭配建议（resolveModelPairing）：Civitai baseModel → 架构 → 现有搭配规则
 *      （DEPLOYMENT_PROFILES）→ 匹配本机实际文件；没有规则就空着，让用户自己选；
 *   5. 持久状态（createModelCatalogStore）：
 *      <DSH_HOME>/comfyui-link/model-catalog.json
 *      { version, hashes:{path:{size,mtimeMs,sha256}}, civitai:{sha: record|null},
 *        pairings:{key:{vae,clip,clipType,updatedAt}}, roots:{folder:[paths]},
 *        scan:{at, online, files:[…]} }
 *      —— 哈希与反查结果按文件/哈希缓存；用户手选的搭配按模型文件记住；
 *         roots 与 scan 让 ComfyUI 离线时也能用上次的缓存把模型页显示出来。
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { deploymentProfile } from './model-engine/architecture-registry.mjs'
import { resolveArchitecture } from './model-engine/architecture-registry.mjs'
import { matchCandidates } from './model-engine/dependency-matcher.mjs'

/** 模型页左侧的固定分类名单（Kano 截图同款 14 类，顺序即展示顺序） */
export const MODEL_CATEGORIES = Object.freeze([
  'checkpoints',
  'loras',
  'vae',
  'embeddings',
  'controlnet',
  'text_encoders',
  'clip_vision',
  'upscale_models',
  'diffusion_models',
  'ipadapter',
  'style_models',
  'latent_upscale_models',
  'audio_encoders',
  'diffusers',
])

/** 认作模型文件的扩展名（扫描时只看这些） */
export const MODEL_FILE_EXTENSIONS = Object.freeze([
  '.safetensors', '.ckpt', '.pt', '.pth', '.bin', '.gguf',
])

/** 分类 → ComfyUI folder_paths 里可能的键名（按优先级；同一个目录只收一次） */
export const CATEGORY_ALIASES = Object.freeze({
  checkpoints: ['checkpoints'],
  loras: ['loras'],
  vae: ['vae'],
  embeddings: ['embeddings'],
  controlnet: ['controlnet'],
  text_encoders: ['text_encoders', 'clip'],
  clip_vision: ['clip_vision'],
  upscale_models: ['upscale_models'],
  diffusion_models: ['diffusion_models', 'unet'],
  ipadapter: ['ipadapter'],
  style_models: ['style_models'],
  latent_upscale_models: ['latent_upscale_models'],
  audio_encoders: ['audio_encoders'],
  diffusers: ['diffusers'],
})

/** Civitai by-hash 接口 */
export const CIVITAI_BY_HASH_URL = 'https://civitai.com/api/v1/model-versions/by-hash/'

/** 一次最多列多少个模型文件（防目录被塞爆时把页面拖死） */
export const MAX_MODEL_FILES = 3000

/* ── 路径 / 文件名小工具 ──────────────────────────────────────────────── */

/** 相对路径统一成分隔符 `/` 的干净形式（去掉首尾空白与多余的 `.` / `/`） */
export function normalizeModelRel(rel) {
  if (typeof rel !== 'string') return ''
  const parts = rel.replaceAll('\\', '/').split('/').filter((p) => p !== '' && p !== '.')
  // 挡住 `..` 段：模型名不该带它
  if (parts.some((p) => p === '..')) return ''
  return parts.join('/')
}

/** 文件名是不是模型文件（按扩展名） */
export function isModelFileName(name) {
  const low = String(name ?? '').toLowerCase()
  return MODEL_FILE_EXTENSIONS.some((ext) => low.endsWith(ext))
}

/**
 * /internal/folder_paths 的返回收成 `{ 键: [绝对路径…] }`。
 * 兼容 `{ folder_names_and_paths: {...} }` 包装与直接平铺两种形状（后台实测是平铺）。
 */
export function normalizeFolderPaths(body) {
  const src = body && typeof body === 'object'
    ? (body.folder_names_and_paths && typeof body.folder_names_and_paths === 'object' ? body.folder_names_and_paths : body)
    : null
  const out = {}
  if (!src || typeof src !== 'object') return out
  for (const [key, value] of Object.entries(src)) {
    if (!Array.isArray(value)) continue
    const paths = value.filter((p) => typeof p === 'string' && p.trim().length > 0)
    if (paths.length > 0) out[key] = paths
  }
  return out
}

/** 把 ComfyUI 的 folder_paths 映射收成「固定分类 → 目录列表」 */
export function categoryRoots(folderPaths) {
  const map = folderPaths && typeof folderPaths === 'object' ? folderPaths : {}
  const out = {}
  for (const category of MODEL_CATEGORIES) {
    const paths = []
    for (const alias of CATEGORY_ALIASES[category] ?? [category]) {
      for (const p of Array.isArray(map[alias]) ? map[alias] : []) {
        if (typeof p === 'string' && p.trim().length > 0 && !paths.includes(p)) paths.push(p)
      }
    }
    out[category] = paths
  }
  return out
}

/**
 * 扫描各分类目录下的模型文件（递归子目录）。
 * @param {Record<string,string[]>} roots 分类 → 绝对目录列表
 * @returns {Promise<Array<{key:string, folder:string, rel:string, name:string, path:string, size:number, mtimeMs:number}>>}
 */
export async function listModelFiles(roots, { maxFiles = MAX_MODEL_FILES } = {}) {
  const out = []
  if (!roots || typeof roots !== 'object') return out
  for (const folder of MODEL_CATEGORIES) {
    const dirs = Array.isArray(roots[folder]) ? roots[folder] : []
    const seen = new Set()
    let count = 0
    for (const dir of dirs) {
      if (typeof dir !== 'string' || dir.trim().length === 0) continue
      await walkModelDir(resolve(dir), '', folder, out, seen, () => {
        count += 1
        return count > maxFiles || out.length >= maxFiles
      })
    }
  }
  return out
}

async function walkModelDir(root, sub, folder, out, seen, overLimit) {
  if (overLimit()) return
  let entries
  try {
    entries = await readdir(sub ? join(root, sub) : root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (overLimit()) return
    const rel = sub ? `${sub}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      await walkModelDir(root, rel, folder, out, seen, overLimit)
      continue
    }
    if (!entry.isFile() || !isModelFileName(entry.name)) continue
    const key = `${folder}/${rel}`
    if (seen.has(key)) continue
    const abs = join(root, rel)
    let info
    try {
      info = await stat(abs)
    } catch {
      continue
    }
    if (!info.isFile() || info.size <= 0) continue
    seen.add(key)
    out.push({
      key,
      folder,
      rel: normalizeModelRel(rel),
      name: entry.name,
      path: abs,
      size: info.size,
      mtimeMs: info.mtimeMs,
    })
  }
}

/* ── SHA256 与 safetensors 元数据 ─────────────────────────────────────── */

/** 流式计算文件的 SHA256（大写，与 Civitai 返回格式一致；GB 级文件也只占一个块的内存） */
export async function sha256File(filePath) {
  const hash = createHash('sha256')
  await new Promise((resolvePromise, reject) => {
    const stream = createReadStream(filePath, { highWaterMark: 8 * 1024 * 1024 })
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', resolvePromise)
  })
  return hash.digest('hex').toUpperCase()
}

/**
 * 从 safetensors 头 __metadata__ 里取触发词兜底（Civitai trainedWords 为空时用）：
 *   · modelspec.trigger_phrase 原样取；
 *   · ss_tag_frequency 是 JSON（{ 桶名: { tag: 次数 } }），取出现最多的 8 个。
 * @param {Record<string, unknown>} metadata
 * @returns {string[]}
 */
export function triggerWordsFromMetadata(metadata) {
  const meta = metadata && typeof metadata === 'object' ? metadata : {}
  const out = []
  const phrase = meta['modelspec.trigger_phrase']
  if (typeof phrase === 'string' && phrase.trim().length > 0) out.push(phrase.trim())
  const raw = meta['ss_tag_frequency']
  if (typeof raw === 'string' && raw.length > 0) {
    try {
      const data = JSON.parse(raw)
      const counter = new Map()
      if (data && typeof data === 'object') {
        for (const bucket of Object.values(data)) {
          if (!bucket || typeof bucket !== 'object') continue
          for (const [tag, count] of Object.entries(bucket)) {
            const n = Number(count)
            if (!Number.isFinite(n)) continue
            counter.set(tag, (counter.get(tag) ?? 0) + n)
          }
        }
      }
      const top = [...counter.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([tag]) => tag)
      for (const tag of top) if (typeof tag === 'string' && tag.length > 0 && !out.includes(tag)) out.push(tag)
    } catch { /* 不是合法 JSON 就只给 trigger_phrase */ }
  }
  return out.slice(0, 9)
}

/* ── Civitai ──────────────────────────────────────────────────────────── */

/**
 * 把 Civitai by-hash 的原始响应收成模型页要用的字段（图片最多留 12 张，触发词最多 50 条）。
 * 返回 null 表示响应里没有可用的模型信息。
 */
export function compactCivitaiRecord(raw) {
  if (!raw || typeof raw !== 'object') return null
  const model = raw.model && typeof raw.model === 'object' ? raw.model : {}
  const trainedWords = Array.isArray(raw.trainedWords)
    ? raw.trainedWords.filter((w) => typeof w === 'string' && w.trim().length > 0).slice(0, 50)
    : []
  const images = Array.isArray(raw.images)
    ? raw.images
      .filter((img) => img && typeof img.url === 'string' && img.url.length > 0)
      .slice(0, 12)
      .map((img) => ({
        url: img.url,
        width: Number.isFinite(img.width) ? img.width : null,
        height: Number.isFinite(img.height) ? img.height : null,
        nsfwLevel: Number.isFinite(img.nsfwLevel) ? img.nsfwLevel : 0,
      }))
    : []
  const files = Array.isArray(raw.files)
    ? raw.files.filter((f) => f && typeof f === 'object').slice(0, 8).map((f) => ({
      name: typeof f.name === 'string' ? f.name : '',
      type: typeof f.type === 'string' ? f.type : '',
      sizeKB: Number.isFinite(f.sizeKB) ? Math.round(f.sizeKB) : null,
      sha256: typeof f.hashes?.SHA256 === 'string' ? f.hashes.SHA256.toUpperCase() : '',
    }))
    : []
  const versionId = Number(raw.id)
  const modelId = Number(raw.modelId ?? model.id)
  return {
    versionId: Number.isFinite(versionId) ? versionId : null,
    versionName: typeof raw.name === 'string' ? raw.name : '',
    modelId: Number.isFinite(modelId) ? modelId : null,
    modelName: typeof model.name === 'string' ? model.name : '',
    modelType: typeof model.type === 'string' ? model.type : '',
    baseModel: typeof raw.baseModel === 'string' ? raw.baseModel : '',
    baseModelType: typeof raw.baseModelType === 'string' ? raw.baseModelType : '',
    trainedWords,
    nsfw: raw.nsfw === true,
    nsfwLevel: Number.isFinite(raw.nsfwLevel) ? raw.nsfwLevel : 0,
    images,
    files,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  }
}

/**
 * Civitai 的 baseModel 文本 → 插件里的架构字面量（qwen_image / moss_image 为适配判定专用族，不在 ARCHITECTURE 枚举内）。
 * 认不出来返回 ''（调用方再退回按文件名判架构）。
 */
export function architectureFromBaseModel(baseModel) {
  const s = typeof baseModel === 'string' ? baseModel.trim() : ''
  if (s.length === 0) return ''
  const low = s.toLowerCase()
  const rules = [
    [/^(illustrious|pony|noobai|noob|sdxl)/, 'sdxl'],
    [/^sd ?1[.\s]?[45]/, 'sd15'],
    [/^sd ?1\.?5|^sd15/, 'sd15'],
    [/^flux/, 'flux'],
    [/^sd ?3/, 'sd3'],
    [/cascade/, 'cascade'],
    [/^hunyuan/, 'hunyuan'],
    [/^anima/, 'anima'],
    [/^krea/, 'krea'],
    [/^qwen[ _-]?(?:2|image)/, 'qwen_image'],
    [/^moss[ _-]?image/, 'moss_image'],
  ]
  for (const [pattern, arch] of rules) {
    if (pattern.test(low)) return arch
  }
  return ''
}

/**
 * 一个生图模型的搭配建议（**只是建议，不代表已验证兼容**）。
 *   · checkpoints → kind='checkpoint'（整合包自带 CLIP / VAE，无需另配）；
 *   · diffusion_models → 架构（Civitai baseModel 优先，其次文件名）→ 搭配规则 → 匹配本机文件；
 *     没有规则（anima / krea / 未知）→ auto 全空，等用户自己选；
 *   · 其它分类 → kind='other'。
 * @param {{folder:string, rel:string, civitai?:object|null, filesByFolder?:Record<string,string[]>}} input
 */
export function resolveModelPairing({ folder, rel, civitai, filesByFolder }) {
  const kinds = { checkpoints: 'checkpoint' }
  const base = {
    kind: kinds[folder] ?? 'other',
    architecture: '',
    profiled: false,
    auto: { vae: '', clip: '', clipType: '' },
    vaeTokens: [],
    clipTokens: [],
  }
  if (folder !== 'diffusion_models') return base
  const archFromCivitai = civitai && typeof civitai.baseModel === 'string'
    ? architectureFromBaseModel(civitai.baseModel)
    : ''
  const arch = archFromCivitai || resolveArchitecture(rel ?? '').architecture || 'unknown'
  const profile = deploymentProfile(arch)
  if (!profile) return { ...base, kind: 'diffusion', architecture: arch }
  const files = filesByFolder && typeof filesByFolder === 'object' ? filesByFolder : {}
  const vaeCandidates = Array.isArray(files.vae) ? files.vae.map(String) : []
  const clipCandidates = Array.isArray(files.text_encoders) ? files.text_encoders.map(String) : []
  return {
    kind: 'diffusion',
    architecture: arch,
    profiled: true,
    auto: {
      vae: matchCandidates(vaeCandidates, profile.vaeTokens),
      clip: matchCandidates(clipCandidates, profile.clipTokens),
      clipType: profile.clipType,
    },
    vaeTokens: profile.vaeTokens.slice(),
    clipTokens: profile.clipTokens.slice(),
  }
}

/* ── HTTP：直连或 HTTP 代理隧道 ───────────────────────────────────────── */

function proxyUrlOf(proxy) {
  const text = typeof proxy === 'string' ? proxy.trim() : ''
  if (text.length === 0) return null
  try {
    const url = new URL(text)
    if (url.protocol !== 'http:') return null
    if (!url.hostname) return null
    return url
  } catch {
    return null
  }
}

/** 走 HTTP 代理的 GET：CONNECT 隧道 → TLS → https 请求。返回 { status, headers, body } */
function getViaProxy(urlString, proxy, { timeoutMs = 20000, headers = {} } = {}) {
  return new Promise((resolvePromise, reject) => {
    let target
    try {
      target = new URL(urlString)
    } catch {
      reject(new Error('目标地址不合法'))
      return
    }
    if (target.protocol !== 'https:') {
      reject(new Error('代理隧道只支持 https 目标'))
      return
    }
    const port = Number(proxy.port) || 80
    const connectHeaders = { Host: `${target.hostname}:443` }
    if (proxy.username) {
      const auth = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
      connectHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(auth).toString('base64')}`
    }
    const connectReq = http.request({
      host: proxy.hostname,
      port,
      method: 'CONNECT',
      path: `${target.hostname}:443`,
      headers: connectHeaders,
      timeout: timeoutMs,
    })
    const fail = (error) => {
      try { connectReq.destroy() } catch { /* 忽略 */ }
      reject(error)
    }
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        reject(new Error(`代理 CONNECT 失败：HTTP ${res.statusCode}`))
        return
      }
      const tlsSocket = tls.connect({ socket, servername: target.hostname })
      // 注意：直接给 https.request 传 createConnection 不会生效（要配 agent），
      // 得用一个临时 Agent 把它返回出去；实测这样才真的把请求发到隧道里。
      const agent = new https.Agent({ keepAlive: false })
      agent.createConnection = () => tlsSocket
      const request = https.request({
        host: target.hostname,
        port: 443,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        agent,
        headers: { Host: target.host, ...headers },
        timeout: timeoutMs,
      }, (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          resolvePromise({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
        response.on('error', reject)
      })
      request.on('timeout', () => request.destroy(new Error('Civitai 请求超时')))
      request.on('error', reject)
      request.end()
    })
    connectReq.on('timeout', () => fail(new Error('代理连接超时')))
    connectReq.on('error', fail)
    connectReq.end()
  })
}

/**
 * GET 文本，自动跟随重定向（最多 5 跳）。
 * 没配代理 → 全局 fetch；配了 http:// 代理 → CONNECT 隧道。配了但不合法的代理 → 抛错（不悄悄直连）。
 */
export async function httpGetText(urlString, { proxy = '', timeoutMs = 20000, headers = {} } = {}) {
  const proxyText = typeof proxy === 'string' ? proxy.trim() : ''
  const proxyUrl = proxyText.length > 0 ? proxyUrlOf(proxyText) : null
  if (proxyText.length > 0 && proxyUrl === null) throw new Error('代理地址不合法（只支持 http://host:port）')
  let current = urlString
  for (let hop = 0; hop < 5; hop += 1) {
    let response
    if (proxyUrl) {
      response = await getViaProxy(current, proxyUrl, { timeoutMs, headers })
    } else {
      const res = await fetch(current, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Accept: 'application/json', ...headers },
      })
      response = { status: res.status, headers: res.headers, body: await res.text() }
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = typeof response.headers?.get === 'function'
        ? response.headers.get('location')
        : response.headers?.location
      if (!location) return response
      current = new URL(String(location), current).toString()
      continue
    }
    return response
  }
  throw new Error('Civitai 重定向次数过多')
}

/**
 * 按 SHA256 到 Civitai 反查一个模型版本。
 * @returns {Promise<{ok:true, found:boolean, record?:object} | {ok:false, reason:string}>}
 */
export async function lookupCivitaiByHash(hash, { proxy = '', timeoutMs = 20000, getText = httpGetText } = {}) {
  const clean = String(hash ?? '').trim().toUpperCase()
  if (!/^[0-9A-F]{64}$/.test(clean)) return { ok: false, reason: '哈希格式不对' }
  let response
  try {
    response = await getText(`${CIVITAI_BY_HASH_URL}${clean}`, { proxy, timeoutMs, headers: { 'User-Agent': 'dsh-comfyui-link model-catalog' } })
  } catch (error) {
    return { ok: false, reason: `Civitai 请求失败：${error?.message ?? error}` }
  }
  if (response.status === 404) return { ok: true, found: false }
  if (response.status !== 200) return { ok: false, reason: `Civitai 返回 HTTP ${response.status}` }
  let raw
  try {
    raw = JSON.parse(response.body)
  } catch {
    return { ok: false, reason: 'Civitai 返回的不是 JSON' }
  }
  const record = compactCivitaiRecord(raw)
  if (!record) return { ok: false, reason: 'Civitai 记录里没有可用的模型信息' }
  return { ok: true, found: true, record }
}

/* ── 持久状态 ─────────────────────────────────────────────────────────── */

export const CATALOG_VERSION = 1
/** 哈希缓存最多留多少条（按最后写入顺序裁最旧） */
export const MAX_HASH_ENTRIES = 6000
/** Civitai 结果缓存最多留多少条 */
export const MAX_CIVITAI_ENTRIES = 4000
/** 用户搭配最多留多少条 */
export const MAX_PAIRING_ENTRIES = 2000
/** 默认 LoRA 勾选上限 */
export const MAX_DEFAULT_LORAS = 200

/** 默认状态文件：<DSH_HOME>/comfyui-link/model-catalog.json */
export function defaultModelCatalogPath(ctx) {
  if (typeof ctx?.dshHomePath === 'function') {
    try {
      const resolved = ctx.dshHomePath('comfyui-link', 'model-catalog.json')
      if (typeof resolved === 'string' && resolved.trim().length > 0) return resolved
    } catch { /* 退回环境变量 */ }
  }
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const home = configured.length > 0 ? configured : join(homedir(), '.dsh')
  return join(home, 'comfyui-link', 'model-catalog.json')
}

const SHA_RE = /^[0-9A-F]{64}$/

function validText(value, max = 512) {
  return typeof value === 'string' && value.length <= max && !value.includes('\0')
}

function cleanText(value, max = 512) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > max || trimmed.includes('\0')) return ''
  return trimmed
}

/** 把一条扫描记录收干净；坏条目返回 null */
function cleanFileEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  const key = cleanText(entry.key, 1024)
  const folder = MODEL_CATEGORIES.includes(entry.folder) ? entry.folder : ''
  const rel = normalizeModelRel(entry.rel)
  const path = typeof entry.path === 'string' && entry.path.length > 0 && entry.path.length <= 2048 ? entry.path : ''
  const size = Number.isFinite(entry.size) ? entry.size : 0
  const mtimeMs = Number.isFinite(entry.mtimeMs) ? entry.mtimeMs : 0
  if (!key || !folder || !rel || !path) return null
  return { key, folder, rel, name: typeof entry.name === 'string' ? entry.name : rel.split('/').pop(), path, size, mtimeMs }
}

/** 把磁盘上读到的 JSON 收成干净的状态（坏字段丢弃，绝不因此让调用失败） */
export function sanitizeCatalogState(raw) {
  const state = {
    version: CATALOG_VERSION,
    hashes: {},
    civitai: {},
    pairings: {},
    defaultLoras: {},
    roots: {},
    scan: null,
  }
  if (!raw || typeof raw !== 'object') return state

  if (raw.hashes && typeof raw.hashes === 'object' && !Array.isArray(raw.hashes)) {
    for (const [path, entry] of Object.entries(raw.hashes)) {
      if (!validText(path, 2048) || !entry || typeof entry !== 'object') continue
      const sha = typeof entry.sha256 === 'string' ? entry.sha256.toUpperCase() : ''
      if (!SHA_RE.test(sha)) continue
      state.hashes[path] = {
        size: Number.isFinite(entry.size) ? entry.size : 0,
        mtimeMs: Number.isFinite(entry.mtimeMs) ? entry.mtimeMs : 0,
        sha256: sha,
      }
    }
  }

  if (raw.civitai && typeof raw.civitai === 'object' && !Array.isArray(raw.civitai)) {
    for (const [sha, record] of Object.entries(raw.civitai)) {
      const key = sha.toUpperCase()
      if (!SHA_RE.test(key)) continue
      if (record === null) { state.civitai[key] = null; continue }
      if (record && typeof record === 'object' && !Array.isArray(record)) state.civitai[key] = record
    }
  }

  if (raw.pairings && typeof raw.pairings === 'object' && !Array.isArray(raw.pairings)) {
    for (const [key, entry] of Object.entries(raw.pairings)) {
      if (!validText(key) || !entry || typeof entry !== 'object') continue
      state.pairings[key] = {
        vae: cleanText(entry.vae),
        clip: cleanText(entry.clip),
        clipType: cleanText(entry.clipType),
        updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
      }
    }
  }

  if (raw.defaultLoras && typeof raw.defaultLoras === 'object' && !Array.isArray(raw.defaultLoras)) {
    for (const [key, enabledAt] of Object.entries(raw.defaultLoras)) {
      if (!validText(key) || !key.startsWith('loras/') || !Number.isFinite(enabledAt)) continue
      state.defaultLoras[key] = enabledAt
    }
  }

  if (raw.roots && typeof raw.roots === 'object' && !Array.isArray(raw.roots)) {
    for (const [folder, paths] of Object.entries(raw.roots)) {
      if (!MODEL_CATEGORIES.includes(folder) || !Array.isArray(paths)) continue
      const list = paths.filter((p) => validText(p, 2048)).slice(0, 32)
      if (list.length > 0) state.roots[folder] = list
    }
  }

  if (raw.scan && typeof raw.scan === 'object' && Array.isArray(raw.scan.files)) {
    const files = []
    for (const entry of raw.scan.files) {
      const clean = cleanFileEntry(entry)
      if (clean) files.push(clean)
      if (files.length >= MAX_MODEL_FILES) break
    }
    state.scan = {
      at: Number.isFinite(raw.scan.at) ? raw.scan.at : 0,
      online: raw.scan.online === true,
      files,
    }
  }
  return state
}

function trimOldest(obj, limit) {
  const keys = Object.keys(obj)
  if (keys.length <= limit) return obj
  const drop = keys.slice(0, keys.length - limit)
  for (const key of drop) delete obj[key]
  return obj
}

/**
 * 模型页的持久状态（一个 JSON 文件；写串行 + 临时文件 rename；坏了当空表）。
 * 每个写方法都返回本次写入后的值。
 */
export function createModelCatalogStore({
  filePath = defaultModelCatalogPath(),
  maxHashes = MAX_HASH_ENTRIES,
  maxCivitai = MAX_CIVITAI_ENTRIES,
  maxPairings = MAX_PAIRING_ENTRIES,
  maxDefaultLoras = MAX_DEFAULT_LORAS,
} = {}) {
  /** @type {{mtimeMs:number, size:number, state:object}|null} */
  let cache = null
  let queue = Promise.resolve()

  async function load() {
    let info
    try {
      info = await stat(filePath)
    } catch {
      cache = null
      return sanitizeCatalogState(null)
    }
    if (cache !== null && cache.mtimeMs === info.mtimeMs && cache.size === info.size) return cache.state
    let parsed = null
    try {
      parsed = JSON.parse((await readFile(filePath, 'utf8')).replace(/^\uFEFF/, ''))
    } catch {
      parsed = null
    }
    const state = sanitizeCatalogState(parsed)
    cache = { mtimeMs: info.mtimeMs, size: info.size, state }
    return state
  }

  async function persist(state) {
    await mkdir(dirname(filePath), { recursive: true })
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    try {
      await rename(tmp, filePath)
    } catch (error) {
      await unlink(tmp).catch(() => {})
      throw error
    }
    cache = null
  }

  function enqueue(mutate) {
    const run = queue.then(async () => {
      const state = await load()
      const next = { ...state }
      next.hashes = { ...state.hashes }
      next.civitai = { ...state.civitai }
      next.pairings = { ...state.pairings }
      next.defaultLoras = { ...state.defaultLoras }
      next.roots = { ...state.roots }
      const result = await mutate(next)
      if (result?.changed === true) await persist(next)
      return result?.value
    })
    queue = run.then(() => undefined, () => undefined)
    return run
  }

  return {
    path: filePath,

    /** 当前状态（只读；调用方不要改它） */
    async getState() {
      return load()
    },

    /** 记住一个文件的完整 SHA256（按 路径+大小+mtime 失效） */
    async rememberHash(absPath, { size, mtimeMs, sha256 }) {
      const sha = String(sha256 ?? '').toUpperCase()
      if (!SHA_RE.test(sha) || !validText(absPath, 2048)) return null
      return enqueue((state) => {
        delete state.hashes[absPath]
        state.hashes[absPath] = { size: Number(size) || 0, mtimeMs: Number(mtimeMs) || 0, sha256: sha }
        trimOldest(state.hashes, maxHashes)
        return { changed: true, value: state.hashes[absPath] }
      })
    },

    /** 记住 Civitai 反查结果：record 为对象 = 找到；null = 查无此模型（404） */
    async rememberCivitai(sha, record) {
      const key = String(sha ?? '').toUpperCase()
      if (!SHA_RE.test(key)) return null
      return enqueue((state) => {
        delete state.civitai[key]
        state.civitai[key] = record && typeof record === 'object' ? record : null
        trimOldest(state.civitai, maxCivitai)
        return { changed: true, value: state.civitai[key] }
      })
    },

    /** 丢掉所有「查无此模型」的缓存（手动刷新时让它们再查一次） */
    async clearMissing() {
      return enqueue((state) => {
        let dropped = 0
        for (const [sha, record] of Object.entries(state.civitai)) {
          if (record === null) { delete state.civitai[sha]; dropped += 1 }
        }
        return { changed: dropped > 0, value: dropped }
      })
    },

    /** 记住用户为某个模型手选的搭配（vae / clip / clipType；空串 = 清掉那一项） */
    async setPairing(key, { vae = '', clip = '', clipType = '' } = {}) {
      if (!validText(key)) return null
      return enqueue((state) => {
        delete state.pairings[key]
        const next = {
          vae: cleanText(vae),
          clip: cleanText(clip),
          clipType: cleanText(clipType),
          updatedAt: Date.now(),
        }
        state.pairings[key] = next
        trimOldest(state.pairings, maxPairings)
        return { changed: true, value: next }
      })
    },

    /** 勾选 / 取消某个 LoRA 为「默认挂载」；时间戳兼作串联顺序 */
    async setDefaultLora(key, enabled) {
      const k = typeof key === 'string' ? key.trim() : ''
      if (!k.startsWith('loras/') || !validText(k)) return null
      return enqueue((state) => {
        if (enabled === true) {
          delete state.defaultLoras[k]
          state.defaultLoras[k] = Date.now()
          trimOldest(state.defaultLoras, maxDefaultLoras)
        } else {
          delete state.defaultLoras[k]
        }
        return { changed: true, value: state.defaultLoras[k] ?? null }
      })
    },

    /** 记住各分类的目录（ComfyUI 离线时上次的扫描结果还能用） */
    async setRoots(roots) {
      if (!roots || typeof roots !== 'object') return null
      return enqueue((state) => {
        const next = {}
        for (const folder of MODEL_CATEGORIES) {
          const paths = Array.isArray(roots[folder]) ? roots[folder].filter((p) => validText(p, 2048)) : []
          if (paths.length > 0) next[folder] = paths
        }
        state.roots = next
        return { changed: true, value: next }
      })
    },

    /** 记住最近一次目录扫描的结果（files 给离线展示和后台补齐共用） */
    async setScan(scan) {
      const files = []
      if (scan && Array.isArray(scan.files)) {
        for (const entry of scan.files) {
          const clean = cleanFileEntry(entry)
          if (clean) files.push(clean)
          if (files.length >= MAX_MODEL_FILES) break
        }
      }
      return enqueue((state) => {
        state.scan = {
          at: Number.isFinite(scan?.at) ? scan.at : Date.now(),
          online: scan?.online === true,
          files,
        }
        return { changed: true, value: state.scan }
      })
    },
  }
}
