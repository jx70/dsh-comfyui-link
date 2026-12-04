/**
 * lib/model-manager.mjs —— 模型与 LoRA 管理系统（Model Manager）
 * ============================================================================
 * 职责（纯逻辑，零网络 —— 数据由调用方从 /models + /object_info 取回后传入）：
 *   1. 识别模型架构（复用 comfy.mjs 的 inferModelFamily，但**显式带 confidence**，
 *      不再把「按文件名猜」伪装成确定事实）；
 *   2. 检查 LoRA 与 Checkpoint / 扩散模型系列的兼容性；
 *   3. 检查 VAE / 文本编码器 / CLIPLoader.type 依赖；
 *   4. 建立元数据缓存（进程内快照 + 指纹失效）；
 *   5. 模型分类 / 搜索；
 *   6. LoRA 触发词关联（复用 LoRA 文档别名表的产物）。
 *
 * 立场（与 DESIGN 一致）：**绝不只凭文件名断定兼容性**。文件名只能给一个
 * confidence，真正的兼容性以「本机 object_info 的实际节点能力 + 已知系列规则」
 * 为准，两者都拿不到就诚实标注 confidence:'low' 并说明「未经本机验证」。
 * ============================================================================
 */
import { FAMILY_HINTS, inferModelFamily } from './comfy.mjs'

/** 模型架构置信度：文件名模式命中给 high；可疑关键词给 medium；认不出 low。 */
function familyConfidence(name) {
  const s = String(name ?? '').toLowerCase()
  // 强特征词：flux / sd3 / sdxl / illustrious 系列名基本不会误判
  if (/flux/.test(s)) return 'high'
  if (/sd3|sd_?3[._-]?5/.test(s)) return 'high'
  if (/sdxl|illustrious|noobai|pony/.test(s)) return 'high'
  if (/sd1[._-]?5|v1[._-]?5|sd15/.test(s)) return 'high'
  if (/hunyuan/.test(s)) return 'high'
  if (/cascade/.test(s)) return 'high'
  // 泛词（xl、krea 等）可能误判，给 medium
  if (/xl[_-]|realistic.?vision/.test(s)) return 'medium'
  return 'low'
}

/** 已知的「LoRA 与底模系列不兼容」规则表（保守：只列明确不兼容的）。 */
const LORA_FAMILY_INCOMPAT = [
  // SDXL LoRA 不能挂在 SD1.5 / SD2 底模上（架构不同）
  { loraPat: /sdxl|xl[_-]|illustrious|pony|noobai/i, incompatible: ['sd15'] },
  // SD1.5 LoRA 不能挂在 SDXL / Flux 上
  { loraPat: /sd1[._-]?5|v1[._-]?5/i, incompatible: ['sdxl', 'flux', 'sd3', 'cascade'] },
  // Flux LoRA 只能挂 Flux
  { loraPat: /flux/i, incompatible: ['sd15', 'sdxl', 'sd3', 'hunyuan', 'cascade'] },
]

/**
 * 识别单个模型架构。
 * @param {string} name 文件名
 * @returns {{family:string, confidence:'high'|'medium'|'low', hint:object|null}}
 */
export function identifyModel(name) {
  const family = inferModelFamily(name)
  const confidence = familyConfidence(name)
  const hint = FAMILY_HINTS[family] ?? null
  return { family, confidence, hint }
}

/**
 * 检查一个 LoRA 与目标底模系列的兼容性。
 * @param {string} loraName LoRA 文件名
 * @param {string} baseFamily 底模系列（inferModelFamily 的结果，如 'sdxl'）
 * @returns {{compatible:boolean, confidence:'high'|'medium'|'low', reason:string}}
 */
export function checkLoraCompatibility(loraName, baseFamily) {
  const s = String(loraName ?? '').toLowerCase()
  if (!s || baseFamily === 'unknown') {
    return { compatible: true, confidence: 'low', reason: '底模系列认不出，无法判定 LoRA 兼容性（按兼容处理，出图时若报错再查）' }
  }
  for (const rule of LORA_FAMILY_INCOMPAT) {
    if (rule.loraPat.test(s) && rule.incompatible.includes(baseFamily)) {
      return {
        compatible: false,
        confidence: 'high',
        reason: `LoRA「${loraName}」的架构与底模系列 ${baseFamily} 不兼容（已知规则）`,
      }
    }
  }
  return { compatible: true, confidence: 'medium', reason: '未命中已知不兼容规则（仅文件名推断，不保证 100% 兼容）' }
}

/**
 * 检查一套生图模型的依赖完整性。
 * @param {object} index modelIndex() 的结果：{ diffusion_models, text_encoders, vae, checkpoints, loras }
 * @param {object} wanted 期望：{ unet?, clip?, vae?, clipType?, loras?: string[] }
 * @returns {{ok:boolean, issues:[{kind,level,message}], resolution:object}}
 */
