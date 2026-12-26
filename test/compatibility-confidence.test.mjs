/**
 * test/compatibility-confidence.test.mjs —— 第七阶段 可信度分级
 *   静态分析 / 运行时验证 / 依赖验证 / 工作流验证 / 生成验证 /
 *   证据冲突 / 证据缺失 / 级别不可自动升级 / 安全边界
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  VALIDATION_LEVEL, computeValidationLevel, levelAtLeast, validationEvidence, RULE_VERSION,
} from '../lib/model-engine/validation-levels.mjs'
import { analyzeModelCompatibility } from '../lib/model-engine/compatibility-analyzer.mjs'
import { COMPATIBILITY_STATUS as CS } from '../lib/model-engine/adapter-types.mjs'

const base = { architectureRecognized: true, runtime: { usable: true, connected: true } }

// ── 分级计算 ───────────────────────────────────────────────────────────
test('静态分析成功 → static_analyzed（仅有架构识别）', () => {
  const r = computeValidationLevel({ architectureRecognized: true, runtime: {} })
  assert.equal(r.level, VALIDATION_LEVEL.STATIC_ANALYZED)
  assert.ok(r.evidence.some((e) => e.level === VALIDATION_LEVEL.STATIC_ANALYZED))
})

test('运行环境验证成功 → runtime_verified', () => {
  const r = computeValidationLevel(base)
  assert.equal(r.level, VALIDATION_LEVEL.RUNTIME_VERIFIED)
  assert.ok(r.evidence.some((e) => e.runtimeVerified === true))
})

test('依赖验证不完整 → 停留在 runtime_verified，不升级', () => {
  const r = computeValidationLevel({ ...base, dependencyVerified: false })
  assert.equal(r.level, VALIDATION_LEVEL.RUNTIME_VERIFIED)
  assert.ok(r.warnings.some((w) => /依赖缺乏充分证据/.test(w)))
})

test('关键依赖充分证据 → dependency_verified', () => {
  const r = computeValidationLevel({ ...base, dependencyVerified: true })
  assert.equal(r.level, VALIDATION_LEVEL.DEPENDENCY_VERIFIED)
})

test('完整工作流验证成功 → workflow_verified', () => {
  const r = computeValidationLevel({
    ...base, dependencyVerified: true, workflow: { analyzed: true, allCompatible: true },
  })
  assert.equal(r.level, VALIDATION_LEVEL.WORKFLOW_VERIFIED)
})

test('真实生成验证缺失 → 不会到 generation_verified', () => {
  const r = computeValidationLevel({
    ...base, dependencyVerified: true, workflow: { analyzed: true, allCompatible: true },
  })
  assert.notEqual(r.level, VALIDATION_LEVEL.GENERATION_VERIFIED)
  assert.ok(r.warnings.some((w) => /未执行真实生成验证/.test(w)))
})

test('真实生成验证成功（外部注入）→ generation_verified', () => {
  const r = computeValidationLevel({
    ...base, dependencyVerified: true, workflow: { analyzed: true, allCompatible: true },
    generation: { verified: true },
  })
  assert.equal(r.level, VALIDATION_LEVEL.GENERATION_VERIFIED)
  assert.ok(r.evidence.some((e) => e.generationVerified === true))
})

test('前置级别不足时即使注入生成结果也不升级到 generation_verified', () => {
  const r = computeValidationLevel({ ...base, generation: { verified: true } })
  assert.equal(r.level, VALIDATION_LEVEL.RUNTIME_VERIFIED)
  assert.ok(r.warnings.some((w) => /前置验证级别不足/.test(w)))
})

test('证据冲突 → unverified 并降级', () => {
  const r = computeValidationLevel({ ...base, conflictingEvidence: true })
  assert.equal(r.level, VALIDATION_LEVEL.UNVERIFIED)
  assert.ok(r.warnings.some((w) => /证据冲突/.test(w)))
  assert.equal(r.metadata.degradedBy, 'conflicting_evidence')
})

test('证据缺失（架构未识别）→ unverified', () => {
  const r = computeValidationLevel({ architectureRecognized: false, runtime: { usable: true, connected: true } })
  assert.equal(r.level, VALIDATION_LEVEL.UNVERIFIED)
})

test('级别不可等同：levelAtLeast 偏序比较正确', () => {
  assert.equal(levelAtLeast(VALIDATION_LEVEL.GENERATION_VERIFIED, VALIDATION_LEVEL.STATIC_ANALYZED), true)
  assert.equal(levelAtLeast(VALIDATION_LEVEL.STATIC_ANALYZED, VALIDATION_LEVEL.GENERATION_VERIFIED), false)
  assert.equal(levelAtLeast(VALIDATION_LEVEL.RUNTIME_VERIFIED, VALIDATION_LEVEL.RUNTIME_VERIFIED), true)
})

// ── 证据链字段完整性 ───────────────────────────────────────────────────
test('验证证据记录完整字段（来源/强度/架构/模型/级别/规则版本/是否真实验证/局限）', () => {
  const e = validationEvidence({
    conclusion: '测试结论', source: 'runtime_inspection', strength: 'medium',
    architecture: 'sdxl', modelType: 'checkpoint', level: VALIDATION_LEVEL.RUNTIME_VERIFIED,
    runtimeVerified: true, limitation: '仅结构证据',
  })
  assert.equal(e.conclusion, '测试结论')
  assert.equal(e.architecture, 'sdxl')
  assert.equal(e.modelType, 'checkpoint')
  assert.equal(e.ruleVersion, RULE_VERSION.validation)
  assert.equal(e.runtimeVerified, true)
  assert.equal(e.generationVerified, false)
  assert.ok(e.limitation)
})

// ── Analyzer 集成 ──────────────────────────────────────────────────────
test('Analyzer 输出包含 validationLevel 等新字段，且 ready ≠ generation_verified', () => {
  const snap = {
    status: 'ready', runtime: { connected: true, version: 'v1', system: null, device: null, baseUrl: 'http://fake' },
    nodes: { available: ['CheckpointLoaderSimple'], unavailable: [], definitions: {} },
    models: {
      diffusionModels: { status: 'ok', files: [], error: null }, checkpoints: { status: 'ok', files: ['x.safetensors'], error: null },
      textEncoders: { status: 'ok', files: [], error: null }, vaes: { status: 'ok', files: [], error: null }, loras: { status: 'ok', files: [], error: null },
    }, evidence: [], warnings: [], errors: [],
  }
  const r = analyzeModelCompatibility(
    { filename: 'fake-illustrious-sdxl.safetensors', modelType: 'checkpoint' }, snap,
    { modelEnvironment: { userArchitecture: 'sdxl' } },
  )
  assert.equal(typeof r.validationLevel, 'string')
  assert.ok(Array.isArray(r.validationEvidence))
  assert.ok(Array.isArray(r.validationWarnings))
  assert.ok(r.validationMetadata)
  assert.notEqual(r.validationLevel, VALIDATION_LEVEL.GENERATION_VERIFIED)
  assert.equal(r.validationMetadata.readyIsNotGeneration, true)
  assert.notEqual(r.status, CS.UNKNOWN)
})

// ── 安全 ───────────────────────────────────────────────────────────────
test('安全：computeValidationLevel 异常输入不崩溃，输出可 JSON 序列化', () => {
  for (const bad of [null, 42, () => {}, []]) {
    const r = computeValidationLevel(bad)
    assert.equal(typeof r.level, 'string')
    assert.deepEqual(r, JSON.parse(JSON.stringify(r)))
  }
  const ev = validationEvidence({ conclusion: { bad: () => {} }, limitation: NaN })
  assert.deepEqual(ev, JSON.parse(JSON.stringify(ev)))
})
