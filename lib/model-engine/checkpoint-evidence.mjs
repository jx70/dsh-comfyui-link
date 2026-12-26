/**
 * lib/model-engine/checkpoint-evidence.mjs —— checkpoint 内部组件结构证据
 * ============================================================================
 * 职责（纯逻辑，零 I/O）：从 safetensors header 的 tensor 名称里，给出
 *   「checkpoint 内部是否具备某组件的结构证据」——仅此而已。
 *
 * 第七阶段核心（信任边界修复）：
 *   第六阶段 Analyzer 仅凭 modelType==='checkpoint' 就过滤 TE/VAE 依赖并判 ready，
 *   这是无证据的硬编码前提。本模块提供可核对的结构证据，并记录规则来源/适用/局限。
 *
 * 立场（硬约束）：
 *   · tensor 名只能证明「结构存在」，不能证明组件「完整可用/精确兼容」。
 *   · 不编造规则：每条规则有 basis（本机实测依据）、appliesTo、limitation。
 *   · 证据缺失 → status='no_evidence'，绝不假装存在；不因文件名相似绑定。
 *   · 不读权重、不发网络、不改输入。
 * ============================================================================
 */
import { ARCHITECTURE } from './model-types.mjs'
import { RULE_VERSION } from './validation-levels.mjs'

/** 组件角色。 */
export const COMPONENT = Object.freeze({
  TEXT_ENCODER: 'text_encoder',
  VAE: 'vae',
  UNET: 'unet',
})

/** 证据状态。 */
export const COMPONENT_EVIDENCE_STATUS = Object.freeze({
  STRUCTURE_PRESENT: 'structure_present', // 有结构存在证据（弱/中）
  NO_EVIDENCE: 'no_evidence',             // 无证据（不是"不存在"）
  CONFLICT: 'conflict',                   // 证据冲突
})

/**
 * 组件结构规则。每条只判「名字模式存在」，不判可用。
 * basis 来自本机真实 header 取证（2026-12-05 fake-illustrious-sdxl.safetensors）：
 *   conditioner.embedders.0/1 双编码器、first_stage_model.encoder/decoder VAE、
 *   model.diffusion_model.input_blocks UNet。
 */
const COMPONENT_RULES = Object.freeze([
  {
    id: 'sdxl-dual-text-encoder-structure',
    component: COMPONENT.TEXT_ENCODER,
    architecture: ARCHITECTURE.SDXL,
    basis: '本机 fake-illustrious-sdxl 实测：conditioner.embedders.0/1 各含大量张量（双文本编码器结构）',
    appliesTo: 'SDXL 系 checkpoint（illustrious/pony/noobai 等）',
    limitation: '只证明存在双编码器命名结构，不证明编码层完整、权重正确或与 clip_l/clip_g 精确匹配',
    test: ({ names }) => {
      const e0 = names.filter((n) => /^conditioner\.embedders\.0\./.test(n)).length
      const e1 = names.filter((n) => /^conditioner\.embedders\.1\./.test(n)).length
      return e0 >= 1 && e1 >= 1
    },
  },
  {
    id: 'sdxl-unet-structure',
    component: COMPONENT.UNET,
    architecture: ARCHITECTURE.SDXL,
    basis: '本机 fake-illustrious-sdxl 实测：model.diffusion_model.input_blocks 大量张量',
    appliesTo: 'SDXL 系 checkpoint',
    limitation: '只证明 UNet 命名结构存在，不证明扩散模型完整可用',
    test: ({ names }) => names.some((n) => /^model\.diffusion_model\.input_blocks/.test(n)),
  },
  {
    id: 'sd15-unet-structure',
    component: COMPONENT.UNET,
    architecture: ARCHITECTURE.SD15,
    basis: 'SD1.5 checkpoint 通用结构：model.diffusion_model.input_blocks',
    appliesTo: 'SD1.5 系 checkpoint',
    limitation: '不证明 UNet 完整可用；与 SDXL 同名结构无法仅凭此区分架构',
    test: ({ names }) => names.some((n) => /^model\.diffusion_model\.input_blocks/.test(n)),
  },
  {
    id: 'first-stage-vae-structure',
    component: COMPONENT.VAE,
    architecture: null, // 通用：SD1.5/SDXL checkpoint 都有 first_stage_model
    basis: '本机 fake-illustrious-sdxl 实测：first_stage_model.encoder/decoder 结构',
    appliesTo: 'SD1.5 / SDXL checkpoint',
    limitation: '只证明 VAE 编解码器命名结构存在，不证明权重完整、解码质量或与底模精确兼容',
    test: ({ names }) => {
      const enc = names.some((n) => /^first_stage_model\.encoder\./.test(n))
      const dec = names.some((n) => /^first_stage_model\.decoder\./.test(n))
      return enc && dec
    },
  },
])

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}
function jsonSafe(v) {
  const seen = new WeakSet()
  const clean = (x, d = 0) => {
    if (x === undefined || typeof x === 'function' || typeof x === 'symbol' || typeof x === 'bigint') return undefined
    if (typeof x === 'number') return Number.isFinite(x) ? x : undefined
    if (typeof x === 'string') return x.slice(0, 2048)
    if (x === null || typeof x === 'boolean') return x
    if (d > 8 || seen.has(x)) return '[Circular]'
    seen.add(x)
    try {
      if (Array.isArray(x)) return x.slice(0, 200).map((i) => clean(i, d + 1)).filter((i) => i !== undefined)
      if (isPlainObject(x)) {
        const out = {}
        for (const [k, val] of Object.entries(x)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
          const c = clean(val, d + 1)
          if (c !== undefined) out[k] = c
        }
        return out
      }
      return String(x)
    } finally { seen.delete(x) }
  }
  const c = clean(v)
  return c === undefined ? null : c
}

