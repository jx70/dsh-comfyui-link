/**
 * lib/comfy.mjs —— 本地 ComfyUI 的 HTTP 客户端 + 内置 txt2img 工作流模板
 * ============================================================================
 * 这个文件**不 import 任何 @deepseek-ai/* **：它只依赖 Node 自带的 fetch，
 * 所以可以脱离 DSH 单独跑（`node selftest.mjs` 就是这么测的）。
 *
 * 用到的 ComfyUI 接口（都对着本机 0.30.2 实测过）：
 *   GET  /system_stats              服务 + GPU 信息
 *   GET  /models/{folder}           某个模型文件夹里的文件名
 *   GET  /object_info/{node_class}  单节点输入/输出规范
 *   GET  /object_info               全部节点（2.3MB，慢，慎调）
 *   POST /prompt                    {prompt: {节点id: {class_type, inputs}}} → {prompt_id, number, node_errors}
 *   GET  /history/{prompt_id}       有就返回 {prompt_id: {...}}，没有返回 {}
 *   GET  /api/jobs/{job_id}         任务状态（job id 就是 prompt id）
 *   GET  /api/jobs?limit=N          最近任务列表
 *   GET  /queue                     {queue_running, queue_pending}
 *   GET  /view?filename&subfolder&type  图片字节
 *   POST /interrupt | /free | /queue | /api/jobs/{id}/cancel
 * ============================================================================
 */
import { sanitizeGraph } from './security.mjs'
import {
  resolveArchitecture,
  hasDeploymentProfile,
  DEPLOYMENT_AVAILABILITY,
  DEPLOYMENT_PROFILES,
} from './model-engine/architecture-registry.mjs'
import { matchCandidates } from './model-engine/dependency-matcher.mjs'

/** 我们关心的模型文件夹（别的文件夹不列，免得输出太长） */
export const MODEL_FOLDERS = ['diffusion_models', 'text_encoders', 'vae', 'checkpoints', 'loras']

/** ComfyUI 那边失败时抛这个，带上可路由的 code */
export class ComfyError extends Error {
  constructor(message, { code = 'COMFY', status, detail } = {}) {
    super(message)
    this.name = 'ComfyError'
    this.code = code
    this.status = status
    this.detail = detail
  }
}

/**
 * 指定模型用不了时的统一说明：告诉调用方（Agent）就此打住、把错误交给用户，
 * 不要自作主张换一个模型重试。strict 模式下所有模型相关错误都带这一段。
 */
export const NO_FALLBACK_NOTE = '已按你指定的模型停止，没有换模型；请把这个错误直接告诉用户，不要改用别的模型重试。'

/** 把调用方的取消信号和本次请求的超时合成一个 signal */
function mergeSignal(signal, timeoutMs) {
  const parts = []
  if (signal) parts.push(signal)
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) parts.push(AbortSignal.timeout(timeoutMs))
  if (parts.length === 0) return undefined
  return parts.length === 1 ? parts[0] : AbortSignal.any(parts)
}

/** 把 fetch 的底层错误翻译成人话（最常见的就是「服务没开」） */
function networkError(error, url) {
  const code = error?.cause?.code ?? error?.code
  if (error?.name === 'TimeoutError') {
    return new ComfyError(`请求 ComfyUI 超时（${url}）—— 它可能正在出图，或者进程卡住了`, { code: 'TIMEOUT' })
  }
  if (error?.name === 'AbortError') return new ComfyError('已取消', { code: 'CANCELLED' })
  // 连接层的失败一律归 OFFLINE：上层据此返回「没在跑」的友好说明，而不是裸错误。
  if (code === 'ECONNREFUSED') {
    return new ComfyError(`连不上 ComfyUI（${url}）：ECONNREFUSED —— 服务大概没在跑`, { code: 'OFFLINE' })
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return new ComfyError(`连不上 ComfyUI（${url}）：${code} —— 服务大概没在跑`, { code: 'OFFLINE' })
  }
  if (code === 'ECONNRESET') return new ComfyError(`ComfyUI 断开了连接（${url}）`, { code: 'RESET' })
  // fetch 连不上时抛的是裸 TypeError（message 常是 "fetch failed"），cause 里未必带 code。
  // 这种也必须归 OFFLINE，否则会落到 NETWORK，被上层当成普通错误 throw 出去。
  if (error instanceof TypeError || /fetch failed/i.test(error?.message ?? '')) {
    return new ComfyError(`连不上 ComfyUI（${url}）：${error?.message ?? 'fetch failed'} —— 服务大概没在跑`, { code: 'OFFLINE' })
  }
  return new ComfyError(`请求 ComfyUI 失败（${url}）：${error?.message ?? String(error)}`, { code: 'NETWORK' })
}

/** 毫秒转「几分几秒」这种给人看的形式 */
export function humanDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return `${m}m${String(s % 60).padStart(2, '0')}s`
}

/**
 * 从 ComfyUI history entry 的 status.messages 里取生成耗时。
 * history 的 execution_start / execution_success 时间戳与 /api/jobs 的
 * execution_start_time / execution_end_time 实测一致；jobs 只保留最近若干条，
 * 这条通路让更早的生成记录也能显示耗时。
 * 返回 null 表示没有可用的起止时间。
 */
export function historyDuration(entry) {
  const messages = Array.isArray(entry?.status?.messages) ? entry.status.messages : []
  let start = 0
  let end = 0
  for (const message of messages) {
    if (!Array.isArray(message)) continue
    const kind = String(message[0] ?? '')
    const timestamp = Number(message[1]?.timestamp)
    if (!Number.isFinite(timestamp) || timestamp <= 0) continue
    if (kind === 'execution_start' && !start) start = timestamp
    if ((kind === 'execution_success' || kind === 'execution_error') && !end) end = timestamp
  }
  if (!start || !end) return null
  const ms = end - start
  if (!Number.isFinite(ms) || ms < 0) return null
  return { ms, text: humanDuration(ms), live: false }
}

/**
 * 从 ComfyUI job 里取生成耗时，返回 { ms, text, live }：
 *   - text 已用 humanDuration 格式化；live=true 表示仍在计时（无 end 字段）。
 *   - execution_start_time / execution_end_time 通常是 Unix 秒，个别版本给毫秒，
 *     这里按量级归一到毫秒，与 humanDuration 的入参口径一致。
 *   - 执行开始时间优先；运行中 / 等待中的 job 尚无 execution_start_time，
 *     回退到 create_time，让队列行能显示从提交到现在的「已用时」。
 *   - 没有 / 非法的起始时间、end < start、非有限值一律返回 null（调用方据此不显示）。
 * @param {object} job
 * @param {number} now 运行中的「现在」（毫秒），可注入以便测试。
 */
