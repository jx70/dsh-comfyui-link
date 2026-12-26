/**
 * lib/model-engine/tensor-inspector.mjs —— 从 safetensors header 结构特征识别架构
 * ============================================================================
 * 职责（纯逻辑，零 I/O、零网络、不读权重内容）：
 *   inspectTensors({metadata, tensors}) → {architecture, level, matches, warnings, conflict}
 *
 * 立场（与任务书一致）：
 *   · 每条规则都有本机实测依据（见每条规则的 basis 字段）。
 *   · 不凭单个 tensor 名认定架构；多条独立特征一致才提高置信度。
 *   · 不确定只产生弱证据；不认识保持 unknown；绝不映射到 sd15/sdxl/stable_diffusion。
 *   · 不因本机存在某节点就推断模型架构（节点存在性完全不在这里）。
 *   · 实测反例：fake-illustrious 的 input_blocks.0.0.weight shape=[320,4,3,3]，
 *     in_channels=4 与 SD1.5 相同 —— 因此不用「输入通道数」区分 SDXL/SD1.5。
 *
 * 识别规则来源：本机 2026-12-05 实测 header（fake-anima / fake-krea2 /
 * fake_qwen_image_2 / fake-illustrious-sdxl）的 tensor 命名结构。
 * ============================================================================
 */
import { ARCHITECTURE, CONFIDENCE_LEVEL } from './model-types.mjs'

/**
 * 结构特征规则。每条：
 *   id / architecture / basis（依据）/ appliesTo（适用范围）
 *   test({names, meta, tensors}) → boolean（是否命中该独立特征）
 * 多条规则命中同一架构时提高置信度；命中不同架构时记冲突。
 */
const RULES = Object.freeze([
  {
    id: 'anima-net-blocks-adaln',
    architecture: ARCHITECTURE.ANIMA,
    basis: 'fake-anima 实测以 net.blocks.N.adaln_modulation_{cross_attn,mlp,self_attn} 命名',
    appliesTo: 'anima 系列扩散模型（仅标识架构，不暗示任何编码器/VAE/节点需求）',
    test: ({ names }) => names.filter((n) => /^net\.blocks\.\d+\.adaln_modulation_/.test(n)).length >= 3,
  },
  {
    id: 'krea-quantized-blocks',
    architecture: ARCHITECTURE.KREA,
    basis: 'fake-krea2 实测 blocks.N.attn.{gate,wk,wo,wq,wv} + _quantization_metadata',
    appliesTo: 'Krea2 系列（含 fp8 量化）',
    test: ({ names, meta }) => {
      const blocks = names.filter((n) => /^blocks\.\d+\.attn\.(gate|wk|wo|wq|wv)\./.test(n)).length >= 3
      const quant = typeof meta?._quantization_metadata === 'string'
      return blocks || quant
    },
  },
  {
    id: 'qwen-image-transformer-blocks-imgmlp',
    architecture: ARCHITECTURE.UNKNOWN, // qwen_image 不在 ARCHITECTURE 枚举，保留 unknown，只描述结构
    basis: 'fake_qwen_image_2 实测 transformer_blocks.N.img_mlp.{gate_up,out} + attn.to_{k,q,v}',
    appliesTo: 'Qwen-Image 系列扩散模型（本引擎暂无对应架构枚举，保持 unknown）',
    test: ({ names }) => names.filter((n) => /^transformer_blocks\.\d+\.img_mlp\./.test(n)).length >= 2,
  },
  {
    id: 'sdxl-conditioner-dual-text-encoder',
    architecture: ARCHITECTURE.SDXL,
    basis: 'fake-illustrious 实测 conditioner.embedders.{0,1}（双文本编码器）+ model.diffusion_model.input_blocks',
    appliesTo: 'SDXL / Illustrious / Pony 等 SDXL 系 checkpoint',
    test: ({ names }) => {
      const emb = names.filter((n) => /^conditioner\.embedders\.[01]\./.test(n)).length >= 2
      const unet = names.some((n) => n.startsWith('model.diffusion_model.input_blocks'))
      return emb && unet
    },
  },
  {
    id: 'sdxl-unet-transformer-512',
    architecture: ARCHITECTURE.SDXL,
    basis: 'fake-illustrious 实测 model.diffusion_model.transformer_blocks.N.attn1.to_q shape[0]=512（SD1.5 无该结构）',
    appliesTo: 'SDXL 系 UNet（作为 input_blocks 规则的独立旁证）',
    test: ({ tensors }) => tensors.some((t) => (
      /^model\.diffusion_model\.transformer_blocks\.\d+\.attn1\.to_q\.weight$/.test(t.name)
      && t.shape?.[0] === 512
    )),
  },
])

