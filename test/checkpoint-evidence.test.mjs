/**
 * test/checkpoint-evidence.test.mjs —— 第七阶段 checkpoint 内部组件结构证据
 *   结构存在 / 无证据 / 规则来源与局限 / 不证明完整可用 /
 *   Analyzer 信任边界（有无 header）/ 不因文件名绑定 / 安全边界
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  inspectCheckpointComponent, inspectCheckpointComponents,
  COMPONENT, COMPONENT_EVIDENCE_STATUS,
} from '../lib/model-engine/checkpoint-evidence.mjs'
import { ARCHITECTURE } from '../lib/model-engine/model-types.mjs'
import { analyzeModelCompatibility } from '../lib/model-engine/compatibility-analyzer.mjs'
import { COMPATIBILITY_STATUS as CS } from '../lib/model-engine/adapter-types.mjs'

/** 造一个有 N 个指定前缀 tensor 的 header。 */
function headerWith(names, ok = true) {
  return { ok, tensors: names.map((name) => ({ name, dtype: 'F16', shape: [1], data_offsets: [0, 2] })), metadata: {} }
}

function snap(over = {}) {
  return {
    status: 'ready', runtime: { connected: true, version: 'v1', system: null, device: null, baseUrl: 'http://fake' },
    nodes: { available: ['CheckpointLoaderSimple'], unavailable: [], definitions: {} },
    models: {
      diffusionModels: { status: 'ok', files: [], error: null }, checkpoints: { status: 'ok', files: ['x.safetensors'], error: null },
      textEncoders: { status: 'ok', files: [], error: null }, vaes: { status: 'ok', files: [], error: null }, loras: { status: 'ok', files: [], error: null },
    }, evidence: [], warnings: [], errors: [], ...over,
  }
}
const input = { filename: 'fake-illustrious-sdxl.safetensors', modelType: 'checkpoint' }
const env = { modelEnvironment: { userArchitecture: 'sdxl' } }

// ── 组件结构证据 ───────────────────────────────────────────────────────
test('结构存在：双文本编码器 + VAE + UNet 各自命中规则', () => {
  const h = headerWith([
    'conditioner.embedders.0.a', 'conditioner.embedders.1.b',
    'first_stage_model.encoder.e', 'first_stage_model.decoder.d',
    'model.diffusion_model.input_blocks.0',
  ])
  assert.equal(inspectCheckpointComponent(h, COMPONENT.TEXT_ENCODER, ARCHITECTURE.SDXL).status, COMPONENT_EVIDENCE_STATUS.STRUCTURE_PRESENT)
  assert.equal(inspectCheckpointComponent(h, COMPONENT.VAE, ARCHITECTURE.SDXL).status, COMPONENT_EVIDENCE_STATUS.STRUCTURE_PRESENT)
  assert.equal(inspectCheckpointComponent(h, COMPONENT.UNET, ARCHITECTURE.SDXL).status, COMPONENT_EVIDENCE_STATUS.STRUCTURE_PRESENT)
  const all = inspectCheckpointComponents(h, ARCHITECTURE.SDXL)
  assert.equal(all.allStructurePresent, true)
})

test('无证据：不是「组件不存在」，明确 no_evidence', () => {
  const empty = headerWith(['random.tensor'])
  const r = inspectCheckpointComponent(empty, COMPONENT.VAE, ARCHITECTURE.SDXL)
  assert.equal(r.status, COMPONENT_EVIDENCE_STATUS.NO_EVIDENCE)
  assert.ok(/不是.*不存在/.test(r.note))
  const noHeader = inspectCheckpointComponent({ ok: false, error: 'x' }, COMPONENT.TEXT_ENCODER, ARCHITECTURE.SDXL)
  assert.equal(noHeader.status, COMPONENT_EVIDENCE_STATUS.NO_EVIDENCE)
})

test('规则记录来源/适用/局限，且不证明组件完整可用', () => {
  const h = headerWith(['conditioner.embedders.0.a', 'conditioner.embedders.1.b'])
  const r = inspectCheckpointComponent(h, COMPONENT.TEXT_ENCODER, ARCHITECTURE.SDXL)
  const e = r.evidence[0]
  assert.ok(e.basis && e.appliesTo && e.limitation)
  assert.equal(e.provesCompleteness, false, '结构证据绝不标完整可用')
  assert.equal(e.architecture, ARCHITECTURE.SDXL)
  assert.ok(e.ruleVersion)
})