export function jobDuration(job, now = Date.now()) {
  const startRaw = Number(job?.execution_start_time ?? job?.create_time)
  if (!Number.isFinite(startRaw) || startRaw <= 0) return null
  const toMs = (v) => (v > 1e12 ? v : v * 1000)
  const start = toMs(startRaw)
  const endRaw = Number(job?.execution_end_time)
  const hasEnd = Number.isFinite(endRaw) && endRaw > 0
  const end = hasEnd ? toMs(endRaw) : now
  const ms = end - start
  if (!Number.isFinite(ms) || ms < 0) return null
  return { ms, text: humanDuration(ms), live: !hasEnd }
}

/** 可取消的 sleep */
export function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new ComfyError('已取消', { code: 'CANCELLED' }))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    if (signal?.aborted) return onAbort()
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/**
 * 造一个客户端。所有方法都吃 `{ signal }`，方便工具把取消一路传下去。
 * @param {{baseUrl?: string, timeoutMs?: number}} options
 */
export function createClient({ baseUrl = 'http://127.0.0.1:8188', timeoutMs = 15000, maxResponseBytes = 64 * 1024 * 1024, maxImageBytes = 256 * 1024 * 1024 } = {}) {
  const root = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  const abs = (path) => new URL(String(path).replace(/^\//, ''), root).href
  const maxJson = Number.isFinite(maxResponseBytes) && maxResponseBytes > 0 ? maxResponseBytes : 64 * 1024 * 1024
  const maxImg = Number.isFinite(maxImageBytes) && maxImageBytes > 0 ? maxImageBytes : 256 * 1024 * 1024

  /** 按 Content-Length 预检 + 流式读取限长，防恶意/异常大响应把内存打爆。 */
  async function readLimited(res, cap) {
    const declared = Number(res.headers?.get?.('content-length'))
    if (Number.isFinite(declared) && declared > cap) {
      throw new ComfyError(`响应体过大（${declared} 字节，上限 ${cap}）`, { code: 'TOO_LARGE', status: res.status })
    }
    const body = res.body
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader()
      const chunks = []
      let total = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > cap) {
          try { await reader.cancel() } catch { /* 忽略 */ }
          throw new ComfyError(`响应体过大（上限 ${cap}）`, { code: 'TOO_LARGE', status: res.status })
        }
        chunks.push(value)
      }
      const out = new Uint8Array(total)
      let offset = 0
      for (const c of chunks) { out.set(c, offset); offset += c.byteLength }
      return out
    }
    // 假 fetch / 非流式 Response 降级：arrayBuffer 优先，其次 text（测试桩只给 text）。
    let buf
    if (typeof res.arrayBuffer === 'function') buf = await res.arrayBuffer()
    else if (typeof res.text === 'function') buf = new TextEncoder().encode(await res.text())
    else buf = new Uint8Array(0)
    if (buf.byteLength > cap) {
      throw new ComfyError(`响应体过大（上限 ${cap}）`, { code: 'TOO_LARGE', status: res.status })
    }
    return buf
  }

  async function request(path, { method = 'GET', body, signal, timeoutMs: perCall } = {}) {
    const url = abs(path)
    const init = { method, signal: mergeSignal(signal, perCall ?? timeoutMs) }
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' }
      init.body = JSON.stringify(body)
    }
    let res
    try {
      res = await fetch(url, init)
    } catch (error) {
      throw networkError(error, url)
    }
    const raw = await readLimited(res, maxJson)
    const text = new TextDecoder().decode(raw)
    let data
    try {
      data = text.length === 0 ? null : JSON.parse(text)
    } catch {
      data = text
    }
    if (!res.ok) {
      const detail = typeof data === 'object' && data !== null ? data : { body: String(data).slice(0, 500) }
      throw new ComfyError(`ComfyUI 返回 ${res.status}（${method} ${path}）`, {
        code: 'HTTP',
        status: res.status,
        detail,
      })
    }
    return data
  }

  async function bytes(path, { signal, timeoutMs: perCall } = {}) {
    const url = abs(path)
    let res
    try {
      res = await fetch(url, { signal: mergeSignal(signal, perCall ?? timeoutMs) })
    } catch (error) {
      throw networkError(error, url)
    }
    if (!res.ok) {
      throw new ComfyError(`取图失败：ComfyUI 返回 ${res.status}（${path}）`, { code: 'HTTP', status: res.status })
    }
    return await readLimited(res, maxImg)
  }

  return {
    baseUrl: root.replace(/\/$/, ''),

    /** 服务 + GPU 信息 */
    systemStats: (opts) => request('/system_stats', opts),

    /** 某个模型文件夹里的文件；文件夹不存在就当空数组 */
    async models(folder, opts) {
      try {
        const list = await request(`/models/${encodeURIComponent(folder)}`, opts)
        return Array.isArray(list) ? list : []
      } catch (error) {
        if (error instanceof ComfyError && (error.status === 404 || error.status === 400)) return []
        throw error
      }
    },

    /** 一次拿齐我们要的几个模型文件夹 */
    async modelIndex(opts) {
      const out = {}
      for (const folder of MODEL_FOLDERS) out[folder] = await this.models(folder, opts)
      return out
    },

    /** 单节点规范 */
    async nodeInfo(nodeClass, opts) {
      const data = await request(`/object_info/${encodeURIComponent(nodeClass)}`, opts)
      return data?.[nodeClass] ?? null
    },

    /** 全部节点（大，调用方自己缓存） */
    objectInfo: (opts) => request('/object_info', opts),

    /** 内部前端路由：模型目录绝对路径映射（只作只读推导候选，失败由调用方降级） */
    folderPaths: (opts) => request('/internal/folder_paths', opts),

    /** 队列：正在跑的 + 排队的 */
    queue: (opts) => request('/queue', opts),

    /** 队列剩余条数（最轻的探活） */
    prompt: (opts) => request('/prompt', opts),

    /** 最近任务列表 */
    async jobs({ limit = 5, status } = {}, opts) {
      const query = new URLSearchParams({ limit: String(limit) })
      if (status) query.set('status', status)
      const data = await request(`/api/jobs?${query}`, opts)
      return Array.isArray(data?.jobs) ? data.jobs : []
    },

    /** 单个任务；不存在返回 null */
    async job(jobId, opts) {
      try {
        return await request(`/api/jobs/${encodeURIComponent(jobId)}`, opts)
      } catch (error) {
        if (error instanceof ComfyError && error.status === 404) return null
        throw error
      }
    },

    /** 某次生成的完整历史（含所有输出图）；还没有就返回 null */
    async historyEntry(promptId, opts) {
      const data = await request(`/history/${encodeURIComponent(promptId)}`, opts)
      return data?.[promptId] ?? null
    },

    /** 最近的生成历史列表 */
    async history(limit = 5, opts) {
      const data = await request(`/history?max_items=${encodeURIComponent(limit)}`, opts)
      return Object.entries(data ?? {}).map(([promptId, entry]) => ({ promptId, entry }))
    },

    /**
     * 提交一个 API 格式的工作流图。
     * 注意：这一层**不抛 HTTP 错**——ComfyUI 的图校验失败（400）会带着
     * node_errors 回来，那正好是模型改图需要的线索，所以原样交回去。
     * @returns {Promise<{ok: boolean, promptId?: string, number?: number, error?: string, nodeErrors?: unknown}>}
     */
    async submit(graph, { clientId, signal } = {}) {
      const payload = { prompt: graph, client_id: clientId ?? 'dsh-comfyui' }
      try {
        const data = await request('/prompt', { method: 'POST', body: payload, signal })
        return { ok: true, promptId: data?.prompt_id, number: data?.number, nodeErrors: data?.node_errors }
      } catch (error) {
        if (error instanceof ComfyError && error.code === 'HTTP' && error.detail) {
          const detail = error.detail
          const status = error.status ?? 0
          // 4xx = 图不合法（node_errors 是改图线索）；5xx = 服务端错误，需保留状态供上层区分。
          return {
            ok: false,
            status,
            error: typeof detail.error === 'string' ? detail.error : detail.error?.message ?? `HTTP ${status}`,
            nodeErrors: detail.node_errors ?? null,
          }
        }
        throw error
      }
    },

    /** 图片字节 */
    view({ filename, subfolder = '', type = 'output' }, opts) {
      const query = new URLSearchParams({ filename, subfolder, type })
      return bytes(`/view?${query}`, opts)
    },

    /**
     * 上传一张图片到 ComfyUI 的 input 目录（img2img / 放大用）。
     * 走官方标准端点 POST /upload/image，multipart 字段 image / type / overwrite。
     * @returns {Promise<{name: string, subfolder: string, type: string}>}
     */
    async uploadImage(bytes, { filename = 'input.png', overwrite = false, subfolder = '', type = 'input' } = {}, opts = {}) {
      const form = new FormData()
      form.append('image', new Blob([bytes], { type: 'application/octet-stream' }), filename)
      form.append('type', type)
      form.append('overwrite', overwrite ? 'true' : 'false')
      if (subfolder) form.append('subfolder', subfolder)

      const url = abs('/upload/image')
      let res
      try {
        res = await fetch(url, {
          method: 'POST',
          body: form,
          signal: mergeSignal(opts.signal, opts.timeoutMs ?? timeoutMs),
        })
      } catch (error) {
        throw networkError(error, url)
      }
      const text = await res.text()
      let data
      try {
        data = text.length === 0 ? null : JSON.parse(text)
      } catch {
        data = text
      }
      if (!res.ok) {
        const detail = typeof data === 'object' && data !== null ? data : { body: String(data).slice(0, 500) }
        throw new ComfyError(`上传图片失败：ComfyUI 返回 ${res.status}（/upload/image）`, {
          code: 'HTTP',
          status: res.status,
          detail,
        })
      }
      return data
    },

    /** 中断正在跑的那个 */
    interrupt: (opts) => request('/interrupt', { method: 'POST', body: {}, ...opts }),

    /** 释放显存 / 卸载模型 */
    free: ({ unloadModels = false, freeMemory = true } = {}, opts) =>
      request('/free', { method: 'POST', body: { unload_models: unloadModels, free_memory: freeMemory }, ...opts }),

    /** 清空排队（不动正在跑的） */
    clearQueue: (opts) => request('/queue', { method: 'POST', body: { clear: true }, ...opts }),

    /** 取消某个任务（在跑就中断，在排队就删掉；已结束返回 cancelled:false） */
    cancelJob: (jobId, opts) =>
      request(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', body: {}, ...opts }),
  }
}

