/**
 * test/compatibility-analyzer.test.mjs —— 第六阶段 Compatibility Analyzer
 *   ready / 缺失依赖 / 多候选 / unknown 架构 / 强证据冲突 / 运行时不可用 /
 *   目录失败 / Adapter 不存在 / 节点缺失 / 节点定义 unknown /
 *   第五阶段回归（字段清洗/satisfied 可信度/anima 边界）+ 安全边界
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { analyzeModelCompatibility } from '../lib/model-engine/compatibility-analyzer.mjs'
import { COMPATIBILITY_STATUS as CS } from '../lib/model-engine/adapter-types.mjs'
import { createModelDescriptor } from '../lib/model-engine/model-descriptor.mjs'
import { resolveModelDependencies } from '../lib/model-engine/dependency-resolver.mjs'
import { DEPENDENCY_STATUS as DS } from '../lib/model-engine/dependency-types.mjs'

/** 可用运行时快照（SDXL checkpoint 场景：checkpoints 有文件，TE/VAE 只有 qwen 系）。 */
function snapshot(over = {}) {
  return {
    status: 'ready',
    runtime: { connected: true, version: 'v1.2', system: null, device: null, baseUrl: 'http://fake:8188' },
    nodes: { available: ['CheckpointLoaderSimple', 'KSampler', 'CLIPTextEncode', 'VAEDecode', 'SaveImage'], unavailable: [], definitions: {} },
    models: {
      diffusionModels: { status: 'ok', files: [], error: null, duplicates: [] },
      checkpoints: { status: 'ok', files: ['fake-illustrious-sdxl.safetensors'], error: null, duplicates: [] },
      textEncoders: { status: 'ok', files: ['fake_qwen3vl_te.safetensors'], error: null, duplicates: [] },
      vaes: { status: 'ok', files: ['fake_qwen_image_vae_alt.safetensors'], error: null, duplicates: [] },
      loras: { status: 'ok', files: [], error: null, duplicates: [] },
      ...(over.models ?? {}),
    },
    evidence: [], warnings: [], errors: [], cache: { hit: false, ageMs: 0 },
    ...(over.top ?? {}),
  }
}
/** 强证据声明架构的 model 输入。 */
const sdxlCheckpoint = { filename: 'fake-illustrious-sdxl.safetensors', modelType: 'checkpoint' }
const sdxlEnv = { modelEnvironment: { userArchitecture: 'sdxl' } }

// ── 整体状态 ───────────────────────────────────────────────────────────
test('SDXL 整合包：无 header 组件证据 → needs_confirmation，不再无条件 ready（第七阶段信任边界修复）', () => {
  const r = analyzeModelCompatibility(sdxlCheckpoint, snapshot(), sdxlEnv)
  assert.equal(r.status, CS.NEEDS_CONFIRMATION)
  assert.equal(r.architecture.architecture, 'sdxl')
  assert.equal(r.architecture.recognized, true)
  assert.equal(r.adapter.adapterId, 'sdxl')
  assert.equal(r.runtime.usable, true)
  // 第六阶段会无条件过滤成 0 依赖并判 ready；现在保留 TE/VAE 的 unknown 依赖
  assert.ok(r.dependencies.length >= 2, '无 header 证据时保留 TE/VAE 依赖')
  assert.ok(r.warnings.some((w) => /无法验证内部组件/.test(w)))
  assert.equal(r.validationMetadata.checkpointEvidence.components.text_encoder.status, 'no_evidence')
  assert.notEqual(r.validationLevel, 'generation_verified')
})