/**
 * 从 header 的 metadata/tensors 做架构特征识别。
 * @param {object} input {metadata?:object, tensors?:Array<{name,dtype,shape,data_offsets}>}
 * @returns {{architecture:string, level:string, matches:object[], warnings:string[], conflict:boolean, basis:string}}
 */
export function inspectTensors(input = {}) {
  const tensors = Array.isArray(input.tensors) ? input.tensors : []
  const meta = input.metadata && typeof input.metadata === 'object' ? input.metadata : {}
  const names = tensors.map((t) => (typeof t?.name === 'string' ? t.name : '')).filter(Boolean)
  const warnings = []
  if (names.length === 0) {
    warnings.push('没有可用的 tensor 名称，无法从权重结构识别架构')
    return { architecture: ARCHITECTURE.UNKNOWN, level: CONFIDENCE_LEVEL.LOW, matches: [], warnings, conflict: false, basis: '' }
  }

  const hits = []
  for (const rule of RULES) {
    let matched = false
    try { matched = rule.test({ names, meta, tensors }) } catch { matched = false }
    if (matched) hits.push({ id: rule.id, architecture: rule.architecture, basis: rule.basis, appliesTo: rule.appliesTo })
  }

  const distinct = [...new Set(hits.map((h) => h.architecture).filter((a) => a !== ARCHITECTURE.UNKNOWN))]
  if (distinct.length > 1) {
    warnings.push(`tensor 特征命中多个架构（${distinct.join('、')}），保留冲突不猜测`)
    return { architecture: ARCHITECTURE.UNKNOWN, level: CONFIDENCE_LEVEL.LOW, matches: hits, warnings, conflict: true, basis: '' }
  }
  if (hits.length === 0) {
    warnings.push('tensor 结构未命中任何有依据的架构规则，保持 unknown')
    return { architecture: ARCHITECTURE.UNKNOWN, level: CONFIDENCE_LEVEL.LOW, matches: [], warnings, conflict: false, basis: '' }
  }

  // 只命中 UNKNOWN 架构的规则（如 qwen_image）：明确告知「识别到结构但引擎无对应枚举」
  const known = hits.filter((h) => h.architecture !== ARCHITECTURE.UNKNOWN)
  if (known.length === 0) {
    warnings.push('tensor 结构匹配到已知模型系列的特征，但本引擎尚无对应架构枚举，保持 unknown')
    return { architecture: ARCHITECTURE.UNKNOWN, level: CONFIDENCE_LEVEL.LOW, matches: hits, warnings, conflict: false, basis: hits[0].basis }
  }

  // 多条独立规则命中同一架构 → 中等置信；单条规则只作弱证据
  const level = known.length >= 2 ? CONFIDENCE_LEVEL.MEDIUM : CONFIDENCE_LEVEL.LOW
  if (known.length >= 2) warnings.push(`${known.length} 条独立结构特征一致指向 ${known[0].architecture}，提高置信度`)
  else warnings.push('仅单条结构特征命中，作为弱证据，需其他来源确认')
  return {
    architecture: known[0].architecture,
    level,
    matches: hits,
    warnings,
    conflict: false,
    basis: known.map((h) => h.basis).join('；'),
  }
}
