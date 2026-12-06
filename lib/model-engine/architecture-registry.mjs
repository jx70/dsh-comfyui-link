/**
 * lib/model-engine/architecture-registry.mjs —— 架构判断的单一事实来源（PHASE 9）
 * ============================================================================
 * 问题背景：旧执行链里 `inferModelFamily`（lib/comfy.mjs）与
 * `familyConfidence`（lib/model-manager.mjs）各维护一份正则表，和新引擎的
 * `classifyFilename`（lib/model-engine/model-detector.mjs）口径分裂 ——
 * 结果是同一个模型在「模型列表」显示 anima，在「执行链」却被当成 unknown，
 * 再被静默映射成 stable_diffusion。
 *
 * 本模块只做三件事，全部是纯函数、零 I/O：
 *   1. `resolveArchitecture(name)` —— 统一架构判断（委托 detectModel 的规则源）
 *   2. `hasDeploymentProfile(architecture)` —— 该架构有没有可用的
 *      依赖搭配规则（FAMILY_HINTS / adapter），没有就必须明确「无法判断」
 *   3. `dependencyCapability(architecture)` —— 把「架构已知」与
 *      「配套依赖已知」两个概念显式分开，避免把前者当后者用
 *
 * 边界（任务书 PHASE 9 目标一 / 目标三）：
 *   · 不重建第二套架构正则；规则来源只有 model-detector.mjs 的 FILENAME_RULES
 *   · 不参与用途判断（capabilities.mjs 的 labelModel 不动）
 *   · 不碰 LoRA 兼容表（model-manager.mjs 的 LORA_FAMILY_INCOMPAT 不动）
 *   · anima / krea 认得出架构，但配套文本编码器 / VAE 仍需用户确认，
 *     绝不因为名字就自动绑 qwen_image 编码器或 VAE
 */
import { classifyFilename } from './model-detector.mjs'
import { ARCHITECTURE, EVIDENCE_STRENGTH, CONFIDENCE_LEVEL } from './model-types.mjs'

/**
 * 深度冻结：DEPLOYMENT_PROFILES 是「依赖搭配规则」的唯一事实来源，
 * 必须连同嵌套对象和数组一起冻结，防止任何模块把「只读配置」当可变容器改。
 * 只冻结本模块自建的数据对象（不影响 model-types 里的共享枚举常量）。
 * 返回原对象（同 Object.freeze 语义），便于 re-export 时保持引用。
 */
function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return value
  seen.add(value)
  for (const key of Object.keys(value)) {
    deepFreeze(value[key], seen)
  }
  return Object.freeze(value)
}

/**
 * 架构 → 依赖搭配规则的可用性。
 *
 * "profile" 指「知道该配哪个 CLIPLoader.type / 哪些文本编码器关键词 / 哪些 VAE
 * 关键词」。这份知识目前只存在于 lib/comfy.mjs 的 FAMILY_HINTS 里（flux /
 * sd3 / sdxl / sd15 / hunyuan / cascade 六个）。
 *
 * anima / krea 属于 `unprofiled` 分支：架构已知（模型列表能显示），但配套依赖
 * 没有任何可靠依据 —— 这不是「认不出模型」，而是「认得出模型、认不出配套」。
 * 两者必须分开表达，否则调用方只能二选一：要么假装配好了（危险），
 * 要么假装模型不认识（丢信息）。
 */
export const DEPLOYMENT_AVAILABILITY = Object.freeze({
  /** 有依赖搭配规则：可以按规则推断 CLIPLoader.type / 编码器 / VAE 关键词 */
  PROFILED: 'profiled',
  /** 架构已知但没有依赖搭配规则：必须让用户显式指定，或改用 graph */
  UNPROFILED: 'unprofiled',
  /** 架构无法判断：任何依赖选择都没有依据 */
  UNKNOWN_ARCHITECTURE: 'unknown_architecture',
})

/** 有 FAMILY_HINTS 记录的架构（与 lib/comfy.mjs 的键一一对应，不得自行加条目）。 */
export const PROFILED_ARCHITECTURES = Object.freeze([
  ARCHITECTURE.FLUX,
  ARCHITECTURE.SD3,
  ARCHITECTURE.SDXL,
  ARCHITECTURE.SD15,
  ARCHITECTURE.HUNYUAN,
  ARCHITECTURE.CASCADE,
])

/**
 * 架构已知但配套依赖无可靠规则的架构。
 * 加新条目时必须同时确认：不因此自动选择任何编码器 / VAE。
 */
export const UNPROFILED_KNOWN_ARCHITECTURES = Object.freeze([
  ARCHITECTURE.ANIMA,
  ARCHITECTURE.KREA,
])

/**
 * 架构 → 依赖搭配规则（PHASE 10 从 lib/comfy.mjs 的 FAMILY_HINTS 迁入）。
 * 这是「知道该配哪个 CLIPLoader.type / 哪些文本编码器关键词 / 哪些 VAE 关键词」
 * 的唯一事实来源；lib/comfy.mjs 的 FAMILY_HINTS 改为 re-export 本表，
 * 不再在 comfy.mjs 里维护第二份数据。
 *
 * 每项：clipType（CLIPLoader.type）、clipTokens（文本编码器文件名关键词，按优先级）、
 *       vaeTokens（VAE 文件名关键词，按优先级）。
 * 注意：这些关键词只是「候选发现」线索，命中 ≠ 已验证兼容（见 dependency-matcher.mjs）。
 */