/**
 * 把用户的覆盖项和自动挑选拼起来：点名了就必须存在，否则给一份可选清单。
 *
 * 语义边界（PHASE 11 目标三，与 dependency-matcher 对齐）：
 *   · 本函数只做「候选发现 + 存在性校验」，不产出任何兼容性 / 验证结论。
 *   · `wanted` 有值 → 命中即返回（selected = 用户显式指定的候选），
 *     未命中抛错（绝不静默换成别的）。
 *   · `wanted` 无值 → 返回 `list[0]`，这是**显式的 fallback**，不是「最佳模型」，
 *     也不代表该候选已验证兼容。fallback 的 warning 由调用方（pickCompatible）
 *     负责附加，本函数保持纯返回。
 * 五状态不混用：candidate（列表里的项）/ selected（本函数返回）/ matched（关键词命中）/
 *   compatible（有兼容证据）/ verified（有可追溯真实验证证据）。
 *   本函数只触碰 candidate 与 selected 两层。
 */
function pickModel(available, wanted, folderLabel) {
  const list = Array.isArray(available) ? available : []
  if (wanted) {
    if (list.includes(wanted)) return wanted
    throw new ComfyError(
      `${folderLabel}「${wanted}」不存在；本机可选：${list.length ? list.join(', ') : '（这个文件夹是空的）'}`,
      { code: 'MODEL' },
    )
  }
  if (list.length === 0) {
    throw new ComfyError(`${folderLabel} 文件夹里一个模型都没有，没法用内置模板；改用 graph 传自己的工作流`, {
      code: 'MODEL',
    })
  }
  return list[0]
}

/**
 * CLIPLoader.type 的兜底合法值。真值优先取本机 /object_info/CLIPLoader，
 * 这里只是 ComfyUI 连不上或字段缺失时的保底清单。
 */
export const CLIP_TYPES = ['stable_diffusion', 'sdxl', 'stable_cascade', 'sd3', 'flux', 'hunyuan_video']

/**
 * 每个模型系列的搭配线索：CLIPLoader.type + 文本编码器 / VAE 文件名关键词。
 * 关键词按优先级排，pickByTokens 依次找第一个命中的文件。
 * 注意 Flux / SD3 原生要双/三编码器（DualCLIPLoader），内置模板只有单个
 * CLIPLoader，所以这两个系列只会选到一个编码器并给出 warning。
 *
 * PHASE 10：本表已迁到 model-engine/architecture-registry.mjs 的
 * DEPLOYMENT_PROFILES（依赖搭配规则的唯一事实来源）。这里保留同名字符
 * re-export，纯属向后兼容 —— 旧调用方 / 测试引 FAMILY_HINTS 不受影响，
 * 但数据不再有两份。
 */