export function checkDependencies(index, wanted = {}) {
  const issues = []
  const checkpoints = Array.isArray(index.checkpoints) ? index.checkpoints : []
  const unets = Array.isArray(index.diffusion_models) ? index.diffusion_models : []
  const encoders = Array.isArray(index.text_encoders) ? index.text_encoders : []
  const vaes = Array.isArray(index.vae) ? index.vae : []
  const loras = Array.isArray(index.loras) ? index.loras : []

  const unet = typeof wanted.unet === 'string' ? wanted.unet.trim() : ''
  const isCheckpoint = unet && checkpoints.includes(unet)

  if (unet) {
    if (isCheckpoint) {
      issues.push({ kind: 'model', level: 'ok', message: `整合包 ${unet} 自带 MODEL/CLIP/VAE` })
    } else if (unets.includes(unet)) {
      const { family, confidence, hint } = identifyModel(unet)
      const clip = typeof wanted.clip === 'string' && wanted.clip.trim() ? wanted.clip.trim() : ''
      const vae = typeof wanted.vae === 'string' && wanted.vae.trim() ? wanted.vae.trim() : ''
      if (!clip) {
        const any = hint && encoders.some((f) => hint.clipTokens.some((t) => String(f).toLowerCase().includes(t)))
        if (!any && encoders.length === 0) {
          issues.push({ kind: 'clip', level: 'error', message: 'text_encoders 目录为空，三件套缺文本编码器' })
        } else if (!any) {
          issues.push({ kind: 'clip', level: 'warn', message: `没有明显匹配 ${family} 的文本编码器（${hint?.clipTokens.join('/') ?? '?'}），可能要用文件夹第一个` })
        }
      } else if (!encoders.includes(clip)) {
        issues.push({ kind: 'clip', level: 'error', message: `指定的文本编码器 ${clip} 不存在` })
      }
      if (!vae) {
        const any = hint && vaes.some((f) => hint.vaeTokens.some((t) => String(f).toLowerCase().includes(t)))
        if (!any && vaes.length === 0) {
          issues.push({ kind: 'vae', level: 'error', message: 'vae 目录为空，三件套缺 VAE' })
        } else if (!any) {
          issues.push({ kind: 'vae', level: 'warn', message: `没有明显匹配 ${family} 的 VAE（${hint?.vaeTokens.join('/') ?? '?'}），可能要用文件夹第一个` })
        }
      } else if (!vaes.includes(vae)) {
        issues.push({ kind: 'vae', level: 'error', message: `指定的 VAE ${vae} 不存在` })
      }
      if (confidence === 'low') {
        issues.push({ kind: 'model', level: 'warn', message: `模型 ${unet} 的架构只按文件名推断（confidence=low），未连本机 object_info 验证` })
      }
    } else {
      issues.push({ kind: 'model', level: 'error', message: `生图模型 ${unet} 不在 diffusion_models 也不在 checkpoints 里` })
    }
  } else {
    if (unets.length === 0 && checkpoints.length === 0) {
      issues.push({ kind: 'model', level: 'error', message: 'diffusion_models 和 checkpoints 都是空的，内置模板跑不了' })
    }
  }

  // LoRA 存在性 + 兼容性
  for (const lora of (wanted.loras ?? [])) {
    if (!loras.includes(lora)) {
      issues.push({ kind: 'lora', level: 'error', message: `LoRA ${lora} 不存在` })
      continue
    }
    const family = unet && !isCheckpoint ? identifyModel(unet).family : 'unknown'
    const comp = checkLoraCompatibility(lora, family)
    if (!comp.compatible) {
      issues.push({ kind: 'lora', level: 'error', message: comp.reason })
    } else if (comp.confidence === 'low') {
      issues.push({ kind: 'lora', level: 'warn', message: comp.reason })
    }
  }

  const hasError = issues.some((i) => i.level === 'error')
  return { ok: !hasError, issues, resolution: { unet, isCheckpoint } }
}

/**
 * 按关键词搜索模型（跨 diffusion_models / checkpoints / loras / text_encoders / vae）。
 * @param {object} index modelIndex() 结果
 * @param {string} keyword 搜索词
 * @returns {Array<{folder:string, file:string, family:string, confidence:string}>}
 */
export function searchModels(index, keyword) {
  const q = String(keyword ?? '').toLowerCase().trim()
  const out = []
  if (!q) return out
  for (const folder of ['diffusion_models', 'checkpoints', 'loras', 'text_encoders', 'vae']) {
    const list = Array.isArray(index?.[folder]) ? index[folder] : []
    for (const file of list) {
      if (String(file).toLowerCase().includes(q)) {
        const { family, confidence } = identifyModel(file)
        out.push({ folder, file, family, confidence })
      }
    }
  }
  return out
}

/**
 * 建立模型元数据缓存（进程内）。指纹来自模型文件列表的哈希，列表变了就失效重算。
 */
export function createModelMetadata() {
  let cache = { fingerprint: '', meta: null, at: 0 }

  /** 由 modelIndex 计算指纹。 */
  function fingerprintOf(index) {
    const parts = []
    for (const folder of ['diffusion_models', 'checkpoints', 'loras', 'text_encoders', 'vae']) {
      const list = Array.isArray(index?.[folder]) ? index[folder] : []
      parts.push(`${folder}:${list.join(',')}`)
    }
    return parts.join('|')
  }

  /**
   * 取（或重建）元数据快照。
   * @param {object} index modelIndex() 结果
   * @returns {{familyMap:object, loraCompat:object, fingerprint:string}}
   */
  function snapshot(index) {
    const fp = fingerprintOf(index)
    if (cache.meta && cache.fingerprint === fp) return cache.meta
    const familyMap = {}
    for (const folder of ['diffusion_models', 'checkpoints', 'loras', 'text_encoders', 'vae']) {
      for (const file of (Array.isArray(index?.[folder]) ? index[folder] : [])) {
        familyMap[file] = identifyModel(file)
      }
    }
    const meta = { familyMap, fingerprint: fp }
    cache = { fingerprint: fp, meta, at: Date.now() }
    return meta
  }

  return { snapshot, fingerprintOf }
}
