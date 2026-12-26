/**
 * lib/model-engine/adapters/sdxl-adapter.mjs —— SDXL 架构适配器
 * ============================================================================
 * 依据（项目内可核对的可靠事实）：
 *   · lib/comfy.mjs FAMILY_HINTS.sdxl = { clipType:'sdxl',
 *       clipTokens:['clip_l','sdxl'], vaeTokens:['sdxl_vae','vae'] }
 *   · buildTxt2Img(checkpoint) 用 CheckpointLoaderSimple 单节点带出 MODEL/CLIP/VAE；
 *     本机真实 checkpoints/fake-illustrious-sdxl.safetensors 走的就是这条路径。
 *   · buildTxt2Img(unet) 用 UNETLoader + CLIPLoader(type=sdxl) + VAELoader。
 *   · tensor-inspector 的 sdxl-conditioner-dual-text-encoder / sdxl-unet-transformer-512
 *     是本机 fake-illustrious 实测结构（双文本编码器 + 512 维 transformer）。
 *
 * 边界：
 *   · SDXL 系（illustrious / pony / noobai / realistic-vision-xl）架构识别由 ModelDetector 负责，
 *     本 Adapter 只在 architecture===sdxl 时适用，不重复文件名正则。
 *   · 不把 qwen/t5 系编码器/VAE 自动绑为 SDXL 依赖（本机 TE/VAE 目录恰为 qwen 系）。
 *   · 不自动选第一个候选；能力只声明不反推架构。
 * ============================================================================
 */
import { ARCHITECTURE, CAPABILITY } from '../model-types.mjs'
import { DEPENDENCY_ROLE, DEPENDENCY_TYPE } from '../dependency-types.mjs'
import { ADAPTER_STATUS, ANALYZER_EVIDENCE_SOURCE as ES, ANALYSIS_EVIDENCE_STRENGTH as STRENGTH } from '../adapter-types.mjs'
import { BaseAdapter, evidence, jsonSafe } from './base-adapter.mjs'

const BUNDLE_EVIDENCE = '基于 lib/comfy.mjs FAMILY_HINTS.sdxl、buildTxt2Img 分支与本机 fake-illustrious 实测结构'

export const SDXL_ARCHITECTURE_HINT = Object.freeze({
  clipType: 'sdxl',
  clipTokens: ['clip_l', 'sdxl'],
  vaeTokens: ['sdxl_vae', 'vae'],
})

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}

class SDXLAdapter extends BaseAdapter {
  constructor() {
    super({
      id: 'sdxl',
      name: 'SDXL 架构适配器',
      architecture: ARCHITECTURE.SDXL,
      architectureVersions: ['xl', 'illustrious', 'pony', 'noobai'],
      supportedCapabilities: [CAPABILITY.TXT2IMG, CAPABILITY.IMG2IMG, CAPABILITY.INPAINT, CAPABILITY.LORA, CAPABILITY.CONTROLNET],
      supportedDependencyRoles: [DEPENDENCY_ROLE.TEXT_ENCODER, DEPENDENCY_ROLE.VAE, DEPENDENCY_ROLE.LORA, DEPENDENCY_ROLE.CONTROLNET],
      evidenceRequirements: {
        architecture: 'ModelDescriptor.architecture 必须为 sdxl（含 pony/illustrious/noobai 等 SDXL 系）',
        confidence: '置信度 low 时标 needs_confirmation；tensor 双编码器证据可作中等旁证',
      },
    })
  }

  resolveRequirements(modelDescriptor = {}, _options = {}) {
    const model = isPlainObject(modelDescriptor) ? modelDescriptor : {}
    const ev = [evidence(ES.ADAPTER_RULE, STRENGTH.MEDIUM, SDXL_ARCHITECTURE_HINT, BUNDLE_EVIDENCE)]
    const modelType = typeof model.modelType === 'string' ? model.modelType : ''

    // 整合包：自带 MODEL/CLIP/VAE，不生成外部 TE/VAE 依赖。
    if (modelType === 'checkpoint') {
      return jsonSafe({
        dependencies: [],
        evidence: [...ev, evidence(ES.MODEL_DESCRIPTOR, STRENGTH.MEDIUM, modelType, '整合包自带 MODEL/CLIP/VAE')],
        warnings: [],
        note: 'checkpoint 整合包不生成外部 TE/VAE 依赖',
      })
    }

    const deps = [
      jsonSafe({
        role: DEPENDENCY_ROLE.TEXT_ENCODER,
        type: DEPENDENCY_TYPE.TEXT_ENCODER,
        required: true,
        nameHints: SDXL_ARCHITECTURE_HINT.clipTokens,
        clipType: SDXL_ARCHITECTURE_HINT.clipType,
        status: 'unknown',
        note: '需要 SDXL 兼容文本编码器（clip_l/sdxl 线索）；不自动绑 qwen/t5，不自动选第一个',
      }),
      jsonSafe({
        role: DEPENDENCY_ROLE.VAE,
        type: DEPENDENCY_TYPE.VAE,
        required: true,
        nameHints: SDXL_ARCHITECTURE_HINT.vaeTokens,
        status: 'unknown',
        note: '需要 SDXL 兼容 VAE（sdxl_vae/vae 线索）；不自动绑 qwen VAE，不自动选第一个',
      }),
    ]
    return jsonSafe({ dependencies: deps, evidence: ev, warnings: [], note: '三件套路径：TE/VAE 角色要求，具体文件交 DependencyResolver' })
  }

  inspectWorkflowRequirements(modelDescriptor = {}, _runtimeSnapshot = {}) {
    const model = isPlainObject(modelDescriptor) ? modelDescriptor : {}
    const isCheckpoint = model.modelType === 'checkpoint'
    const loaders = isCheckpoint
      ? ['CheckpointLoaderSimple']
      : ['UNETLoader', 'CLIPLoader', 'VAELoader']
    const common = ['CLIPTextEncode', 'KSampler', 'VAEDecode', 'SaveImage']
    return jsonSafe({
      nodes: [...loaders, ...common],
      nodesByRole: { loaders, common },
      evidence: [evidence(ES.ADAPTER_RULE, STRENGTH.MEDIUM, { loaders, common }, BUNDLE_EVIDENCE)],
      warnings: [],
      note: '节点存在性只作结构要求，需 runtime.inspectNodeCompatibility 才能判兼容',
    })
  }
}

export function createSDXLAdapter() { return new SDXLAdapter() }
export default createSDXLAdapter