export const FAMILY_HINTS = DEPLOYMENT_PROFILES

/**
 * 从模型文件名猜系列；认不出返回 'unknown'。
 *
 * 架构判断现在只有唯一来源：`model-engine/architecture-registry.mjs`。
 * 这里保留原来的函数名与签名（字符串进、字符串出），内部直接委托，
 * 不再维护第二套正则表 —— 否则 comfy_models 显示 anima/krea、
 * comfy_run 却判 unknown，就会出现「同一模型两套口径」。
 *
 * 返回字符串的语义没变：仍是架构标识（flux/sd3/sdxl/sd15/hunyuan/cascade/
 * anima/krea/unknown）。调用方拿它去查 FAMILY_HINTS 时，anima/krea 没有
 * 配套规则，会落到「认得出模型、但认不出配套」的分支 —— 这是有意为之：
 * 认得出架构 ≠ 知道该配哪个编码器/VAE，不允许因为名字带 anima 就自动绑 qwen_image。
 */
export function inferModelFamily(name) {
  return resolveArchitecture(name).architecture
}

/**
 * 三件套的兼容搭配：显式指定 > 按模型系列推断 > （仅 profiled 系列）文件夹第一个。
 *
 * PHASE 9 关键改动：不再把「认不出的架构」静默映射成 `stable_diffusion`。
 *   · 架构有依赖搭配规则（profiled：flux/sd3/sdxl/sd15/hunyuan/cascade）
 *     → 沿用「显式 > 系列关键词 > 文件夹第一个 + warning」的旧行为
 *   · 架构已知但无搭配规则（unprofiled：anima/krea）
 *     → clipType / 编码器 / VAE 一律留空并说明原因，绝不猜 qwen_image 之类的配套
 *   · 架构未知（unknown）
 *     → 同上留空；strict 时报错（文案保留三选一解决办法）
 *
 * @param {Record<string, string[]>} index - modelIndex() 的结果
 * @param {string} unetName - 扩散模型文件名，用来判断架构
 * @param {{clip?: string, vae?: string, clipType?: string, allowedClipTypes?: string[], strict?: boolean}} wanted
 *        strict=true 时：认不出架构 / 架构无搭配规则 / 匹配不到配套编码器或 VAE 一律报错。
 * @param {string[]} allowedClipTypes
 * @returns {{clip: string, vae: string, clipType: string, family: string, warnings: string[]}}
 */
export function pickCompatible(index, unetName, wanted = {}, allowedClipTypes = CLIP_TYPES) {
  const warnings = []
  const strict = wanted.strict === true
  const probe = resolveArchitecture(unetName)
  const family = probe.architecture
  // 只有 profiled 架构才有搭配规则；anima/krea 沿用 family 名，但 hint 必须是 undefined
  const hint = hasDeploymentProfile(family) ? FAMILY_HINTS[family] : undefined
  const encoders = Array.isArray(index.text_encoders) ? index.text_encoders : []
  const vaes = Array.isArray(index.vae) ? index.vae : []
  const explicitType = typeof wanted.clipType === 'string' ? wanted.clipType.trim() : ''
  const strictFail = (what) => new ComfyError(
    `指定生图模型「${unetName}」无法用于生图：${what}。${NO_FALLBACK_NOTE}`,
    { code: 'MODEL' },
  )

  // CLIPLoader.type：显式 > 系列规则推断 > 不猜（不再是 stable_diffusion）
  const clipType = explicitType || hint?.clipType || ''
  const allowed = Array.isArray(allowedClipTypes) && allowedClipTypes.length > 0 ? allowedClipTypes : CLIP_TYPES
  if (clipType && !allowed.includes(clipType)) {
    throw new ComfyError(`CLIPLoader 类型「${clipType}」不合法；本机可选：${allowed.join(', ')}。${strict ? NO_FALLBACK_NOTE : ''}`.trim(), { code: 'MODEL' })
  }

  // 无法确定 CLIPLoader.type：说明原因；strict 直接停下，不提交会失败的工作流
  if (!clipType) {
    if (strict) {
      throw new ComfyError(
        `指定生图模型「${unetName}」无法用于生图：${describeUnresolvedArchitecture(probe)}，也没有显式指定 clipType。`
        + '解决办法三选一：①改用能确定配套的模型（或在绘图控件选「自动」用本机默认）；'
        + '②给该模型显式指定 clipType / clip / vae（comfy_run 传参或 profile 的 draw 段）；'
        + '③改用 mode="graph" 传一份自带 MODEL/CLIP/VAE 的整合包工作流。'
        + NO_FALLBACK_NOTE,
        { code: 'MODEL' },
      )
    }
    warnings.push(
      `没确定「${unetName || '未指定模型'}」的 CLIPLoader.type：${describeUnresolvedArchitecture(probe)}；`
      + '没有拿 stable_diffusion 之类的默认值硬套，也没有自动选编码器 / VAE。'
      + '要出图请显式传 clipType / clip / vae，或改用 mode="graph"。',
    )
  }

  // 文本编码器：显式 > 关键词匹配 > （仅 profiled）文件夹第一个 > 留空
  let clip = typeof wanted.clip === 'string' && wanted.clip.trim() ? wanted.clip.trim() : ''
  if (!clip && hint) clip = matchCandidates(encoders, hint.clipTokens)
  if (clip) {
    clip = pickModel(encoders, clip, '文本编码器（text_encoders）') // 校验显式/推断值存在
  } else if (hint) {
    if (strict) throw strictFail(`没找到匹配的文本编码器（想要 ${hint.clipTokens.join(' / ')} 之一）`)
    clip = pickModel(encoders, undefined, '文本编码器（text_encoders）')
    warnings.push(`没找到和「${unetName}」系列匹配的文本编码器（想要 ${hint.clipTokens.join(' / ')}），用了文件夹第一个「${clip}」`)
  }

  // VAE：显式 > 关键词匹配 > （仅 profiled）文件夹第一个 > 留空
  let vae = typeof wanted.vae === 'string' && wanted.vae.trim() ? wanted.vae.trim() : ''
  if (!vae && hint) vae = matchCandidates(vaes, hint.vaeTokens)
  if (vae) {
    vae = pickModel(vaes, vae, 'VAE（vae）')
  } else if (hint) {
    if (strict) throw strictFail(`没找到匹配的 VAE（想要 ${hint.vaeTokens.join(' / ')} 之一）`)
    vae = pickModel(vaes, undefined, 'VAE（vae）')
    warnings.push(`没找到和「${unetName}」系列匹配的 VAE（想要 ${hint.vaeTokens.join(' / ')}），用了文件夹第一个「${vae}」`)
  }

  if (family === 'flux') {
    warnings.push('Flux 需要 clip_l + t5xxl 双编码器（DualCLIPLoader），内置模板只有单个 CLIPLoader；要完整效果请用 mode="graph" 或整合包')
  }
  if (family === 'sd3') {
    warnings.push('SD3 需要 clip_l + t5xxl + clip_g 三编码器，内置模板只有单个 CLIPLoader；要完整效果请用 mode="graph" 或整合包')
  }

  return { clip, vae, clipType, family, warnings }
}