/**
 * 检查 checkpoint header 里某组件是否有结构证据。
 *
 * @param {object} safetensorsHeader readSafetensorsHeader 的返回（需 ok=true 且 tensors 数组）
 * @param {string} component COMPONENT 之一
 * @param {string} architecture 模型架构（用于挑适用规则）
 * @returns {{status, component, evidence:object[], ruleVersion, note}}
 */
export function inspectCheckpointComponent(safetensorsHeader, component, architecture = ARCHITECTURE.UNKNOWN) {
  const header = isPlainObject(safetensorsHeader) ? safetensorsHeader : {}
  if (header.ok !== true || !Array.isArray(header.tensors) || header.tensors.length === 0) {
    return jsonSafe({
      status: COMPONENT_EVIDENCE_STATUS.NO_EVIDENCE,
      component,
      evidence: [],
      ruleVersion: RULE_VERSION.checkpointComponents,
      note: '没有可用的 safetensors header/tensor 数据，无法给出组件结构证据（不是"组件不存在"）',
    })
  }
  const names = header.tensors.map((t) => (typeof t?.name === 'string' ? t.name : '')).filter(Boolean)
  const applicable = COMPONENT_RULES.filter((r) => (
    r.component === component && (r.architecture === null || r.architecture === architecture)
  ))
  const hits = applicable.filter((r) => {
    try { return r.test({ names }) } catch { return false }
  })
  const evidence = hits.map((r) => jsonSafe({
    id: r.id,
    component: r.component,
    architecture: r.architecture,
    basis: r.basis,
    appliesTo: r.appliesTo,
    limitation: r.limitation,
    ruleVersion: RULE_VERSION.checkpointComponents,
    // 结构存在 ≠ 完整可用
    provesCompleteness: false,
  }))
  return jsonSafe({
    status: hits.length > 0 ? COMPONENT_EVIDENCE_STATUS.STRUCTURE_PRESENT : COMPONENT_EVIDENCE_STATUS.NO_EVIDENCE,
    component,
    evidence,
    ruleVersion: RULE_VERSION.checkpointComponents,
    note: hits.length > 0
      ? '有组件命名结构证据；仅证明结构存在，不证明组件完整可用或精确兼容'
      : '未命中组件结构规则（不是"组件不存在"），保持 no_evidence',
  })
}

/**
 * 一次性检查 checkpoint 的全部关键组件（TE + VAE + UNet）。
 * @param {object} safetensorsHeader
 * @param {string} architecture
 */
export function inspectCheckpointComponents(safetensorsHeader, architecture = ARCHITECTURE.UNKNOWN) {
  const components = [COMPONENT.TEXT_ENCODER, COMPONENT.VAE, COMPONENT.UNET]
  const out = {}
  for (const c of components) out[c] = inspectCheckpointComponent(safetensorsHeader, c, architecture)
  const allStructurePresent = components.every((c) => out[c].status === COMPONENT_EVIDENCE_STATUS.STRUCTURE_PRESENT)
  return jsonSafe({
    components: out,
    allStructurePresent,
    note: allStructurePresent
      ? '各类组件都有命名结构证据；仍不等于完整可用，需真实生成验证'
      : '部分组件缺乏结构证据；保持不确定性，不编造',
    ruleVersion: RULE_VERSION.checkpointComponents,
  })
}