test('SDXL 整合包：有 header 组件结构证据 → ready，但 validationLevel 仍不到 generation_verified', () => {
  const header = { ok: true, tensors: [
    ...Array.from({ length: 2 }, (_, i) => ({ name: `conditioner.embedders.0.t${i}`, dtype: 'F16', shape: [1] })),
    ...Array.from({ length: 2 }, (_, i) => ({ name: `conditioner.embedders.1.t${i}`, dtype: 'F16', shape: [1] })),
    ...Array.from({ length: 2 }, (_, i) => ({ name: `first_stage_model.encoder.t${i}`, dtype: 'F16', shape: [1] })),
    ...Array.from({ length: 2 }, (_, i) => ({ name: `first_stage_model.decoder.t${i}`, dtype: 'F16', shape: [1] })),
    ...Array.from({ length: 2 }, (_, i) => ({ name: `model.diffusion_model.input_blocks.${i}`, dtype: 'F16', shape: [1] })),
  ] }
  const r = analyzeModelCompatibility(sdxlCheckpoint, snapshot(), { ...sdxlEnv, safetensorsHeader: header })
  assert.equal(r.status, CS.READY)
  assert.equal(r.dependencies.length, 0, '结构证据齐全，按 Adapter 声明过滤通用 TE/VAE')
  assert.equal(r.validationMetadata.checkpointEvidence.allStructurePresent, true)
  assert.notEqual(r.validationLevel, 'generation_verified')
})

test('必需依赖缺失 → blocked（三件套模型声明 VAE 但目录为空）', () => {
  const model = { filename: 'sd15-unet.safetensors', modelType: 'diffusion_model', requirements: { vae: 'vae.safetensors' } }
  const snap = snapshot({ models: { vaes: { status: 'empty', files: [], error: null } } })
  const r = analyzeModelCompatibility(model, snap, { modelEnvironment: { userArchitecture: 'sd15' } })
  assert.equal(r.status, CS.BLOCKED)
  assert.ok(r.dependencies.some((d) => d.role === 'vae' && d.status === DS.MISSING))
})

test('多候选需要选择 → needs_selection', () => {
  const model = { filename: 'sd15-unet.safetensors', modelType: 'diffusion_model', requirements: { textEncoder: 'my_special.safetensors' } }
  const snap = snapshot({ models: { textEncoders: { status: 'ok', files: ['a.safetensors', 'b.safetensors'], error: null } } })
  const r = analyzeModelCompatibility(model, snap, { modelEnvironment: { userArchitecture: 'sd15' } })
  assert.equal(r.status, CS.NEEDS_SELECTION)
  assert.ok(r.dependencies.some((d) => d.role === 'text_encoder' && d.status === DS.AMBIGUOUS))
})

test('架构 unknown → unknown，不伪装 ready/blocked', () => {
  const r = analyzeModelCompatibility({ filename: 'totally-unknown.safetensors' }, snapshot())
  assert.equal(r.status, CS.UNKNOWN)
  assert.equal(r.architecture.architecture, 'unknown')
  assert.equal(r.architecture.unknown, true)
  assert.equal(r.adapter.status, 'unsupported_adapter')
})

test('强证据冲突 → needs_confirmation，保留 unknown 不静默选架构', () => {
  const r = analyzeModelCompatibility(
    { filename: 'foo.safetensors' }, snapshot(),
    { modelEnvironment: { userArchitecture: 'sdxl', comfyuiArchitecture: 'sd15' } },
  )
  assert.equal(r.architecture.conflict, true)
  assert.equal(r.architecture.architecture, 'unknown')
  assert.equal(r.status, CS.NEEDS_CONFIRMATION)
})

test('Runtime 不可用 → 不判 ready，warning 说明', () => {
  const r = analyzeModelCompatibility(sdxlCheckpoint, {
    status: 'unavailable', runtime: { connected: false }, models: {}, nodes: { available: [], definitions: {} },
  }, sdxlEnv)
  assert.notEqual(r.status, CS.READY)
  assert.equal(r.runtime.usable, false)
  assert.ok(r.warnings.some((w) => /运行时快照不可用/.test(w)))
})

test('模型目录请求失败 → 依赖不判 missing，warning 不等于没有模型', () => {
  const model = { filename: 'sd15-unet.safetensors', modelType: 'diffusion_model', requirements: { vae: 'vae.safetensors' } }
  const snap = snapshot({ models: { vaes: { status: 'failed', files: [], error: 'timeout' } } })
  const r = analyzeModelCompatibility(model, snap, { modelEnvironment: { userArchitecture: 'sd15' } })
  assert.ok(r.runtime.failedFolders.includes('vaes'))
  assert.ok(r.warnings.some((w) => /不等于没有模型/.test(w)))
  const vae = r.dependencies.find((d) => d.role === 'vae')
  assert.notEqual(vae.status, DS.MISSING)
})

