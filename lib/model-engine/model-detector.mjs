/**
 * lib/model-engine/model-detector.mjs —— 多来源模型识别器（ModelDetector）
 * ============================================================================
 * 职责（纯逻辑，零 I/O、零网络、不读权重、不执行模型文件）：
 *   detectModel(input, environment) → ModelDescriptor
 *
 * 识别来源（第三阶段扩展）：
 *   1. 文件名（弱证据）
 *   2. safetensors header metadata（中强度，不视为绝对正确）
 *   3. safetensors tensor 结构特征（弱/中，来自 tensor-inspector）
 *   4. ComfyUI 运行时信息（节点/模型存在性只作证据，绝不确认架构）
 *   5. 用户/调用方显式指定（强证据，不被弱证据静默覆盖）
 *   6. 已验证工作流（强证据）
 *   7. 能力标签（只进 capabilities，绝不反推架构）
 *
 * 立场：
 *   · 文件名只作弱证据；unknown 一等公民，绝不映射到 sd15/sdxl/stable_diffusion。
 *   · 冲突一律保留、可追溯，并降低置信度 / 标 needs_confirmation。
 *   · 本模块只产出描述，不做兼容放行、不放宽 strict。
 *   · 用户指定架构不能被文件名弱证据静默覆盖；metadata 也不被视为绝对正确。
 * ============================================================================
 */
import {
  ARCHITECTURE,
  CAPABILITY,
  CONFIDENCE_LEVEL,
  DETECTION_STATUS,
  EVIDENCE_SOURCE,
  EVIDENCE_STRENGTH,
  MODEL_TYPE,
  isKnownArchitecture,
} from './model-types.mjs'
import { createModelDescriptor } from './model-descriptor.mjs'
import { inspectTensors } from './tensor-inspector.mjs'

/**
 * 文件名 → 架构的识别规则表。命中多条不同架构时按冲突处理。
 * 注意：这里比旧 inferModelFamily 更全，但绝不改旧函数行为。
 */
const FILENAME_RULES = Object.freeze([
  { re: /\bsd[_-]?3(?:[._-]?5)?(?:[._-]|$)|^sd[_-]?3/i, architecture: ARCHITECTURE.SD3, detail: '文件名含 sd3/sd_3/sd3.5 特征' },
  { re: /flux/i, architecture: ARCHITECTURE.FLUX, detail: '文件名含 flux 特征' },
  { re: /hunyuan/i, architecture: ARCHITECTURE.HUNYUAN, detail: '文件名含 hunyuan 特征' },
  { re: /cascade/i, architecture: ARCHITECTURE.CASCADE, detail: '文件名含 cascade 特征' },
  { re: /anima/i, architecture: ARCHITECTURE.ANIMA, detail: '文件名含 anima 特征（仅标识架构，不代表其配套 qwen_image 编码器）' },
  { re: /krea/i, architecture: ARCHITECTURE.KREA, detail: '文件名含 krea 特征' },
  { re: /illustrious|noobai|pony|realistic[._-]?vision[._-]?xl|\bsdxl\b|sd[._-]?xl|xl[_-]/i, architecture: ARCHITECTURE.SDXL, detail: '文件名含 sdxl 系特征（含 illustrious/noobai/pony/realistic-vision-xl）' },
  { re: /realistic[._-]?vision/i, architecture: ARCHITECTURE.SDXL, detail: '文件名含 realistic-vision（无 xl 后缀，仅弱候选，可能是 sdxl 或 sd15 系）', weak: true },
  { re: /sd1[._-]?5|v1[._-]?5|\bsd15\b/i, architecture: ARCHITECTURE.SD15, detail: '文件名含 sd1.5/v1.5 特征' },
])

