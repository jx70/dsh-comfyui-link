/**
 * test/dependency-resolver.test.mjs —— 第五阶段 DependencyResolver
 *   基础解析 / Text Encoder / VAE / 扩展依赖 / anima 边界 / 安全稳定
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveModelDependencies, validateDependency } from '../lib/model-engine/dependency-resolver.mjs'
import { createDependencyDescriptor, validateDependencyDescriptor, sanitize } from '../lib/model-engine/dependency-normalizer.mjs'
import { DEPENDENCY_STATUS as DS, RESOLUTION_STATUS as RS, DEPENDENCY_EVIDENCE_SOURCE as ES } from '../lib/model-engine/dependency-types.mjs'
import { listCandidates, snapshotUsable } from '../lib/model-engine/dependency-candidates.mjs'
import { createModelDescriptor } from '../lib/model-engine/model-descriptor.mjs'
import { detectModel } from '../lib/model-engine/model-detector.mjs'
import { ARCHITECTURE } from '../lib/model-engine/model-types.mjs'

/** 造一个可用的运行时快照。 */
function snapshot(overrides = {}) {
  return {
    status: 'ready',
    runtime: { connected: true, version: 'v1.2', system: null, device: null, baseUrl: 'http://fake:8188' },
    nodes: {
      available: ['AnimaLLLiteApply', 'CLIPLoader', 'KSampler'],
      unavailable: [],
      definitions: {},
    },
    models: {
      diffusionModels: { status: 'ok', files: ['fake-anima.safetensors'], error: null, duplicates: [] },
      checkpoints: { status: 'ok', files: ['ckpt.safetensors'], error: null, duplicates: [] },
      textEncoders: { status: 'ok', files: ['fake_qwen3vl_te.safetensors', 't5xxl.safetensors'], error: null, duplicates: [] },
      vaes: { status: 'ok', files: ['fake_qwen_image_vae_alt.safetensors'], error: null, duplicates: [] },
      loras: { status: 'ok', files: ['anima-turbo.safetensors'], error: null, duplicates: [] },
      ...(overrides.models ?? {}),
    },
    evidence: [], warnings: [], errors: [],
    cache: overrides.cache ?? { hit: false, ageMs: 0 },
    ...(overrides.top ?? {}),
  }
}

function te(r) { return r.dependencies.find((d) => d.role === 'text_encoder') }
function vae(r) { return r.dependencies.find((d) => d.role === 'vae') }

// ── 基础解析 ────────────────────────────────────────────────────────────
test('基础：正常 ModelDescriptor + 可用快照 → 稳定结构、两依赖、无崩溃', () => {
  const m = createModelDescriptor({ filename: 'fake-anima.safetensors', architecture: 'anima' })
  const r = resolveModelDependencies(m, snapshot())
  assert.equal(r.status, RS.UNKNOWN) // 架构有但无可靠自动规则，保守 unknown
  assert.equal(r.model.architecture, 'anima')
  assert.ok(te(r) && vae(r))
  assert.equal(te(r).status, DS.UNKNOWN)
  assert.equal(vae(r).status, DS.UNKNOWN)
  assert.ok(r.summary.total >= 2)
  assert.equal(r.needsConfirmation, false)
  assert.deepEqual(r, JSON.parse(JSON.stringify(r)))
})

test('基础：空 ModelDescriptor / RuntimeSnapshot 缺失 / 不可用 / 空目录 / 失败 / 不支持 / 节点缺失', () => {
  const empty = resolveModelDependencies()
  assert.equal(typeof empty.status, 'string')
  assert.ok(Array.isArray(empty.dependencies))

  const noSnap = resolveModelDependencies(createModelDescriptor({ filename: 'x.safetensors' }), {})
  assert.equal(noSnap.resolutionMetadata.runtimeAvailable, false)
  assert.ok(noSnap.warnings.some((w) => /快照不可用/.test(w)))

  const offline = resolveModelDependencies(createModelDescriptor({ filename: 'x.safetensors' }), { status: 'unavailable', runtime: { connected: false }, models: {} })
  assert.equal(offline.resolutionMetadata.runtimeAvailable, false)

  const emptyDirs = snapshot({ models: { textEncoders: { status: 'empty', files: [], error: null }, vaes: { status: 'empty', files: [], error: null } } })
  const rEmpty = resolveModelDependencies(createModelDescriptor({ filename: 'x.safetensors', requirements: { textEncoder: 'a' } }), emptyDirs)
  assert.equal(te(rEmpty).status, DS.MISSING) // 明确声明 + 目录确实为空 → missing

  const failed = snapshot({ models: { textEncoders: { status: 'failed', files: [], error: 'timeout' } } })
  const rFail = resolveModelDependencies(createModelDescriptor({ filename: 'x.safetensors', requirements: { textEncoder: 'a' } }), failed)
  assert.equal(te(rFail).status, DS.UNKNOWN) // 失败 ≠ 空
  assert.ok(te(rFail).warnings.some((w) => /failed|不等于没有模型/.test(w)))

  const unsupported = snapshot({ models: { textEncoders: { status: 'unsupported', files: [], error: 'HTTP 404' } } })
  const rUnsup = resolveModelDependencies(createModelDescriptor({ filename: 'x.safetensors', requirements: { textEncoder: 'a' } }), unsupported)
  assert.equal(te(rUnsup).status, DS.UNKNOWN)

  const noNodes = snapshot({ top: { nodes: { available: [], definitions: {} } } })
  const rNodes = resolveModelDependencies(createModelDescriptor({ filename: 'x.safetensors' }), noNodes)
  assert.equal(typeof rNodes.status, 'string')
})

