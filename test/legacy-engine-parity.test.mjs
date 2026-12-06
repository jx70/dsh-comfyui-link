/**
 * test/legacy-engine-parity.test.mjs —— 第七阶段 新旧引擎对照
 *   对照 inferModelFamily/familyConfidence/labelModel/pickCompatible/resolveModels/
 *   checkDependencies 与 ModelDetector/DependencyResolver/Analyzer。
 *
 * 立场：旧引擎不是绝对标准；差异只记录、解释，不为求一致而改新引擎或旧引擎。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { inferModelFamily, FAMILY_HINTS, resolveModels } from '../lib/comfy.mjs'
import { identifyModel, checkDependencies } from '../lib/model-manager.mjs'
import { labelModel } from '../lib/capabilities.mjs'
import { detectModel } from '../lib/model-engine/model-detector.mjs'
import { resolveModelDependencies } from '../lib/model-engine/dependency-resolver.mjs'
import { analyzeModelCompatibility } from '../lib/model-engine/compatibility-analyzer.mjs'
import { ARCHITECTURE } from '../lib/model-engine/model-types.mjs'
import { COMPATIBILITY_STATUS as CS } from '../lib/model-engine/adapter-types.mjs'

// ── 1. 架构判断对照 ────────────────────────────────────────────────────
test('相同结论：Illustrious-XL 新旧引擎都判 sdxl', () => {
  const name = 'Illustrious-XL-v2.0.safetensors'
  assert.equal(inferModelFamily(name), 'sdxl')
  assert.equal(identifyModel(name).family, 'sdxl')
  // PHASE 10：confidence 统一委托 registry，纯文件名命中只给 medium（不再有 high）
  assert.equal(identifyModel(name).confidence, 'medium')
  assert.equal(detectModel(name).architecture, ARCHITECTURE.SDXL)
})

test('PHASE 9 后已统一：anima 新旧引擎都判 anima（家族层曾经的误判点已修正）', () => {
  const name = 'anima-base-v1.0.safetensors'
  // 架构判断单一来源：inferModelFamily 委托新引擎，家族层不再判 unknown
  assert.equal(inferModelFamily(name), 'anima')
  const old = identifyModel(name)
  assert.equal(old.family, 'anima')
  // PHASE 10：confidence 也统一了（familyConfidence 委托 registry），anima 是 known 架构 → medium
  assert.equal(old.confidence, 'medium')
  // 认得出架构 ≠ 知道配套：anima 没有 FAMILY_HINTS 条目，hint 必须为 null
  assert.equal(old.hint, null, '不许因为认得出 anima 就自动绑 qwen_image 配套')
  assert.equal(detectModel(name).architecture, ARCHITECTURE.ANIMA)
  assert.deepEqual(labelModel(name), ['文生图'])
})

test('PHASE 9 后已统一：krea 新旧引擎都判 krea；confidence 也统一为 medium', () => {
  const name = 'Krea2-Turbo-fp8_v10.safetensors'
  assert.equal(inferModelFamily(name), 'krea')
  assert.equal(identifyModel(name).family, 'krea')
  assert.equal(identifyModel(name).confidence, 'medium', 'PHASE 10：confidence 委托 registry，krea 是 known 架构非弱特征 → medium')
  assert.equal(detectModel(name).architecture, ARCHITECTURE.KREA)
})

test('相同结论：flux 新旧引擎都识别；sd15 都识别', () => {
  assert.equal(inferModelFamily('flux-dev.safetensors'), 'flux')
  assert.equal(detectModel('flux-dev.safetensors').architecture, ARCHITECTURE.FLUX)
  assert.equal(inferModelFamily('sd15-unet.safetensors'), 'sd15')
  assert.equal(detectModel('sd15-unet.safetensors').architecture, ARCHITECTURE.SD15)
})

// ── 2. 未知架构处理 ────────────────────────────────────────────────────
test('未知架构：两引擎都保留 unknown，不强映射到 sd15/sdxl', () => {
  const name = 'totally-unknown.safetensors'
  assert.equal(inferModelFamily(name), 'unknown')
  assert.equal(identifyModel(name).family, 'unknown')
  assert.equal(detectModel(name).architecture, ARCHITECTURE.UNKNOWN)
  assert.deepEqual(labelModel(name), [])
})

// ── 3. 置信度对照 ──────────────────────────────────────────────────────
test('置信度：旧引擎 high 已收敛到 medium，新 high 仍需强证据、文件名只 medium', () => {
  assert.equal(identifyModel('Illustrious-XL-v2.0.safetensors').confidence, 'medium')
  const newMedium = detectModel('Illustrious-XL-v2.0.safetensors')
  assert.equal(newMedium.confidence.level, 'medium', '新引擎纯文件名只给 medium，不把文件名当强证据')
  const newStrong = detectModel('Illustrious-XL-v2.0.safetensors', { userArchitecture: 'sdxl' })
  assert.equal(newStrong.confidence.level, 'high', '用户强证据才 high')
})

// ── 4. Text Encoder / VAE 依赖对照 ─────────────────────────────────────
test('依赖缺失：旧 checkDependencies 目录空 → error；新引擎明确声明 + 目录空 → missing', () => {
  const index = { diffusion_models: ['sd15-unet.safetensors'], checkpoints: [], text_encoders: [], vae: [], loras: [] }
  const oldRes = checkDependencies(index, { unet: 'sd15-unet.safetensors' })
  assert.equal(oldRes.ok, false)
  assert.ok(oldRes.issues.some((i) => i.kind === 'clip' && i.level === 'error' && /目录为空/.test(i.message)))
  assert.ok(oldRes.issues.some((i) => i.kind === 'vae' && i.level === 'error' && /目录为空/.test(i.message)))

  const snap = {
    status: 'ready', runtime: { connected: true },
    models: {
      textEncoders: { status: 'empty', files: [], error: null }, vaes: { status: 'empty', files: [], error: null },
    },
  }
  const model = { filename: 'sd15-unet.safetensors', architecture: 'sd15', requirements: { textEncoder: 't.safetensors', vae: 'v.safetensors' } }
  const newRes = resolveModelDependencies(model, snap)
  assert.ok(newRes.dependencies.some((d) => d.role === 'text_encoder' && d.status === 'missing'))
  assert.ok(newRes.dependencies.some((d) => d.role === 'vae' && d.status === 'missing'))
})

test('目录请求失败：旧引擎无法区分（modelIndex 吞成空数组），新引擎 failed ≠ empty', () => {
  // 旧引擎拿到的是文件名数组，没有 status 字段 —— 结构上无法区分失败与空
  const index = { diffusion_models: ['sd15-unet.safetensors'], checkpoints: [], text_encoders: [], vae: [], loras: [] }
  const oldRes = checkDependencies(index, { unet: 'sd15-unet.safetensors' })
  assert.ok(oldRes.issues.some((i) => /目录为空/.test(i.message)), '旧引擎把无数据一律说成"目录为空"')

  const snap = {
    status: 'partial', runtime: { connected: true },
    models: { textEncoders: { status: 'failed', files: [], error: 'timeout' }, vaes: { status: 'ok', files: ['v.safetensors'], error: null } },
  }
  const model = { filename: 'x.safetensors', architecture: 'sd15', requirements: { textEncoder: 't.safetensors' } }
  const newRes = resolveModelDependencies(model, snap)
  const te = newRes.dependencies.find((d) => d.role === 'text_encoder')
  assert.notEqual(te.status, 'missing', '新引擎 failed 不判 missing')
  assert.ok(te.warnings.some((w) => /不等于没有模型/.test(w)))
})

// ── 5. 模型候选选择 / checkpoint ───────────────────────────────────────
test('checkpoint 候选：旧 resolveModels 直接返回整合包（自带三件套假设）', () => {
  const index = { diffusion_models: [], checkpoints: ['Illustrious-XL-v2.0.safetensors'], text_encoders: [], vae: [], loras: [] }
  const r = resolveModels(index, { unet: 'Illustrious-XL-v2.0.safetensors', strict: true })
  assert.equal(r.checkpoint, 'Illustrious-XL-v2.0.safetensors')
  assert.equal(r.family, undefined, '整合包分支绕过 pickCompatible，不推断 family')
  assert.ok(!r.warnings.some((w) => /VAE|编码器/.test(w)), '旧引擎不提示组件未验证')
})

test('checkpoint 信任边界：新引擎无 header 时 needs_confirmation（旧引擎无此概念）', () => {
  const snap = {
    status: 'ready', runtime: { connected: true },
    nodes: { available: ['CheckpointLoaderSimple'], definitions: {} },
    models: {
      checkpoints: { status: 'ok', files: ['Illustrious-XL-v2.0.safetensors'], error: null },
      textEncoders: { status: 'ok', files: [], error: null }, vaes: { status: 'ok', files: [], error: null },
    },
  }
  const r = analyzeModelCompatibility(
    { filename: 'Illustrious-XL-v2.0.safetensors', modelType: 'checkpoint' }, snap,
    { modelEnvironment: { userArchitecture: 'sdxl' } },
  )
  assert.equal(r.status, CS.NEEDS_CONFIRMATION, '新引擎保守：组件未验证不判 ready')
  assert.ok(r.warnings.some((w) => /无法验证内部组件/.test(w)))
})

// ── 6. strict 相关结果保持原样 ────────────────────────────────────────
test('strict：认得出 anima 但无配套规则时仍拦下（不拿 stable_diffusion 兜底）', () => {
  const index = { diffusion_models: ['anima-base-v1.0.safetensors'], checkpoints: [], text_encoders: [], vae: [], loras: [] }
  // 旧行为是「认不出模型系列」；现在认得出架构，但改由「无搭配规则」拦下 —— 拦截结果一致、理由更准
  assert.throws(
    () => resolveModels(index, { unet: 'anima-base-v1.0.safetensors', strict: true }),
    (error) => /认得出是 anima 架构/.test(error.message)
      && /没有已知的文本编码器 \/ VAE 搭配规则/.test(error.message)
      && /没有换模型/.test(error.message),
  )
  // 非 strict 时不阻断，但依赖一律留空、不猜配套
  const loose = resolveModels(index, { unet: 'anima-base-v1.0.safetensors' })
  assert.equal(loose.clip, '')
  assert.equal(loose.vae, '')
  assert.notEqual(loose.clipType, 'stable_diffusion')
  const d = detectModel('anima-base-v1.0.safetensors')
  assert.equal(d.architecture, ARCHITECTURE.ANIMA)
  assert.equal(typeof d.compatibility.status, 'string')
})

test('FAMILY_HINTS 与 adapter 依据一致：sdxl clipType/vaeTokens 未变', () => {
  assert.equal(FAMILY_HINTS.sdxl.clipType, 'sdxl')
  assert.deepEqual(FAMILY_HINTS.sdxl.vaeTokens, ['sdxl_vae', 'vae'])
  assert.equal(FAMILY_HINTS.sd15.clipType, 'stable_diffusion')
})

// ── 7. 证据充分性判断 ──────────────────────────────────────────────────
test('PHASE 9 后：anima 的家族层与能力层不再矛盾（架构与用途分离）', () => {
  const name = 'anima-base-v1.0.safetensors'
  // 统一后 family 层也认得出 anima；confidence 也统一（registry 给 medium）
  assert.equal(identifyModel(name).family, 'anima')
  assert.equal(identifyModel(name).confidence, 'medium')
  assert.deepEqual(labelModel(name), ['文生图'])
  // 新：架构识别与能力分离，互不反推
  const d = detectModel(name)
  assert.equal(d.architecture, ARCHITECTURE.ANIMA)
  assert.ok(Array.isArray(d.capabilities))
})