/** 把「为什么配不出依赖」说清楚：区分「认不出模型」与「认得出模型、认不出配套」。 */
function describeUnresolvedArchitecture(probe) {
  if (!probe || probe.known !== true) {
    return '从文件名认不出模型系列（架构 unknown）'
  }
  if (probe.deployment === DEPLOYMENT_AVAILABILITY.UNPROFILED) {
    return `认得出是 ${probe.architecture} 架构，但这个架构没有已知的文本编码器 / VAE 搭配规则（不猜配套）`
  }
  return `认得出是 ${probe.architecture} 架构，但不能确定它的文本编码器 / VAE 搭配`
}

/**
 * 挑这次要用的模型。不点名就用文件夹里第一个。
 *
 * 两种加载方式，看名字落在哪个文件夹：
 *   · diffusion_models —— 单扩散模型，要 UNETLoader + CLIPLoader + VAELoader 三件套
 *   · checkpoints      —— 整合包（Illustrious / 光辉 这类 SDXL 检查点），
 *                         一个 CheckpointLoaderSimple 就把 MODEL/CLIP/VAE 全带出来
 * 两个文件夹同名时按 checkpoints 算（整合包更完整，缺 clip/vae 也能跑）。
 *
 * 三件套的文本编码器 / VAE / CLIPLoader.type 交给 pickCompatible 按模型系列搭配，
 * 不再无脑取文件夹第一个 —— 这是「有时候用错模型搭配」的根因。
 *
 * @param {Record<string, string[]>} index - modelIndex() 的结果
 * @param {{unet?: string, clip?: string, vae?: string, clipType?: string, allowedClipTypes?: string[], strict?: boolean}} wanted
 *        strict=true（通常由「用户明确指定了 unet」触发）：任一步无法用指定模型都直接报错，
 *        不换模型、不退回文件夹第一个。
 * @returns {{checkpoint: string, warnings: string[]} | {unet: string, clip: string, vae: string, clipType: string, family: string, warnings: string[]}}
 */
export function resolveModels(index, wanted = {}) {
  const checkpoints = Array.isArray(index.checkpoints) ? index.checkpoints : []
  const unets = Array.isArray(index.diffusion_models) ? index.diffusion_models : []
  const name = typeof wanted.unet === 'string' ? wanted.unet.trim() : ''
  const strict = wanted.strict === true

  const asUnet = (unetName, useStrict = strict) => {
    const compat = pickCompatible(index, unetName, { ...wanted, strict: useStrict }, wanted.allowedClipTypes)
    return {
      unet: unetName,
      clip: compat.clip,
      vae: compat.vae,
      clipType: compat.clipType,
      family: compat.family,
      warnings: compat.warnings,
    }
  }

  if (name) {
    if (checkpoints.includes(name)) return { checkpoint: name, warnings: [] }
    if (unets.includes(name)) return asUnet(name)
    const options = [...unets, ...checkpoints]
    throw new ComfyError(
      `生图模型「${name}」不存在；本机可选：${options.length ? options.join(', ') : '（diffusion_models 和 checkpoints 都是空的）'}`
        + (strict ? `。${NO_FALLBACK_NOTE}` : ''),
      { code: 'MODEL' },
    )
  }
  // 自动挑：优先挑「架构已识别且有配套规则」的模型。
  // 旧行为是无条件取文件夹第一个 —— 第一个恰好是 anima / krea / qwen_image 这种
  // 没有搭配规则的模型时，就会拿 stable_diffusion 硬套，出图看着能跑其实配错了。
  // 这里不再无条件取第一个；但如果整个文件夹里都没有可解析的模型，
  // 仍退回第一个并让 pickCompatible 把「依赖不确定」说清楚（不制造全局阻断）。
  if (unets.length > 0) {
    const profiled = unets.filter((file) => {
      const probe = resolveArchitecture(file)
      return probe.known === true && hasDeploymentProfile(probe.architecture)
    })
    const pick = profiled.length > 0 ? profiled[0] : unets[0]
    const result = asUnet(pick, false)
    if (profiled.length > 0 && pick !== unets[0]) {
      result.warnings.push(
        `跳过了「${unets[0]}」（认不出架构，没法确定配套），`
        + `改用能确定配套的「${pick}」；要指定别的模型就显式传 unet`,
      )
    } else if (profiled.length === 0) {
      // 整个文件夹没有任何「架构可识别且有配套规则」的模型：退回第一个是
      // 显式的 fallback（保持旧行为不制造全局阻断），不是「这是最佳模型」，
      // 更不代表它已验证兼容。依赖的不确定性由 pickCompatible 的 warning 负责说明。
      result.warnings.push(
        `自动选择「${pick}」只是取了文件夹第一个（fallback），没有任何架构识别结果能证明它是最佳选择；`
        + '依赖是否匹配需看上面的搭配提醒。要指定别的模型就显式传 unet。',
      )
    }
    return result
  }
  if (checkpoints.length > 0) return { checkpoint: checkpoints[0], warnings: [] }
  throw new ComfyError('diffusion_models 和 checkpoints 里一个模型都没有，没法用内置模板；改用 graph 传自己的工作流', {
    code: 'MODEL',
  })
}

/**
 * 内置 txt2img 工作流。两条分支：
 *
 *   · 三件套（diffusion_models）：UNETLoader + CLIPLoader + VAELoader，
 *     节点号 1 UNETLoader / 2 CLIPLoader / 3 VAELoader / 4-5 CLIPTextEncode /
 *     6 EmptySD3LatentImage / 7 KSampler / 8 VAEDecode / 9 SaveImage / 10 LoraLoader
 *   · 整合包（checkpoints）：CheckpointLoaderSimple 一个节点带出 MODEL/CLIP/VAE，
 *     节点号 1 CheckpointLoaderSimple / 2-3 CLIPTextEncode / 4 EmptyLatentImage /
 *     5 KSampler / 6 VAEDecode / 7 SaveImage / 8 LoraLoader
 *
 * 连线必须写成 ["节点id字符串", 输出序号]。ComfyUI 的
 * execution.py:933 是 `prompt[o_id]['class_type']`，数字 id 会直接 KeyError。
 */