// ── Text Encoder ────────────────────────────────────────────────────────
test('Text Encoder：明确声明与本机文件名精确一致 → satisfied；声明不一致只有一个候选 → needs_confirmation', () => {
  const snap = snapshot({ models: { textEncoders: { status: 'ok', files: ['t5xxl.safetensors'], error: null } } })
  const m = createModelDescriptor({ filename: 'x.safetensors', architecture: 'flux', requirements: { textEncoder: 't5xxl.safetensors' } })
  const r = resolveModelDependencies(m, snap)
  assert.equal(te(r).status, DS.SATISFIED) // 模型明确点名 + 本机精确存在，两条证据吻合
  assert.equal(te(r).selected, 't5xxl.safetensors')

  // 声明的是别的文件名，本机只有一个不同候选 —— 不静默采用它
  const m2 = createModelDescriptor({ filename: 'x.safetensors', architecture: 'flux', requirements: { textEncoder: 'clip_l.safetensors' } })
  const r2 = resolveModelDependencies(m2, snap)
  assert.equal(te(r2).status, DS.NEEDS_CONFIRMATION)
  assert.equal(te(r2).selected, 't5xxl.safetensors')
})

test('Text Encoder：声明名不在多候选列表 → ambiguous；目录为空 → missing（仅在明确声明时）', () => {
  const m2 = createModelDescriptor({ filename: 'x.safetensors', architecture: 'flux', requirements: { textEncoder: 'my_special_te.safetensors' } })
  const amb = resolveModelDependencies(m2, snapshot()) // 默认目录有两个其他候选，均不匹配声明
  assert.equal(te(amb).status, DS.AMBIGUOUS)
  assert.equal(amb.status, RS.NEEDS_SELECTION)
  assert.equal(te(amb).selected, null, '多候选不擅自选一个')
  const none = resolveModelDependencies(m2, snapshot({ models: { textEncoders: { status: 'empty', files: [], error: null } } }))
  assert.equal(te(none).status, DS.MISSING)
})

test('Text Encoder：候选架构不明不推断；用户指定保留且检查冲突', () => {
  const m = createModelDescriptor({ filename: 'x.safetensors', architecture: 'flux' })
  const noDecl = resolveModelDependencies(m, snapshot())
  assert.equal(te(noDecl).status, DS.UNKNOWN) // 候选架构不明 + 无声明 → unknown

  const userOk = resolveModelDependencies(m, snapshot(), { userDependencies: { text_encoder: 't5xxl.safetensors' } })
  assert.equal(te(userOk).status, DS.SATISFIED)
  assert.equal(te(userOk).selected, 't5xxl.safetensors')
  assert.ok(te(userOk).evidence.some((e) => e.source === ES.USER))

  const userConflict = resolveModelDependencies(m, snapshot(), { userDependencies: { text_encoder: 'nonexistent.safetensors' } })
  assert.equal(te(userConflict).status, DS.NEEDS_CONFIRMATION)
  assert.equal(te(userConflict).selected, 'nonexistent.safetensors') // 保留用户选择
  assert.ok(te(userConflict).warnings.some((w) => /不在本机目录/.test(w)))
})

// ── VAE ─────────────────────────────────────────────────────────────────
test('VAE：声明精确匹配 → satisfied；声明不匹配唯一候选 → needs_confirmation；多候选 → ambiguous', () => {
  const exact = createModelDescriptor({ filename: 'x.safetensors', requirements: { vae: 'fake_qwen_image_vae_alt.safetensors' } })
  assert.equal(vae(resolveModelDependencies(exact, snapshot())).status, DS.SATISFIED)

  const m = createModelDescriptor({ filename: 'x.safetensors', requirements: { vae: 'my_special_vae.safetensors' } })
  const one = resolveModelDependencies(m, snapshot()) // 默认只有 qwen_image_vae，与声明不同
  assert.equal(vae(one).status, DS.NEEDS_CONFIRMATION)
  const multi = resolveModelDependencies(m, snapshot({ models: { vaes: { status: 'ok', files: ['a.safetensors', 'b.safetensors'], error: null } } }))
  assert.equal(vae(multi).status, DS.AMBIGUOUS)
  assert.equal(vae(multi).selected, null)
  const empty = resolveModelDependencies(m, snapshot({ models: { vaes: { status: 'empty', files: [], error: null } } }))
  assert.equal(vae(empty).status, DS.MISSING)
  const failed = resolveModelDependencies(m, snapshot({ models: { vaes: { status: 'failed', files: [], error: 'timeout' } } }))
  assert.equal(vae(failed).status, DS.UNKNOWN)
})

