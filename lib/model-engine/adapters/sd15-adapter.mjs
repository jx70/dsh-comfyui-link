/**
 * lib/model-engine/adapters/sd15-adapter.mjs —— SD 1.5 架构适配器
 * ============================================================================
 * 依据（项目内可核对的可靠事实）：
 *   · lib/comfy.mjs FAMILY_HINTS.sd15 = { clipType:'stable_diffusion',
 *       clipTokens:['clip_l','vit_l'], vaeTokens:['vae'] }
 *   · buildTxt2Img(checkpoint) 用 CheckpointLoaderSimple 单节点带出 MODEL/CLIP/VAE
 *   · buildTxt2Img(unet) 用 UNETLoader + CLIPLoader(type=stable_diffusion) + VAELoader
 *   · 两种路径的采样/文本编码/解码节点：CLIPTextEncode / KSampler / VAEDecode / SaveImage
 *
 * 边界：
 *   · 只声明「架构识别 + 有依据的依赖要求 + 节点要求」，不做文件名→具体文件绑定。
 *   · 不自动选第一个编码器/VAE；候选与兼容验证交给 DependencyResolver / Analyzer。
 *   · 能力（txt2img 等）只按声明列出，不反推架构、不自动标 available。
 * ============================================================================
 */
import { ARCHITECTURE, CAPABILITY } from '../model-types.mjs'
import { DEPENDENCY_ROLE, DEPENDENCY_TYPE } from '../dependency-types.mjs'
import { ADAPTER_STATUS, ANALYZER_EVIDENCE_SOURCE as ES, ANALYSIS_EVIDENCE_STRENGTH as STRENGTH } from '../adapter-types.mjs'
import { BaseAdapter, evidence, jsonSafe, strArray } from './base-adapter.mjs'

const BUNDLE_EVIDENCE = '基于 lib/comfy.mjs FAMILY_HINTS.sd15 与 buildTxt2Img 的整合包/三件套分支结构'

export const SD15_ARCHITECTURE_HINT = Object.freeze({
  clipType: 'stable_diffusion',
  clipTokens: ['clip_l', 'vit_l'],
  vaeTokens: ['vae'],
})

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}

class SD15Adapter extends BaseAdapter {
  constructor() {
    super({
      id: 'sd15',
      name: 'SD 1.5 架构适配器',
      architecture: ARCHITECTURE.SD15,
      architectureVersions: ['1.5'],
      supportedCapabilities: [CAPABILITY.TXT2IMG, CAPABILITY.IMG2IMG, CAPABILITY.INPAINT, CAPABILITY.LORA],
      supportedDependencyRoles: [DEPENDENCY_ROLE.TEXT_ENCODER, DEPENDENCY_ROLE.VAE, DEPENDENCY_ROLE.LORA],
      evidenceRequirements: {
        architecture: 'ModelDescriptor.architecture 必须为 sd15',
        confidence: '置信度 low 时标 needs_confirmation，不用弱文件名证据放宽',
      },
    })
  }

  /** 整合包(checkpoint)自带三件套；三件套(unet)才需要 TE+VAE 依赖。 */
  resolveRequirements(modelDescriptor = {}, _options = {}) {
    const model = isPlainObject(modelDescriptor) ? modelDescriptor : {}
    const deps = []
    const ev = [evidence(ES.ADAPTER_RULE, STRENGTH.MEDIUM, SD15_ARCHITECTURE_HINT, BUNDLE_EVIDENCE)]
    const modelType = typeof model.modelType === 'string' ? model.modelType : ''

    // 整合包：不需要 TE / VAE 外部依赖（CLIP/VAE 由 checkpoint 自带）。
    if (modelType === 'checkpoint') {
      return jsonSafe({
        dependencies: [],
        evidence: [...ev, evidence(ES.MODEL_DESCRIPTOR, STRENGTH.MEDIUM, modelType, '整合包自带 MODEL/CLIP/VAE，不要求外部 TE/VAE')],
        warnings: [],
        note: 'checkpoint 整合包不生成外部 TE/VAE 依赖',
      })
    }

    // 三件套（diffusion_model）：需要 TE + VAE；只声明角色与线索词，不绑定具体文件。
    deps.push(jsonSafe({
      role: DEPENDENCY_ROLE.TEXT_ENCODER,
      type: DEPENDENCY_TYPE.TEXT_ENCODER,
      required: true,
      nameHints: SD15_ARCHITECTURE_HINT.clipTokens,
      clipType: SD15_ARCHITECTURE_HINT.clipType,
      status: 'unknown',
      note: '需要 SD1.5 兼容文本编码器；不自动选本机第一个文件',
    }))
    deps.push(jsonSafe({
      role: DEPENDENCY_ROLE.VAE,
      type: DEPENDENCY_TYPE.VAE,
      required: true,
      nameHints: SD15_ARCHITECTURE_HINT.vaeTokens,
      status: 'unknown',
      note: '需要 SD1.5 兼容 VAE；不自动选本机第一个文件',
    }))
    return jsonSafe({ dependencies: deps, evidence: ev, warnings: [], note: '三件套路径：TE/VAE 角色要求，具体文件交 DependencyResolver' })
  }

  /** 节点要求：区分整合包与三件套的加载节点，其余是共用出图节点。 */
  inspectWorkflowRequirements(modelDescriptor = {}, _runtimeSnapshot = {}) {
    const model = isPlainObject(modelDescriptor) ? modelDescriptor : {}
    const isCheckpoint = model.modelType === 'checkpoint'
    const loaders = isCheckpoint
      ? ['CheckpointLoaderSimple']
      : ['UNETLoader', 'CLIPLoader', 'VAELoader']
    const common = ['CLIPTextEncode', 'KSampler', 'VAEDecode', 'SaveImage']
    return jsonSafe({
      nodes: [...loaders, ...common],
      nodesByRole: {
        loaders,
        common,
      },
      evidence: [evidence(ES.ADAPTER_RULE, STRENGTH.MEDIUM, { loaders, common }, BUNDLE_EVIDENCE)],
      warnings: [],
      note: '节点存在性只作结构要求，需 runtime.inspectNodeCompatibility 才能判兼容',
    })
  }
}

export function createSD15Adapter() { return new SD15Adapter() }
export default createSD15Adapter