/** 把单个 lora 或多个 loras（按勾选时间）归一化成 [{name, strength}] */
function normalizeLoraChain({ lora, loras, loraStrength = 0.8 } = {}) {
  if (Array.isArray(loras)) {
    return loras
      .filter((item) => item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim().length > 0)
      .map((item) => ({
        name: item.name,
        strength: Number.isFinite(Number(item.strength)) ? Number(item.strength) : loraStrength,
      }))
  }
  if (typeof lora === 'string' && lora.trim().length > 0) return [{ name: lora, strength: loraStrength }]
  return []
}

/** 在内置工作流里从 startId 起串 LoraLoader（MODEL + CLIP 都过） */
function attachLoraChain(graph, { chain, startId, modelRef, clipRef, clipConsumers, modelConsumer }) {
  if (chain.length === 0) return
  let model = modelRef
  let clip = clipRef
  let id = startId
  for (const item of chain) {
    graph[id] = {
      class_type: 'LoraLoader',
      inputs: {
        model, clip,
        lora_name: item.name,
        strength_model: item.strength,
        strength_clip: item.strength,
      },
      _meta: { title: '加载 LoRA' },
    }
    model = [String(id), 0]
    clip = [String(id), 1]
    id += 1
  }
  for (const target of clipConsumers) target.inputs.clip = clip
  modelConsumer.inputs.model = model
}

export function buildTxt2Img(options) {
  const {
    checkpoint,
    unet,
    clip,
    clipType = '',
    vae,
    prompt,
    negative,
    width = 1024,
    height = 1024,
    batch = 1,
    steps = 30,
    cfg = 4.9,
    seed = 0,
    sampler = 'euler',
    scheduler = 'simple',
    filenamePrefix = 'dsh/comfy',
    lora,
    loras,
    loraStrength = 0.8,
  } = options
  const chain = normalizeLoraChain({ lora, loras, loraStrength })

  // 三件套必须显式给 CLIPLoader.type。这里原来默认 'stable_diffusion'，
  // 等于认不出架构时偷偷按 SD1.5 的编码器类型提交 —— 图是能出来，但坏得莫名其妙，
  // 比直接报错难查得多。现在默认空：空就报错，让调用方明确指定。
  if (!checkpoint && !clipType) {
    throw new ComfyError(
      `三件套（diffusion_models）必须显式给 clipType（CLIPLoader.type）；`
        + `这次没确定「${unet ?? '未指定模型'}」该用哪种，也不拿 stable_diffusion 兜底。`
        + '请显式传 clipType / clip / vae，或改用整合包 / mode="graph"。',
      { code: 'MODEL' },
    )
  }

  if (checkpoint) {
    // 整合包：一个 CheckpointLoaderSimple 同时给出 MODEL(0) / CLIP(1) / VAE(2)
    const graph = {
      1: {
        class_type: 'CheckpointLoaderSimple',
        inputs: { ckpt_name: checkpoint },
        _meta: { title: '加载整合包' },
      },
      2: {
        class_type: 'CLIPTextEncode',
        inputs: { text: prompt, clip: ['1', 1] },
        _meta: { title: '正面提示词' },
      },
      3: {
        class_type: 'CLIPTextEncode',
        inputs: { text: negative, clip: ['1', 1] },
        _meta: { title: '负面提示词' },
      },
      4: {
        class_type: 'EmptyLatentImage',
        inputs: { width, height, batch_size: batch },
        _meta: { title: '空白潜空间' },
      },
      5: {
        class_type: 'KSampler',
        inputs: {
          seed,
          steps,
          cfg,
          sampler_name: sampler,
          scheduler,
          denoise: 1,
          model: ['1', 0],
          positive: ['2', 0],
          negative: ['3', 0],
          latent_image: ['4', 0],
        },
        _meta: { title: '采样器' },
      },
      6: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] }, _meta: { title: '解码' } },
      7: {
        class_type: 'SaveImage',
        inputs: { images: ['6', 0], filename_prefix: filenamePrefix },
        _meta: { title: '保存图像' },
      },
    }

    // LoRA 插在整合包之后（节点 8 起）：model 走 ['1',0]、clip 走 ['1',1]
    attachLoraChain(graph, {
      chain, startId: 8, modelRef: ['1', 0], clipRef: ['1', 1],
      clipConsumers: [graph[2], graph[3]], modelConsumer: graph[5],
    })

    return graph
  }

  const graph = {
    1: {
      class_type: 'UNETLoader',
      inputs: { unet_name: unet, weight_dtype: 'default' },
      _meta: { title: '加载扩散模型' },
    },
    2: {
      class_type: 'CLIPLoader',
      inputs: { clip_name: clip, type: clipType, device: 'default' },
      _meta: { title: '加载文本编码器' },
    },
    3: { class_type: 'VAELoader', inputs: { vae_name: vae }, _meta: { title: '加载 VAE' } },
    4: {
      class_type: 'CLIPTextEncode',
      inputs: { text: prompt, clip: ['2', 0] },
      _meta: { title: '正面提示词' },
    },
    5: {
      class_type: 'CLIPTextEncode',
      inputs: { text: negative, clip: ['2', 0] },
      _meta: { title: '负面提示词' },
    },
    6: {
      class_type: 'EmptySD3LatentImage',
      inputs: { width, height, batch_size: batch },
      _meta: { title: '空白潜空间' },
    },
    7: {
      class_type: 'KSampler',
      inputs: {
        seed,
        steps,
        cfg,
        sampler_name: sampler,
        scheduler,
        denoise: 1,
        model: ['1', 0],
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['6', 0],
      },
      _meta: { title: '采样器' },
    },
    8: { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] }, _meta: { title: '解码' } },
    9: {
      class_type: 'SaveImage',
      inputs: { images: ['8', 0], filename_prefix: filenamePrefix },
      _meta: { title: '保存图像' },
    },
  }

  // 可选 LoRA：在 UNETLoader/CLIPLoader 之后串 LoraLoader（节点 10 起），
  // 用它输出的 model/clip 替换原来直接连进采样器和文本编码的连线。
  attachLoraChain(graph, {
    chain, startId: 10, modelRef: ['1', 0], clipRef: ['2', 0],
    clipConsumers: [graph[4], graph[5]], modelConsumer: graph[7],
  })

  return graph
}

/**
 * 内置 img2img 工作流：加载一张已有图片 → VAEEncode → 采样（denoise < 1）→ 解码 → 存图。
 * 三件套节点号：1 UNETLoader, 2 CLIPLoader, 3 VAELoader, 4/5 CLIPTextEncode 正/负,
 *              6 LoadImage, 7 VAEEncode, 8 KSampler, 9 VAEDecode, 10 SaveImage。
 * 整合包节点号：1 CheckpointLoaderSimple, 2/3 CLIPTextEncode 正/负,
 *              4 LoadImage, 5 VAEEncode, 6 KSampler, 7 VAEDecode, 8 SaveImage。
 */
