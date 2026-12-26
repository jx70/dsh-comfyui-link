/**
 * lib/model-fit.mjs —— LoRA 与生图模型的「适配」判定（唯一事实来源）
 * ============================================================================
 * 三档结论，不把猜测包装成事实：
 *   · fit     适配：底模原文相同，或架构族相同；
 *   · unfit   不适配：架构族明确不同，或命中已知不兼容规则；
 *   · unknown 无法判定：底模不同且至少一方归不出架构，或三段式取数全部失败。
 *
 * 取数三段式（单次判定总预算 FIT_TIMEOUT_MS = 20s）：
 *   1. model-catalog.json 里的 Civitai 反查缓存（含「查无此模型」的 null 缓存）；
 *   2. safetensors 头（几十到几百 KB，毫秒级）里的 ss_base_model_version /
 *      modelspec.architecture 等训练元数据；
 *   3. 完整 SHA256 → Civitai by-hash 反查，结果回写缓存供下次命中。
 *
 * 任何一段失败、超时、未收录 → unknown，由调用方放行并提醒，绝不硬拦。
 * ============================================================================
 */
import { stat } from 'node:fs/promises'
import { architectureFromBaseModel } from './model-catalog.mjs'
import { resolveArchitecture } from './model-engine/architecture-registry.mjs'
import { readSafetensorsHeader } from './model-engine/safetensors-reader.mjs'
import { checkLoraCompatibility } from './model-manager.mjs'

export const FIT_STATUS = Object.freeze({
  FIT: 'fit',
  UNFIT: 'unfit',
  UNKNOWN: 'unknown',
})

export const FIT_TIMEOUT_MS = 20000

/** safetensors 头训练元数据 → 架构族字面量（qwen_image / moss_image 为适配判定专用族，不在 ARCHITECTURE 枚举内） */
const HEADER_FAMILY_RULES = Object.freeze([
  [/^(sdxl|stable-diffusion-xl)/i, 'sdxl'],
  [/^(sd1[._-]?5|sd15|stable-diffusion-v1)/i, 'sd15'],
  [/^flux/i, 'flux'],
  [/^sd3/i, 'sd3'],
  [/^hunyuan/i, 'hunyuan'],
  [/^cascade|stable_cascade/i, 'cascade'],
  [/^anima/i, 'anima'],
  [/^krea/i, 'krea'],
  [/^moss[ _-]?image/i, 'moss_image'],
  [/^qwen[ _-]?(?:2|image)/i, 'qwen_image'],
])