test('Adapter 不存在（anima/flux）→ unsupported_adapter，不等于模型不支持', () => {
  for (const arch of ['anima', 'flux']) {
    const r = analyzeModelCompatibility({ filename: `${arch}-base.safetensors` }, snapshot(), {
      modelEnvironment: { userArchitecture: arch },
    })
    assert.equal(r.adapter.status, 'unsupported_adapter')
    assert.equal(r.status, CS.UNKNOWN)
    assert.ok(r.warnings.some((w) => /不代表模型不支持/.test(w)))
    assert.ok(!r.errors.some((e) => /崩溃|异常/.test(e)))
  }
})

// ── 节点分析 ───────────────────────────────────────────────────────────
test('节点缺失 → 不判架构不支持，只记录结构问题', () => {
  const workflow = {
    1: { class_type: 'SomeCustomNode', inputs: {} },
    2: { class_type: 'TotallyMissingNode', inputs: {} },
  }
  const r = analyzeModelCompatibility(sdxlCheckpoint, snapshot(), { ...sdxlEnv, workflow })
  assert.equal(r.nodes.analyzed, true)
  assert.ok(r.nodes.summary.unknown >= 1, '定义缺失 → unknown')
  assert.equal(r.architecture.architecture, 'sdxl', '节点缺失不改变架构')
  assert.notEqual(r.status, CS.BLOCKED, 'unknown 节点不直接 blocked')
})

test('节点定义 unknown + 参数枚举不兼容分别归类', () => {
  const snap = snapshot()
  snap.nodes.definitions = {
    KSampler: {
      class_type: 'KSampler',
      required: { sampler_name: { type: 'enum', enumValues: ['euler'], default: 'euler' } },
      optional: {}, outputTypes: ['LATENT'],
    },
  }
  const workflow = {
    1: { class_type: 'KSampler', inputs: { sampler_name: 'invalid_sampler' } },
    2: { class_type: 'UnknownNode', inputs: {} },
  }
  const r = analyzeModelCompatibility(sdxlCheckpoint, snap, { ...sdxlEnv, workflow })
  assert.ok(r.nodes.summary.incompatible >= 1, '枚举非法 → incompatible')
  assert.ok(r.nodes.summary.unknown >= 1, '定义缺失 → unknown')
  assert.equal(r.status, CS.BLOCKED, '节点参数确认不兼容 → blocked')
})

test('未提供工作流 → 跳过节点分析', () => {
  const r = analyzeModelCompatibility(sdxlCheckpoint, snapshot(), sdxlEnv)
  assert.equal(r.nodes.analyzed, false)
  assert.deepEqual(r.nodes.results, [])
})

// ── 能力分析 ───────────────────────────────────────────────────────────
test('能力与架构分离：只有声明+Adapter支持的能力才 available', () => {
  const model = { ...sdxlCheckpoint, capabilities: ['txt2img', 'inpaint'] }
  const r = analyzeModelCompatibility(model, snapshot(), sdxlEnv)
  assert.ok(r.capabilities.available.includes('txt2img'))
  assert.ok(r.capabilities.available.includes('inpaint'), 'SDXL Adapter 支持 inpaint')
  assert.ok(!r.capabilities.adapterSupported.includes('upscale'), 'Adapter 未声明的能力不标 supported')
  // 非法能力在 descriptor 清洗阶段就被丢弃，绝不标 available
  const bad = analyzeModelCompatibility({ ...sdxlCheckpoint, capabilities: ['bogus'] }, snapshot(), sdxlEnv)
  assert.ok(!bad.capabilities.available.includes('bogus'))
})