test('VAE：无可靠内置 VAE 证据时不自动判定内置；无法确认需求 → unknown', () => {
  const m = createModelDescriptor({ filename: 'x.safetensors', architecture: 'sdxl' }) // 无 vae 声明
  const r = resolveModelDependencies(m, snapshot())
  assert.equal(vae(r).status, DS.UNKNOWN)
  assert.ok(vae(r).candidates.every((c) => c.compatible === null)) // 文件名相似也不判兼容
})

// ── 扩展依赖 ────────────────────────────────────────────────────────────
test('扩展依赖：LoRA 候选查询（明确声明时）；无证据不自动添加必需依赖', () => {
  const withLora = createModelDescriptor({ filename: 'x.safetensors', dependencies: { loras: ['anima-turbo.safetensors'] } })
  const r = resolveModelDependencies(withLora, snapshot())
  const lora = r.dependencies.find((d) => d.role === 'lora')
  assert.ok(lora)
  assert.equal(lora.status, DS.SATISFIED)
  assert.equal(lora.required, true)

  const missingLora = createModelDescriptor({ filename: 'x.safetensors', dependencies: { loras: ['missing.safetensors'] } })
  const r2 = resolveModelDependencies(missingLora, snapshot())
  assert.equal(r2.dependencies.find((d) => d.role === 'lora').status, DS.MISSING)

  const noLora = createModelDescriptor({ filename: 'x.safetensors' })
  const r3 = resolveModelDependencies(noLora, snapshot())
  assert.equal(r3.dependencies.some((d) => d.role === 'lora'), false, '无声明不生成必需依赖')
})

test('扩展依赖：ControlNet / CLIP Vision 候选查询接口', () => {
  const cInfo = listCandidates(snapshot(), 'controlnet')
  assert.equal(cInfo.status, 'unsupported') // 快照没有该可选目录
  const cvInfo = listCandidates(snapshot(), 'clip_vision')
  assert.equal(cvInfo.status, 'unsupported')
  // 明确声明时才生成依赖描述（resolver 接受通用对象，requirements 可扩展字段）
  const m = { filename: 'x.safetensors', architecture: 'unknown', requirements: { controlnet: 'openpose.safetensors' } }
  const r = resolveModelDependencies(m, snapshot())
  const cn = r.dependencies.find((d) => d.role === 'controlnet')
  assert.ok(cn)
  assert.equal(cn.status, DS.UNKNOWN)
})

// ── anima 专项边界（六项） ──────────────────────────────────────────────
test('anima 边界1：架构识别链不自动绑定 qwen_image（ModelDetector 行为不变）', () => {
  const d = detectModel('fake-anima.safetensors', {
    comfyuiRuntime: { nodes: ['AnimaLLLiteApply'], models: ['fake_qwen3vl_te.safetensors'], available: true },
  })
  assert.equal(d.architecture, ARCHITECTURE.ANIMA)
  assert.equal(d.dependencies.textEncoder, null)
})

test('anima 边界2：qwen_image 编码器存在不自动判定 anima 的 TE 依赖已满足', () => {
  const snap = snapshot({ models: { textEncoders: { status: 'ok', files: ['fake_qwen3vl_te.safetensors'], error: null } } })
  const m = createModelDescriptor({ filename: 'fake-anima.safetensors', architecture: 'anima' })
  const r = resolveModelDependencies(m, snap)
  assert.equal(te(r).status, DS.UNKNOWN)
  assert.notEqual(te(r).status, DS.SATISFIED)
})

test('anima 边界3：qwen_image VAE 存在不自动判定 VAE 依赖已满足', () => {
  const snap = snapshot({ models: { vaes: { status: 'ok', files: ['fake_qwen_image_vae_alt.safetensors'], error: null } } })
  const m = createModelDescriptor({ filename: 'fake-anima.safetensors', architecture: 'anima' })
  const r = resolveModelDependencies(m, snap)
  assert.equal(vae(r).status, DS.UNKNOWN)
})