export function buildImg2Img(options) {
  const {
    checkpoint,
    unet,
    clip,
    clipType = '',
    vae,
    imageName,
    prompt,
    negative,
    denoise = 0.6,
    steps = 30,
    cfg = 4.9,
    seed = 0,
    sampler = 'euler',
    scheduler = 'simple',
    filenamePrefix = 'dsh/img2img',
    lora,
    loras,
    loraStrength = 0.8,
  } = options
  const chain = normalizeLoraChain({ lora, loras, loraStrength })

  if (!imageName) throw new ComfyError('img2img 必须给 imageName（上传到 ComfyUI input 目录后的文件名）', { code: 'GRAPH' })

  // 与 buildTxt2Img 同一个理由：三件套的 CLIPLoader.type 不允许默认成 stable_diffusion。
  if (!checkpoint && !clipType) {
    throw new ComfyError(
      '三件套（diffusion_models）必须显式给 clipType（CLIPLoader.type）；'
        + '认不出模型架构时不再拿 stable_diffusion 兜底。请显式传 clipType / clip / vae，或改用整合包 / mode="graph"。',
      { code: 'MODEL' },
    )
  }

  if (checkpoint) {
    const graph = {
      1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: checkpoint }, _meta: { title: '加载整合包' } },
      2: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['1', 1] }, _meta: { title: '正面提示词' } },
      3: { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['1', 1] }, _meta: { title: '负面提示词' } },
      4: { class_type: 'LoadImage', inputs: { image: imageName }, _meta: { title: '载入底图' } },
      5: { class_type: 'VAEEncode', inputs: { pixels: ['4', 0], vae: ['1', 2] }, _meta: { title: '编码潜空间' } },
      6: {
        class_type: 'KSampler',
        inputs: {
          seed,
          steps,
          cfg,
          sampler_name: sampler,
          scheduler,
          denoise,
          model: ['1', 0],
          positive: ['2', 0],
          negative: ['3', 0],
          latent_image: ['5', 0],
        },
        _meta: { title: '采样器' },
      },
      7: { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['1', 2] }, _meta: { title: '解码' } },
      8: { class_type: 'SaveImage', inputs: { images: ['7', 0], filename_prefix: filenamePrefix }, _meta: { title: '保存图像' } },
    }
    attachLoraChain(graph, {
      chain, startId: 9, modelRef: ['1', 0], clipRef: ['1', 1],
      clipConsumers: [graph[2], graph[3]], modelConsumer: graph[6],
    })
    return graph
  }

  const graph = {
    1: { class_type: 'UNETLoader', inputs: { unet_name: unet, weight_dtype: 'default' }, _meta: { title: '加载扩散模型' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: clip, type: clipType, device: 'default' }, _meta: { title: '加载文本编码器' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: vae }, _meta: { title: '加载 VAE' } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] }, _meta: { title: '正面提示词' } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['2', 0] }, _meta: { title: '负面提示词' } },
    6: { class_type: 'LoadImage', inputs: { image: imageName }, _meta: { title: '载入底图' } },
    7: { class_type: 'VAEEncode', inputs: { pixels: ['6', 0], vae: ['3', 0] }, _meta: { title: '编码潜空间' } },
    8: {
      class_type: 'KSampler',
      inputs: {
        seed,
        steps,
        cfg,
        sampler_name: sampler,
        scheduler,
        denoise,
        model: ['1', 0],
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['7', 0],
      },
      _meta: { title: '采样器' },
    },
    9: { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] }, _meta: { title: '解码' } },
    10: { class_type: 'SaveImage', inputs: { images: ['9', 0], filename_prefix: filenamePrefix }, _meta: { title: '保存图像' } },
  }
  attachLoraChain(graph, {
    chain, startId: 11, modelRef: ['1', 0], clipRef: ['2', 0],
    clipConsumers: [graph[4], graph[5]], modelConsumer: graph[8],
  })
  return graph
}

/**
 * 内置放大工作流：LoadImage → ImageScale（算法放大，不依赖 upscale_models）→ SaveImage。
 * 节点号固定：1 LoadImage, 2 ImageScale, 3 SaveImage。
 */
export function buildUpscale(options) {
  const {
    imageName,
    width,
    height,
    method = 'lanczos',
    crop = 'disabled',
    filenamePrefix = 'dsh/upscale',
  } = options

  if (!imageName) throw new ComfyError('放大必须给 imageName（上传到 ComfyUI input 目录后的文件名）', { code: 'GRAPH' })
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new ComfyError('放大必须给正整数 width / height', { code: 'GRAPH' })
  }

  return {
    1: { class_type: 'LoadImage', inputs: { image: imageName }, _meta: { title: '载入底图' } },
    2: {
      class_type: 'ImageScale',
      inputs: { image: ['1', 0], upscale_method: method, width, height, crop },
      _meta: { title: '放大' },
    },
    3: { class_type: 'SaveImage', inputs: { images: ['2', 0], filename_prefix: filenamePrefix }, _meta: { title: '保存图像' } },
  }
}

/**
 * 校验并归一化一份外部传入的 API 格式工作流图。
 * 最常见的错法是直接贴了「界面里保存的工作流」（{nodes:[...], links:[...]}），
 * 那种要 ComfyUI 前端转换，后端不认 —— 这里提前拦下来并说清楚。
 */
export function normalizeGraph(graph) {
  if (graph === null || typeof graph !== 'object' || Array.isArray(graph)) {
    throw new ComfyError('graph 必须是一个对象：{ "节点id": { class_type, inputs } }', { code: 'GRAPH' })
  }
  if (Array.isArray(graph.nodes) || Array.isArray(graph.links)) {
    throw new ComfyError(
      'graph 看起来是「界面版工作流」（有 nodes/links 数组），后端只认 API 格式：{ "节点id": { class_type, inputs } }。'
        + '在 ComfyUI 里用「导出 (API)」或 Save (API Format) 拿到的那种才对。',
      { code: 'GRAPH' },
    )
  }
  if (graph.prompt && typeof graph.prompt === 'object' && !Array.isArray(graph.prompt)) {
    throw new ComfyError('graph 外面不该再包一层 prompt；直接传 { "节点id": { class_type, inputs } } 这一层', {
      code: 'GRAPH',
    })
  }
  const entries = Object.entries(graph)
  if (entries.length === 0) throw new ComfyError('graph 是空的，至少要有一个节点', { code: 'GRAPH' })
  // 统一走 security.sanitizeGraph：null-prototype 表重建 + 节点 id 白名单 + 节点
  // 结构校验 + 深拷贝 inputs。安全实现只此一处，不再在 comfy.mjs 里各写一份。
  try {
    return sanitizeGraph(graph)
  } catch (error) {
    throw new ComfyError(error?.message ?? 'graph 非法', { code: 'GRAPH' })
  }
}