/** 用途标签 → 能力（只输出 capabilities，绝不反推 architecture）。 */
const LABEL_TO_CAPABILITY = Object.freeze([
  { re: /文生图|txt2img|text.?to.?image|generate/i, capability: CAPABILITY.TXT2IMG },
  { re: /图生图|img2img/i, capability: CAPABILITY.IMG2IMG },
  { re: /局部重绘|inpaint/i, capability: CAPABILITY.INPAINT },
  { re: /参考图|reference.?edit/i, capability: CAPABILITY.REFERENCE_EDIT },
  { re: /抠图|matting|rembg/i, capability: CAPABILITY.MATTING },
  { re: /放大|upscale|超分/i, capability: CAPABILITY.UPSCALE },
  { re: /控制|controlnet|姿态|线稿|深度/i, capability: CAPABILITY.CONTROLNET },
])

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** 单一文件名来源的架构识别；返回 {architecture, level, matches, warnings, conflict}。 */
export function classifyFilename(filename) {
  const name = typeof filename === 'string' ? filename : ''
  const matches = []
  for (const rule of FILENAME_RULES) {
    if (rule.re.test(name)) {
      matches.push({ architecture: rule.architecture, detail: rule.detail, weak: rule.weak === true })
    }
  }
  const warnings = []
  const distinct = [...new Set(matches.map((m) => m.architecture))]
  if (distinct.length > 1) {
    warnings.push(`文件名命中多个架构特征（${distinct.join('、')}），保留冲突不做猜测`)
    return { architecture: ARCHITECTURE.UNKNOWN, level: CONFIDENCE_LEVEL.LOW, matches, warnings, conflict: true }
  }
  if (matches.length === 0) {
    warnings.push('文件名未命中任何已知架构特征，保留 unknown')
    return { architecture: ARCHITECTURE.UNKNOWN, level: CONFIDENCE_LEVEL.LOW, matches, warnings, conflict: false }
  }
  const weak = matches.some((m) => m.weak) && !matches.some((m) => !m.weak)
  if (weak) warnings.push('仅凭弱特征词推断的架构候选，置信度低，需进一步证据确认')
  return {
    architecture: matches[0].architecture,
    level: weak ? CONFIDENCE_LEVEL.LOW : CONFIDENCE_LEVEL.MEDIUM,
    matches,
    warnings,
    conflict: false,
  }
}

/** 用途标签 → 能力标识。 */
function capabilitiesFromLabels(labels) {
  if (!Array.isArray(labels)) return []
  const out = []
  for (const label of labels) {
    if (typeof label !== 'string') continue
    for (const rule of LABEL_TO_CAPABILITY) {
      if (rule.re.test(label)) out.push(rule.capability)
    }
    if (Object.values(CAPABILITY).includes(label)) out.push(label)
  }
  return [...new Set(out)]
}

/** 强证据来源（向后兼容：metadataArchitecture 旧参数仍算强证据）。 */
function strongEvidenceFrom(env) {
  const out = []
  const push = (source, value, detail) => {
    if (typeof value !== 'string') return
    const v = value.trim()
    if (v === '' || v === ARCHITECTURE.UNKNOWN) return
    out.push({ source, value: v, strength: EVIDENCE_STRENGTH.STRONG, detail })
  }
  push(EVIDENCE_SOURCE.USER, env.userArchitecture, '用户显式指定的架构')
  push(EVIDENCE_SOURCE.USER, env.declaredArchitecture, '调用方声明的架构')
  push(EVIDENCE_SOURCE.COMFYUI, env.comfyuiArchitecture, 'ComfyUI 提供的架构信息')
  push(EVIDENCE_SOURCE.METADATA, env.metadataArchitecture, '调用方声明的模型元数据架构')
  push(EVIDENCE_SOURCE.WORKFLOW, env.workflowArchitecture, '已验证工作流声明的架构')
  return out
}

/** metadata 键中保守提取架构线索（只认明确键 + 已知架构值；中强度，不绝对）。 */
const METADATA_ARCH_KEYS = ['architecture', 'model_family', 'modelfamily', 'model_type', 'base_model', 'basemodel']
function metadataClaimFrom(safetensors) {
  const meta = safetensors && typeof safetensors === 'object' && isPlainObject(safetensors.metadata)
    ? safetensors.metadata
    : null
  if (!meta) return null
  for (const key of METADATA_ARCH_KEYS) {
    const raw = meta[key]
    if (typeof raw !== 'string') continue
    const value = raw.trim().toLowerCase()
    if (isKnownArchitecture(value)) {
      return { architecture: value, key, raw: raw.slice(0, 256) }
    }
  }
  return null
}

/** 从 safetensors 结果或显式 tensorFeatures 得到结构特征结论。 */
function tensorClaimFrom(env) {
  let features = env.tensorFeatures
  if (!features) {
    const s = env.safetensors
    if (s && typeof s === 'object') {
      // safetensors 可以是 readSafetensorsHeader 的返回（含 metadata/tensors）
      if (Array.isArray(s.tensors) || isPlainObject(s.metadata)) {
        features = inspectTensors({ metadata: s.metadata, tensors: s.tensors })
      }
    }
  }
  if (!features || typeof features !== 'object') return null
  if (!isKnownArchitecture(features.architecture)) return { ...features, architecture: ARCHITECTURE.UNKNOWN }
  return features
}