test('anima 边界4：AnimaLLLiteApply 节点存在不自动添加该依赖', () => {
  const snap = snapshot({ top: { nodes: { available: ['AnimaLLLiteApply'], definitions: { AnimaLLLiteApply: {} } } } })
  const m = createModelDescriptor({ filename: 'fake-anima.safetensors', architecture: 'anima' })
  const r = resolveModelDependencies(m, snap)
  assert.equal(r.dependencies.some((d) => /anima|lllite/i.test(d.id) || /anima|lllite/i.test(d.role)), false)
  assert.equal(r.status, RS.UNKNOWN)
})

test('anima 边界5：用户明确指定依赖时保留并检查冲突', () => {
  const m = createModelDescriptor({ filename: 'fake-anima.safetensors', architecture: 'anima' })
  const r = resolveModelDependencies(m, snapshot(), { userDependencies: { text_encoder: 'user-chosen.safetensors' } })
  assert.equal(te(r).selected, 'user-chosen.safetensors')
  assert.equal(te(r).status, DS.NEEDS_CONFIRMATION)
  assert.ok(te(r).evidence.some((e) => e.source === ES.USER))
})

test('anima 边界6：没有可靠规则时返回 unknown 或 needs_confirmation，不编造', () => {
  const m = createModelDescriptor({ filename: 'fake-anima.safetensors', architecture: 'anima' })
  const r = resolveModelDependencies(m, snapshot())
  assert.ok([RS.UNKNOWN, RS.NEEDS_CONFIRMATION].includes(r.status))
  assert.ok(r.resolutionMetadata.note.includes('未启用架构自动依赖规则'))
})

// ── 安全与稳定性 ────────────────────────────────────────────────────────
test('安全：不修改输入对象、无循环、无 undefined、可 JSON 序列化、重复调用一致', () => {
  const m = createModelDescriptor({ filename: 'x.safetensors', architecture: 'flux', requirements: { textEncoder: 't5xxl.safetensors' }, dependencies: { loras: ['a.safetensors'] } })
  const s = snapshot()
  const mBefore = JSON.stringify(m)
  const sBefore = JSON.stringify(s)
  const r1 = resolveModelDependencies(m, s)
  const r2 = resolveModelDependencies(m, s)
  assert.equal(JSON.stringify(m), mBefore, '不修改 model 输入')
  assert.equal(JSON.stringify(s), sBefore, '不修改 snapshot 输入')
  assert.deepEqual(r1, r2, '重复调用一致')
  assert.equal(JSON.stringify(r1), JSON.stringify(JSON.parse(JSON.stringify(r1))))
  assert.equal(JSON.stringify(r1).includes('undefined'), false)
})

test('安全：异常输入不崩溃、输出稳定结构；不泄露本地路径', () => {
  for (const bad of [null, 42, 'str', () => {}, []]) {
    const r = resolveModelDependencies(bad, bad, bad)
    assert.ok(Array.isArray(r.dependencies))
    assert.equal(typeof r.status, 'string')
    assert.deepEqual(r, JSON.parse(JSON.stringify(r)))
  }
  const snap = snapshot()
  snap.runtime.baseUrl = 'C:\\Users\\secret\\path'
  const r = resolveModelDependencies(createModelDescriptor({ filename: 'x.safetensors' }), snap)
  assert.equal(JSON.stringify(r).includes('C:\\Users\\secret'), false)
})

test('DependencyDescriptor 清洗与校验：非法值被规整、无循环/原型污染', () => {
  const d = createDependencyDescriptor({ id: 'x', type: 'bogus', role: 'bogus', status: 'bogus', candidates: ['__proto__', { name: 'a' }], evidence: [{ source: 'bogus', strength: 'bogus', value: NaN }] })
  assert.equal(validateDependencyDescriptor(d).ok, true)
  assert.equal(d.type, 'other')
  assert.equal(d.status, 'unknown')
  assert.ok(!d.candidates.includes('__proto__'))
  assert.equal(d.evidence[0].source, 'weak_inference')
  assert.equal(validateDependency(d).ok, true)
  const cyc = { id: 'y' }; cyc.self = cyc
  const cleaned = createDependencyDescriptor(cyc)
  assert.deepEqual(cleaned, JSON.parse(JSON.stringify(cleaned)))
})

test('候选查询：空/失败/不支持/重复文件名语义正确', () => {
  assert.equal(listCandidates(snapshot({ models: { textEncoders: { status: 'empty', files: [], error: null } } }), 'text_encoder').status, 'empty')
  assert.equal(listCandidates(snapshot({ models: { textEncoders: { status: 'failed', files: [], error: 'x' } } }), 'text_encoder').status, 'failed')
  assert.equal(listCandidates(snapshot({ models: { textEncoders: { status: 'unsupported', files: [], error: '404' } } }), 'text_encoder').status, 'unsupported')
  assert.equal(snapshotUsable(snapshot()), true)
  assert.equal(snapshotUsable({ status: 'unavailable' }), false)
})