/** 图里各节点是啥，给输出做一张小地图 */
export function summarizeGraph(graph) {
  const nodes = Object.entries(graph).map(([id, node]) => ({
    id,
    class_type: node.class_type,
    title: node._meta?.title,
  }))
  const byClass = {}
  for (const node of nodes) byClass[node.class_type] = (byClass[node.class_type] ?? 0) + 1
  return { count: nodes.length, nodes, byClass }
}

/**
 * 把提示词写进外来工作流图：点名了就用那个节点，没点名就找第一个 CLIPTextEncode。
 * @returns 实际写进去的节点 id（找不到就返回 null）
 */
export function injectPrompt(graph, text, nodeId) {
  if (typeof text !== 'string' || text.length === 0) return null
  if (nodeId) {
    // 用 hasOwn 判定节点存在，避免 `__proto__` 命中原型链。
    const node = Object.prototype.hasOwnProperty.call(graph, nodeId) ? graph[nodeId] : null
    if (!node) {
      throw new ComfyError(
        `prompt_node 说的节点 "${nodeId}" 不在这张图里；图里的节点有：${Object.keys(graph).join(', ')}`,
        { code: 'GRAPH' },
      )
    }
    node.inputs = { ...node.inputs, text }
    return nodeId
  }
  for (const [id, node] of Object.entries(graph)) {
    if (node.class_type === 'CLIPTextEncode') {
      node.inputs = { ...node.inputs, text }
      return id
    }
  }
  return null
}

/**
 * 找「负面提示词」所在的 CLIPTextEncode 节点 id：从 KSampler 的 negative 输入
 * 顺藤摸瓜（各家工作流写法不同，不能靠节点序号猜）。摸不到返回 null。
 * 只认 CLIPTextEncode（qwen 编辑节点同时出正/负/latent，不适用这个找法）。
 */
export function findNegativeEncodeNode(graph, positiveId = null) {
  const nodes = graph && typeof graph === 'object' ? graph : {}
  const encoders = new Set(
    Object.entries(nodes)
      .filter(([, node]) => node?.class_type === 'CLIPTextEncode')
      .map(([id]) => id),
  )
  if (encoders.size === 0) return null
  for (const node of Object.values(nodes)) {
    const inputs = node?.inputs
    if (!inputs || typeof inputs !== 'object') continue
    const link = inputs.negative
    if (!Array.isArray(link) || link.length === 0) continue
    const id = String(link[0])
    if (!encoders.has(id)) continue
    if (positiveId !== null && id === String(positiveId)) continue
    return id
  }
  return null
}

/** qwen 参考图编辑节点：一个节点同时出正/负/latent 三路。 */
const QWEN_EDIT_ENCODE = /^TextEncodeQwenImage(21|Edit|EditPlus)$/

/**
 * 只改提示词、不动其余结构（改图 = 复用原工作流重新生图的核心）。
 * 覆盖两类提示词节点：
 *   · qwen 编辑节点（TextEncodeQwenImage21 / Edit / EditPlus）：正面写 `prompt`、
 *     负面写 `negative_prompt`（它们的三路输出与 CLIPTextEncode 完全不同）。
 *   · CLIPTextEncode：正面写第一个节点的 `text`；负面用 findNegativeEncodeNode
 *     从 KSampler.negative 顺藤摸瓜（排除正面节点）。
 *
 * @param {object} graph API 格式图（就地改写 inputs，不重建对象）
 * @param {{prompt?: string|null, negative?: string|null}} opts
 *   prompt 为 null/'' 不改正面；negative 为 null 不改负面（未显式传负面时保留原负面）。
 * @returns {{positive:{nodeId:string,field:string}|null, negative:{nodeId:string,field:string}|null, changed:string[]}}
 */
export function rewritePrompt(graph, opts = {}) {
  const nodes = graph && typeof graph === 'object' ? graph : {}
  const entries = Object.entries(nodes)
  const changed = []

  const qwen = entries.find(([, node]) => QWEN_EDIT_ENCODE.test(node?.class_type ?? ''))
  if (qwen) {
    const [id, node] = qwen
    if (opts.prompt != null && String(opts.prompt).length > 0) {
      node.inputs = { ...(node.inputs ?? {}), prompt: opts.prompt }
      changed.push(`${id}.prompt`)
    }
    if (opts.negative != null) {
      node.inputs = { ...(node.inputs ?? {}), negative_prompt: opts.negative }
      changed.push(`${id}.negative_prompt`)
    }
    return {
      positive: changed.some((c) => c.endsWith('.prompt')) ? { nodeId: id, field: 'prompt' } : null,
      negative: changed.some((c) => c.endsWith('.negative_prompt')) ? { nodeId: id, field: 'negative_prompt' } : null,
      changed,
    }
  }

  // CLIPTextEncode 路线：第一个是正面，负面靠 KSampler.negative 反查
  const positiveId = entries.find(([, node]) => node?.class_type === 'CLIPTextEncode')?.[0] ?? null
  let negativeId = null
  if (positiveId !== null) {
    if (opts.prompt != null && String(opts.prompt).length > 0) {
      const node = nodes[positiveId]
      node.inputs = { ...(node.inputs ?? {}), text: opts.prompt }
      changed.push(`${positiveId}.text`)
    }
    if (opts.negative != null) {
      negativeId = findNegativeEncodeNode(nodes, positiveId)
      if (negativeId) {
        const node = nodes[negativeId]
        node.inputs = { ...(node.inputs ?? {}), text: opts.negative }
        changed.push(`${negativeId}.text`)
      }
    }
  }
  return {
    positive: positiveId !== null && changed.some((c) => c === `${positiveId}.text`) ? { nodeId: positiveId, field: 'text' } : null,
    negative: negativeId !== null ? { nodeId: negativeId, field: 'text' } : null,
    changed,
  }
}

/** 从历史记录里把输出图摊平成一个列表 */
export function collectImages(entry) {
  const images = []
  for (const [nodeId, out] of Object.entries(entry?.outputs ?? {})) {
    for (const list of Object.values(out ?? {})) {
      if (!Array.isArray(list)) continue
      for (const item of list) {
        if (item && typeof item.filename === 'string') {
          images.push({
            nodeId,
            filename: item.filename,
            subfolder: item.subfolder ?? '',
            type: item.type ?? 'output',
          })
        }
      }
    }
  }
  return images
}