/** 把一条架构主张转成 evidence 条目。 */
function claimEvidence(claim, source, strength, detail) {
  // 强证据条目的架构在 .value；metadata/tensor 条目的架构在 .architecture。
  const arch = isKnownArchitecture(claim.architecture) ? claim.architecture
    : (isKnownArchitecture(claim.value) ? claim.value : ARCHITECTURE.UNKNOWN)
  return {
    source,
    strength,
    value: claim.raw ?? claim.value ?? claim.architecture ?? null,
    detail,
    architecture: arch === ARCHITECTURE.UNKNOWN ? null : arch,
  }
}

/**
 * detectModel —— 多来源识别，产出统一 ModelDescriptor。
 *
 * @param {string|object} input 文件名字符串，或 {filename,name,id,modelType,...}
 * @param {object} environment 运行环境/额外证据（可选，全部向后兼容）
 *   - userArchitecture / declaredArchitecture / comfyuiArchitecture /
 *     metadataArchitecture / workflowArchitecture: 强证据（旧参数保留）
 *   - safetensors: readSafetensorsHeader 的返回 {ok,metadata,tensors,error,warnings}
 *   - tensorFeatures: inspectTensors 的返回（优先于 safetensors 内部推断）
 *   - comfyuiRuntime: {nodes?:string[], models?:string[], available?:boolean, error?:string}
 *     节点/模型存在性只作证据，绝不确认架构
 *   - capabilityLabels: string[] 用途标签（只作 capabilities）
 *   - availableNodes: string[] 本机节点清单（上下文，不据此判架构）
 *   - modelType: 覆盖模型类型（合法值才用）
 * @returns {object} ModelDescriptor（结构稳定、可无损 JSON 序列化）
 */