export const DEPLOYMENT_PROFILES = deepFreeze({
  flux: { clipType: 'flux', clipTokens: ['t5xxl', 't5', 'clip_l'], vaeTokens: ['ae', 'flux'] },
  sd3: { clipType: 'sd3', clipTokens: ['t5xxl', 'clip_g', 'clip_l', 't5'], vaeTokens: ['vae'] },
  sdxl: { clipType: 'sdxl', clipTokens: ['clip_l', 'sdxl'], vaeTokens: ['sdxl_vae', 'vae'] },
  sd15: { clipType: 'stable_diffusion', clipTokens: ['clip_l', 'vit_l'], vaeTokens: ['vae'] },
  hunyuan: { clipType: 'hunyuan_video', clipTokens: ['clip_l', 'llava'], vaeTokens: ['hunyuan', 'vae'] },
  cascade: { clipType: 'stable_cascade', clipTokens: ['clip_l'], vaeTokens: ['cascade', 'vae'] },
})

const PROFILED_SET = new Set(PROFILED_ARCHITECTURES)
const UNPROFILED_SET = new Set(UNPROFILED_KNOWN_ARCHITECTURES)

/**
 * 取某架构的依赖搭配规则；没有规则（unprofiled / unknown）返回 null。
 * 返回的 profile 只描述「按规则可以怎么选」，不含任何「已验证兼容」结论。
 */
export function deploymentProfile(architecture) {
  return DEPLOYMENT_PROFILES[architecture] ?? null
}

/**
 * 统一架构判断：唯一规则来源是 model-detector.mjs 的 FILENAME_RULES。
 *
 * @param {string} name 模型文件名（可带目录，内部只按文件名匹配）
 * @returns {{
 *   architecture: string,        // 已知架构字面量，或 'unknown'
 *   known: boolean,              // architecture !== 'unknown'
 *   confidence: string,          // 'high' | 'medium' | 'low'（纯文件名最高 medium）
 *   conflict: boolean,           // 文件名同时命中多个架构 → 保留冲突
 *   deployment: string,          // DEPLOYMENT_AVAILABILITY
 *   canInferDependencies: boolean, // 可以按规则推断依赖搭配（仅 profiled）
 *   warnings: string[],
 * }}
 */
export function resolveArchitecture(name) {
  const label = typeof name === 'string' ? name : ''
  let classified
  try {
    classified = classifyFilename(label)
  } catch (error) {
    // 规则表异常不得让执行链崩掉：降级为 unknown 并说明原因
    return makeResult({
      architecture: ARCHITECTURE.UNKNOWN,
      confidence: CONFIDENCE_LEVEL.LOW,
      conflict: false,
      warnings: [`架构判断异常（${error?.message ?? '未知错误'}），保留 unknown`],
    })
  }

  const architecture = classified?.architecture ?? ARCHITECTURE.UNKNOWN
  const conflict = classified?.conflict === true
  const confidence = conflict
    ? CONFIDENCE_LEVEL.LOW
    : (classified?.level ?? CONFIDENCE_LEVEL.LOW)
  return makeResult({ architecture, confidence, conflict, warnings: Array.isArray(classified?.warnings) ? classified.warnings.slice() : [] })
}

function makeResult({ architecture, confidence, conflict, warnings }) {
  const known = architecture !== ARCHITECTURE.UNKNOWN
  const deployment = !known
    ? DEPLOYMENT_AVAILABILITY.UNKNOWN_ARCHITECTURE
    : (PROFILED_SET.has(architecture)
      ? DEPLOYMENT_AVAILABILITY.PROFILED
      : (UNPROFILED_SET.has(architecture)
        ? DEPLOYMENT_AVAILABILITY.UNPROFILED
        : DEPLOYMENT_AVAILABILITY.UNPROFILED))
  return {
    architecture,
    known,
    confidence,
    conflict,
    deployment,
    canInferDependencies: deployment === DEPLOYMENT_AVAILABILITY.PROFILED,
    warnings,
  }
}

/**
 * 该架构有没有可用的依赖搭配规则。
 * 注意：`true` 只表示「有规则可依」，不代表这套依赖已经验证过兼容。
 */
export function hasDeploymentProfile(architecture) {
  return PROFILED_SET.has(architecture)
}

/**
 * 依赖能力的三态描述，供执行链与报告区分：
 *   'inferable'    —— 有规则，可以推断（仍需 object_info 校验类型合法）
 *   'unprofiled'   —— 架构已知但无规则，必须用户显式指定或改用 graph
 *   'undeterminable' —— 架构都未确定，任何选择都是猜
 */
export function dependencyCapability(architecture) {
  if (PROFILED_SET.has(architecture)) return 'inferable'
  if (UNPROFILED_SET.has(architecture)) return 'unprofiled'
  return 'undeterminable'
}

/** 证据强度：纯文件名判断永远不高于 medium（任务书：弱证据不得伪装高置信度）。 */
export function filenameEvidenceStrength(confidence) {
  if (confidence === CONFIDENCE_LEVEL.LOW) return EVIDENCE_STRENGTH.WEAK
  return EVIDENCE_STRENGTH.MEDIUM
}