test('架构不匹配的规则不套用（SD15 规则不用于 SDXL 的纹理断言之外）', () => {
  const h = headerWith(['conditioner.embedders.0.a', 'conditioner.embedders.1.b'])
  // 用 sd15 架构查 text_encoder：sdxl 双编码器规则不适用 → no_evidence
  const r = inspectCheckpointComponent(h, COMPONENT.TEXT_ENCODER, ARCHITECTURE.SD15)
  assert.equal(r.status, COMPONENT_EVIDENCE_STATUS.NO_EVIDENCE)
})

// ── Analyzer 信任边界 ──────────────────────────────────────────────────
test('checkpoint 文件存在但架构未知 → unknown，不因文件名绑定依赖', () => {
  const r = analyzeModelCompatibility({ filename: 'mystery-checkpoint.safetensors', modelType: 'checkpoint' }, snap())
  assert.equal(r.status, CS.UNKNOWN)
})

test('架构识别成功但无组件证据 → needs_confirmation，保留 TE/VAE unknown', () => {
  const r = analyzeModelCompatibility(input, snap(), env)
  assert.equal(r.status, CS.NEEDS_CONFIRMATION)
  assert.ok(r.dependencies.some((d) => d.role === 'text_encoder' && d.status === 'unknown'))
  assert.ok(r.dependencies.some((d) => d.role === 'vae' && d.status === 'unknown'))
  assert.ok(r.warnings.some((w) => /无法验证内部组件/.test(w)))
})

test('有可靠组件结构证据 → ready，但 validationLevel 仍非 generation_verified', () => {
  const h = headerWith([
    'conditioner.embedders.0.a', 'conditioner.embedders.1.b',
    'first_stage_model.encoder.e', 'first_stage_model.decoder.d',
    'model.diffusion_model.input_blocks.0',
  ])
  const r = analyzeModelCompatibility(input, snap(), { ...env, safetensorsHeader: h })
  assert.equal(r.status, CS.READY)
  assert.notEqual(r.validationLevel, 'generation_verified')
  assert.equal(r.validationMetadata.checkpointEvidence.allStructurePresent, true)
})

test('缺少组件证据（header 只有部分组件）→ needs_confirmation', () => {
  const h = headerWith(['conditioner.embedders.0.a', 'conditioner.embedders.1.b']) // 只有 TE，无 VAE/UNet
  const r = analyzeModelCompatibility(input, snap(), { ...env, safetensorsHeader: h })
  assert.equal(r.status, CS.NEEDS_CONFIRMATION)
  assert.ok(r.warnings.some((w) => /内部结构证据不完整/.test(w)))
})

test('Runtime 目录失败 → 依赖不判 missing，warning 不等于没有模型', () => {
  const model = { filename: 'x.safetensors', modelType: 'diffusion_model', requirements: { vae: 'v.safetensors' } }
  const s = snap({ models: { vaes: { status: 'failed', files: [], error: 'timeout' } } })
  const r = analyzeModelCompatibility(model, s, { modelEnvironment: { userArchitecture: 'sd15' } })
  assert.ok(r.warnings.some((w) => /不等于没有模型/.test(w)))
  assert.notEqual(r.dependencies.find((d) => d.role === 'vae').status, 'missing')
})

test('不因文件名相似自动绑定外部依赖', () => {
  const h = headerWith([
    'conditioner.embedders.0.a', 'conditioner.embedders.1.b',
    'first_stage_model.encoder.e', 'first_stage_model.decoder.d',
    'model.diffusion_model.input_blocks.0',
  ])
  // 环境里只有 qwen 系 TE/VAE，但 SDXL checkpoint 有结构证据 → 不自动绑 qwen
  const s = snap({ models: {
    textEncoders: { status: 'ok', files: ['fake_qwen3vl_te.safetensors'], error: null },
    vaes: { status: 'ok', files: ['fake_qwen_image_vae_alt.safetensors'], error: null },
  } })
  const r = analyzeModelCompatibility(input, s, { ...env, safetensorsHeader: h })
  assert.equal(r.dependencies.length, 0, '有组件结构证据时不生成 qwen 外部依赖')
  assert.ok(r.dependencies.every((d) => d.compatibilityVerified !== true))
})

// ── 安全 ───────────────────────────────────────────────────────────────
test('安全：异常输入不崩溃、可 JSON 序列化、不修改输入', () => {
  for (const bad of [null, 42, () => {}, []]) {
    const r = inspectCheckpointComponents(bad, ARCHITECTURE.SDXL)
    assert.deepEqual(r, JSON.parse(JSON.stringify(r)))
  }
  const h = headerWith(['conditioner.embedders.0.a'])
  const before = JSON.stringify(h)
  inspectCheckpointComponents(h, ARCHITECTURE.SDXL)
  assert.equal(JSON.stringify(h), before, '不修改 header 输入')
})