export function detectModel(input = {}, environment = {}) {
  let filename = ''
  let base = {}
  if (typeof input === 'string') {
    filename = input
  } else if (isPlainObject(input)) {
    filename = typeof input.filename === 'string' ? input.filename : ''
    base = input
  }
  const env = { ...base, ...(isPlainObject(environment) ? environment : {}) }
  if (filename === '' && typeof env.filename === 'string') filename = env.filename

  const evidence = []
  const warnings = []
  const errors = []
  let status = DETECTION_STATUS.UNKNOWN

  // ── 1. 文件名弱证据 ──────────────────────────────────────────────────
  const fileResult = classifyFilename(filename)
  for (const match of fileResult.matches) {
    evidence.push({
      source: EVIDENCE_SOURCE.FILENAME,
      strength: EVIDENCE_STRENGTH.WEAK,
      value: filename,
      detail: match.detail,
      architecture: match.architecture,
    })
  }
  warnings.push(...fileResult.warnings)

  // ── 2. 能力标签：只进 capabilities ───────────────────────────────────
  const capabilities = capabilitiesFromLabels(env.capabilityLabels)
  if (env.capabilityLabels !== undefined) {
    evidence.push({
      source: EVIDENCE_SOURCE.CAPABILITY_LABEL,
      strength: EVIDENCE_STRENGTH.WEAK,
      value: Array.isArray(env.capabilityLabels) ? env.capabilityLabels.slice(0, 20) : null,
      detail: '能力标签仅说明用途，不参与架构判定',
      architecture: null,
    })
  }

  // ── 3. safetensors header 读取状态：异常不崩溃、保留文件名结果 ────────
  const safetensors = env.safetensors
  if (safetensors && typeof safetensors === 'object') {
    if (safetensors.ok === false) {
      warnings.push(`safetensors header 不可用：${safetensors.error ?? '未知原因'}；保留其他来源的识别结果`)
      for (const w of (Array.isArray(safetensors.warnings) ? safetensors.warnings : [])) warnings.push(`header：${w}`)
    } else if (Array.isArray(safetensors.warnings)) {
      for (const w of safetensors.warnings) warnings.push(`header：${w}`)
    }
  }

  // ── 4. 强证据 ────────────────────────────────────────────────────────
  const strong = strongEvidenceFrom(env)
  for (const e of strong) {
    evidence.push(claimEvidence(e, e.source, EVIDENCE_STRENGTH.STRONG, e.detail))
  }

  // ── 5. metadata 线索（中强度，不视为绝对） ───────────────────────────
  const metaClaim = metadataClaimFrom(safetensors)
  if (metaClaim) {
    evidence.push(claimEvidence(
      metaClaim, EVIDENCE_SOURCE.METADATA, EVIDENCE_STRENGTH.MEDIUM,
      `header metadata.${metaClaim.key} 声明架构=${metaClaim.architecture}（元数据作中强度证据，需交叉验证）`,
    ))
  }

  // ── 6. tensor 结构特征 ───────────────────────────────────────────────
  const tensorFeatures = tensorClaimFrom(env)
  if (tensorFeatures) {
    const tStrength = tensorFeatures.level === CONFIDENCE_LEVEL.MEDIUM
      ? EVIDENCE_STRENGTH.MEDIUM : EVIDENCE_STRENGTH.WEAK
    if (isKnownArchitecture(tensorFeatures.architecture)) {
      evidence.push(claimEvidence(
        tensorFeatures, EVIDENCE_SOURCE.TENSOR_SHAPE, tStrength,
        `tensor 结构特征指向 ${tensorFeatures.architecture}（${tensorFeatures.matches?.length ?? 0} 条规则）`,
      ))
    } else {
      // 识别到结构但无架构结论（或不认识）：仍留一条 architecture=null 的可追溯证据
      evidence.push({
        source: EVIDENCE_SOURCE.TENSOR_SHAPE,
        strength: EVIDENCE_STRENGTH.WEAK,
        value: tensorFeatures.matches?.map((m) => m.id) ?? null,
        detail: 'tensor 结构特征未形成架构结论',
        architecture: null,
      })
    }
    warnings.push(...(Array.isArray(tensorFeatures.warnings) ? tensorFeatures.warnings : []))
  }

  // ── 7. ComfyUI 运行时信息：只作证据，绝不确认架构 ─────────────────────
  const runtime = env.comfyuiRuntime
  if (runtime && typeof runtime === 'object') {
    if (runtime.available === false || typeof runtime.error === 'string') {
      warnings.push(`ComfyUI 运行时信息不可用：${runtime.error ?? '未提供'}；不作为模型不支持的证据`)
    } else {
      evidence.push({
        source: EVIDENCE_SOURCE.COMFYUI,
        strength: EVIDENCE_STRENGTH.WEAK,
        value: {
          nodes: Array.isArray(runtime.nodes) ? runtime.nodes.slice(0, 50) : [],
          models: Array.isArray(runtime.models) ? runtime.models.slice(0, 50) : [],
        },
        detail: '本机节点/模型存在性只作证据，不据此确认模型架构',
        architecture: null, // 关键：节点存在 ≠ 架构确认
      })
    }
  }

  // ── 8. 汇总架构与冲突 ────────────────────────────────────────────────
  let architecture = ARCHITECTURE.UNKNOWN
  let level = CONFIDENCE_LEVEL.LOW
  const strongArch = [...new Set(strong.map((e) => e.value))]
  // 辅助来源（metadata + tensor + 文件名）的架构主张，用于一致/冲突判断
  const auxClaims = []
  if (metaClaim) auxClaims.push({ architecture: metaClaim.architecture, source: EVIDENCE_SOURCE.METADATA, strength: EVIDENCE_STRENGTH.MEDIUM })
  if (tensorFeatures && isKnownArchitecture(tensorFeatures.architecture)) {
    auxClaims.push({
      architecture: tensorFeatures.architecture,
      source: EVIDENCE_SOURCE.TENSOR_SHAPE,
      strength: tensorFeatures.level === CONFIDENCE_LEVEL.MEDIUM ? EVIDENCE_STRENGTH.MEDIUM : EVIDENCE_STRENGTH.WEAK,
    })
  }
  if (fileResult.architecture !== ARCHITECTURE.UNKNOWN) {
    auxClaims.push({ architecture: fileResult.architecture, source: EVIDENCE_SOURCE.FILENAME, strength: EVIDENCE_STRENGTH.WEAK })
  }

  if (strongArch.length > 1) {
    // 强证据之间冲突：保留 unknown（向后兼容第二阶段测试）
    warnings.push(`强证据之间架构冲突（${strongArch.join('、')}），保留 unknown 待确认`)
    status = DETECTION_STATUS.NEEDS_CONFIRMATION
  } else if (strongArch.length === 1) {
    architecture = strongArch[0]
    level = CONFIDENCE_LEVEL.HIGH
    status = DETECTION_STATUS.READY
    // 辅助来源冲突：用户指定不被静默覆盖，但必须记录冲突、降级、要求确认
    for (const claim of auxClaims) {
      if (claim.architecture !== architecture) {
        warnings.push(`架构证据冲突：${claim.source} 指向 ${claim.architecture}，强证据指向 ${architecture}；以强证据为准但置信度降级`)
        evidence.push(claimEvidence(
          { architecture: claim.architecture, raw: claim.architecture },
          claim.source === EVIDENCE_SOURCE.FILENAME ? EVIDENCE_SOURCE.LEGACY_FAMILY : claim.source,
          EVIDENCE_STRENGTH.WEAK,
          `与强证据冲突的 ${claim.source} 架构结论`,
        ))
        level = CONFIDENCE_LEVEL.MEDIUM
        status = DETECTION_STATUS.NEEDS_CONFIRMATION
      } else {
        evidence.push(claimEvidence(
          { architecture: claim.architecture, raw: claim.architecture },
          claim.source, EVIDENCE_STRENGTH.WEAK,
          `与强证据一致的 ${claim.source} 旁证`,
        ))
      }
    }
  } else if (auxClaims.length > 0) {
    // 无强证据：综合 metadata / tensor / 文件名
    const auxArch = [...new Set(auxClaims.map((c) => c.architecture))]
    if (auxArch.length > 1) {
      warnings.push(`辅助证据之间架构冲突（${auxArch.join('、')}），保留 unknown 待确认`)
      status = DETECTION_STATUS.NEEDS_CONFIRMATION
    } else {
      architecture = auxArch[0]
      // 置信度取佐证中最高：metadata+tensor 两条独立中等证据一致 → medium；仅文件名 → 依 fileResult.level
      const hasTwoCorroborating = auxClaims.length >= 2
      level = hasTwoCorroborating ? CONFIDENCE_LEVEL.MEDIUM : auxClaims[0].strength === EVIDENCE_STRENGTH.MEDIUM
        ? CONFIDENCE_LEVEL.MEDIUM
        : fileResult.level
      status = DETECTION_STATUS.NEEDS_CONFIRMATION
      warnings.push('架构未获用户/ComfyUI 等强证据确认；仅凭文件或结构证据，不得据此放宽严格校验')
    }
  } else {
    // 全来源不足：unknown，并留一条可追溯的「无可用架构证据」记录
    status = DETECTION_STATUS.UNKNOWN
    if (evidence.length === 0) {
      evidence.push({
        source: EVIDENCE_SOURCE.FILENAME,
        strength: EVIDENCE_STRENGTH.WEAK,
        value: filename || null,
        detail: '所有来源均未提供可用的架构证据，保持 unknown',
        architecture: null,
      })
    }
  }

  // ── 9. 组装 descriptor ───────────────────────────────────────────────
  const availableNodes = Array.isArray(env.availableNodes) ? env.availableNodes.filter((n) => typeof n === 'string') : []
  const descriptor = createModelDescriptor({
    id: filename || (typeof base.id === 'string' ? base.id : ''),
    name: (typeof base.name === 'string' ? base.name : '') || filename || 'unknown',
    filename,
    modelType: typeof env.modelType === 'string' ? env.modelType : MODEL_TYPE.DIFFUSION_MODEL,
    architecture,
    architectureVersion: typeof env.architectureVersion === 'string' ? env.architectureVersion : null,
    capabilities,
    confidence: { level, score: null },
    evidence,
    requirements: { textEncoder: null, vae: null, nodes: availableNodes },
    dependencies: { textEncoder: null, vae: null, loras: [] },
    compatibility: { status, warnings, errors },
  })
  return descriptor
}

/** 精简识别结果（architecture/confidence/evidence/capabilities/warnings）。 */
export function detectModelResult(input = {}, environment = {}) {
  const d = detectModel(input, environment)
  return {
    architecture: d.architecture,
    confidence: d.confidence,
    evidence: d.evidence,
    capabilities: d.capabilities,
    warnings: d.compatibility.warnings,
  }
}