// ── 第五阶段回归 ───────────────────────────────────────────────────────
test('回归：ControlNet / CLIP Vision 字段不再被错误清洗', () => {
  const d = createModelDescriptor({
    filename: 'x.safetensors',
    requirements: { controlnet: 'openpose.safetensors', clip_vision: 'clip_vision_h.safetensors' },
  })
  assert.equal(d.requirements.controlnet, 'openpose.safetensors')
  assert.equal(d.requirements.clipVision, 'clip_vision_h.safetensors')
  const r = resolveModelDependencies(d, snapshot())
  assert.ok(r.dependencies.some((dep) => dep.role === 'controlnet'), 'ControlNet 依赖进入 resolver')
  assert.ok(r.dependencies.some((dep) => dep.role === 'clip_vision'), 'CLIP Vision 依赖进入 resolver')
})

test('回归：旧 ModelDescriptor（无新字段）仍兼容', () => {
  const d = createModelDescriptor({ filename: 'x.safetensors', requirements: { textEncoder: 'a.safetensors' } })
  assert.equal(d.requirements.controlnet, null)
  assert.equal(d.requirements.clipVision, null)
  const r = analyzeModelCompatibility(d, snapshot())
  assert.equal(typeof r.status, 'string')
})

test('回归：文件名精确匹配只判 file_found，不判架构兼容已验证', () => {
  const m = createModelDescriptor({ filename: 'x.safetensors', requirements: { textEncoder: 'fake_qwen3vl_te.safetensors' } })
  const r = resolveModelDependencies(m, snapshot())
  const te = r.dependencies.find((d) => d.role === 'text_encoder')
  assert.equal(te.fileFound, true)
  assert.equal(te.compatibilityVerified, false)
  assert.ok(te.warnings.some((w) => /未验证.*架构兼容/.test(w)))
})

test('回归：anima 不自动绑定 qwen TE/VAE，不自动选第一个', () => {
  const r = analyzeModelCompatibility({ filename: 'fake-anima.safetensors' }, snapshot(), {
    modelEnvironment: { userArchitecture: 'anima' },
  })
  // anima 无 adapter → dependencyResolver 仍保守，不做架构自动规则
  assert.ok(r.dependencies.every((d) => d.compatibleArchitectures.length === 0 || d.compatibleArchitectures === undefined))
  assert.equal(r.adapter.status, 'unsupported_adapter')
  assert.ok(!r.dependencies.some((d) => d.selected && d.compatibilityVerified === true), '不存在自动选中且已验证的依赖')
})

// ── 安全边界 ───────────────────────────────────────────────────────────
test('安全：输入不被修改，输出可 JSON 序列化，无 undefined/NaN/循环/函数', () => {
  const model = { ...sdxlCheckpoint, capabilities: ['txt2img'] }
  const snap = snapshot()
  const mBefore = JSON.stringify(model)
  const sBefore = JSON.stringify(snap)
  const r1 = analyzeModelCompatibility(model, snap, sdxlEnv)
  const r2 = analyzeModelCompatibility(model, snap, sdxlEnv)
  assert.equal(JSON.stringify(model), mBefore, '不修改 model 输入')
  assert.equal(JSON.stringify(snap), sBefore, '不修改 snapshot 输入')
  assert.deepEqual(r1, r2, '重复调用一致')
  assert.deepEqual(r1, JSON.parse(JSON.stringify(r1)))
  assert.equal(JSON.stringify(r1).includes('undefined'), false)
})

test('安全：异常输入不崩溃，输出稳定结构，不泄露本地敏感路径', () => {
  for (const bad of [null, 42, 'str', () => {}, []]) {
    const r = analyzeModelCompatibility(bad, bad, bad)
    assert.equal(typeof r.status, 'string')
    assert.deepEqual(r, JSON.parse(JSON.stringify(r)))
  }
  const snap = snapshot()
  snap.runtime.baseUrl = 'C:\\Users\\secret\\path'
  const r = analyzeModelCompatibility(sdxlCheckpoint, snap, sdxlEnv)
  assert.equal(JSON.stringify(r).includes('C:\\Users\\secret'), false)
})