function clean(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 从 safetensors 头 metadata 里抽架构族；没有可靠字段时返回 '' */
export function headerFamilyOf(metadata) {
  if (!metadata || typeof metadata !== 'object') return ''
  const fields = [
    metadata['modelspec.architecture'],
    metadata.ss_base_model_version,
    metadata.ss_sd_model_name,
  ]
  for (const raw of fields) {
    const text = clean(raw)
    if (!text) continue
    for (const [pattern, family] of HEADER_FAMILY_RULES) {
      if (pattern.test(text)) return family
    }
  }
  return ''
}

/**
 * Civitai baseModel 优先，其次文件名架构。
 * 归不出时返回 '' —— 调用方据此判「无法判定」，不猜。
 */
export function fitFamilyOf(baseModel, name = '') {
  const fromBase = architectureFromBaseModel(baseModel)
  if (fromBase) return fromBase
  const probe = resolveArchitecture(name)
  return probe && probe.architecture !== 'unknown' ? probe.architecture : ''
}

/**
 * 判定一个 LoRA 与一个生图模型是否适配。
 * @param {{loraBase?:string, loraFamily?:string, loraName?:string,
 *          baseBase?:string, baseFamily?:string, baseName?:string}} input
 * @returns {{status:'fit'|'unfit'|'unknown', reason:string,
 *            loraBase:string, baseBase:string, loraFamily:string, baseFamily:string}}
 */
export function decideLoraFit(input = {}) {
  const loraBase = clean(input.loraBase)
  const baseBase = clean(input.baseBase)
  const loraName = clean(input.loraName)
  const baseName = clean(input.baseName)
  const loraFamily = clean(input.loraFamily) || fitFamilyOf(loraBase, loraName)
  const baseFamily = clean(input.baseFamily) || fitFamilyOf(baseBase, baseName)
  const common = { loraBase, baseBase, loraFamily, baseFamily }

  if (loraBase && baseBase && loraBase.toLowerCase() === baseBase.toLowerCase()) {
    return { ...common, status: FIT_STATUS.FIT, reason: `底模相同：${baseBase}` }
  }
  if (loraFamily && baseFamily) {
    if (loraFamily.toLowerCase() === baseFamily.toLowerCase()) {
      return { ...common, status: FIT_STATUS.FIT, reason: `同架构族：${baseFamily}` }
    }
    const rule = checkLoraCompatibility(loraName, baseFamily)
    return {
      ...common,
      status: FIT_STATUS.UNFIT,
      reason: rule.compatible
        ? `LoRA 架构 ${loraFamily} 与生图模型架构 ${baseFamily} 不同`
        : rule.reason,
    }
  }
  if (baseFamily) {
    const rule = checkLoraCompatibility(loraName, baseFamily)
    if (!rule.compatible) {
      return { ...common, status: FIT_STATUS.UNFIT, reason: rule.reason }
    }
  }
  return {
    ...common,
    status: FIT_STATUS.UNKNOWN,
    reason: '底模不同且至少一方归不出架构，无法判定适配',
  }
}

/** 从 API 格式工作流里读出生图模型文件名（整合包优先，其次扩散模型） */
export function graphBaseModelName(graph) {
  if (!graph || typeof graph !== 'object') return ''
  let unet = ''
  for (const node of Object.values(graph)) {
    const inputs = node?.inputs
    if (!inputs || typeof inputs !== 'object') continue
    if (node.class_type === 'CheckpointLoaderSimple' && typeof inputs.ckpt_name === 'string' && inputs.ckpt_name.trim()) {
      return inputs.ckpt_name.trim()
    }
    if (node.class_type === 'UNETLoader' && typeof inputs.unet_name === 'string' && inputs.unet_name.trim()) {
      unet = inputs.unet_name.trim()
    }
  }
  return unet
}

/** 从 API 格式工作流里读出所有 LoRA 文件名（去重） */
export function graphLoraNames(graph) {
  if (!graph || typeof graph !== 'object') return []
  const out = []
  const seen = new Set()
  for (const node of Object.values(graph)) {
    const ct = node?.class_type
    if (ct !== 'LoraLoader' && ct !== 'LoraLoaderModelOnly') continue
    const name = node?.inputs?.lora_name
    if (typeof name === 'string' && name.trim() !== '' && !seen.has(name)) {
      seen.add(name)
      out.push(name)
    }
  }
  return out
}

/** 带总超时的 Promise 包装：超时返回 null，不抛出，由调用方降级为 unknown */
async function withBudget(promise, remainingMs) {
  const budget = Math.max(0, remainingMs)
  if (budget <= 0) return null
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((resolvePromise) => { timer = setTimeout(() => resolvePromise(null), budget) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 三段式取一个文件的底模 / 架构族。
 * 返回 { baseModel, family, source:'cache'|'header'|'civitai'|'unresolved', reason }
 */
export async function resolveFitContext({
  folder = '',
  name = '',
  path: filePath = '',
  roots = [],
  cachedRecord = null,
  cachedSha = '',
  hashOfPath,
  rememberHash,
  rememberCivitai,
  sha256File,
  civitaiLookup,
  proxy = '',
  timeoutMs = FIT_TIMEOUT_MS,
} = {}) {
  const deadline = Date.now() + Math.max(1000, timeoutMs)
  const budget = () => deadline - Date.now()
  const shortName = clean(name)

  // 1) 缓存：查过就有记录；null 表示「Civitai 未收录」，不必再查
  if (cachedRecord && typeof cachedRecord === 'object') {
    const baseModel = clean(cachedRecord.baseModel)
    return { baseModel, family: fitFamilyOf(baseModel, shortName), source: 'cache', reason: '' }
  }

  // 2) safetensors 头：只读头，毫秒级
  if (/\.safetensors$/i.test(shortName) && filePath && Array.isArray(roots) && roots.length > 0) {
    const header = await withBudget(
      readSafetensorsHeader({ path: filePath, roots }).catch(() => ({ ok: false })),
      budget(),
    )
    if (header?.ok) {
      const family = headerFamilyOf(header.metadata)
      if (family) return { baseModel: '', family, source: 'header', reason: '' }
    }
  }

  // 3) 完整 SHA256 → Civitai by-hash，结果回写缓存
  if (filePath && typeof sha256File === 'function' && typeof civitaiLookup === 'function') {
    let sha = clean(cachedSha)
    if (!sha) {
      if (typeof hashOfPath === 'function') sha = clean(await withBudget(Promise.resolve(hashOfPath(filePath)), budget()))
    }
    if (!sha) {
      const hashed = await withBudget(sha256File(filePath), budget())
      if (typeof hashed === 'string' && hashed.trim()) {
        sha = hashed.trim()
        if (typeof rememberHash === 'function') {
          const info = await stat(filePath).catch(() => null)
          if (info) {
            await withBudget(
              Promise.resolve(rememberHash(filePath, { size: info.size, mtimeMs: info.mtimeMs, sha256: sha })),
              budget(),
            ).catch(() => {})
          }
        }
      }
    }
    if (sha && budget() > 0) {
      const result = await withBudget(
        civitaiLookup(sha, { proxy, timeoutMs: Math.min(Math.max(2000, budget()), 20000) }),
        budget(),
      )
      if (result?.ok) {
        const record = result.found ? result.record : null
        if (typeof rememberCivitai === 'function') {
          await withBudget(Promise.resolve(rememberCivitai(sha, record)), budget()).catch(() => {})
        }
        const baseModel = clean(record?.baseModel)
        if (baseModel) {
          return { baseModel, family: fitFamilyOf(baseModel, shortName), source: 'civitai', reason: '' }
        }
      }
    }
  }

  return {
    baseModel: '',
    family: '',
    source: 'unresolved',
    reason: timeoutMs > 0 ? '底模信息不可用（缓存未命中、头部无元数据或反查超时/未收录）' : '判定超时',
  }
}
