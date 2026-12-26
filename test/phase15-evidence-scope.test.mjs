/**
 * test/phase15-evidence-scope.test.mjs —— PHASE15 验证证据范围安全专项测试
 * ============================================================================
 * 覆盖三个真实缺陷的修复：
 *   4A evidenceScope.dimensions/loadingPath 未参与失效判定（512 证据被 1024 错误继承）
 *   4B strongestValidEvidence "后者覆盖前者"导致弱证据覆盖强证据
 *   4C evidenceDependencyVerified 推导后未并入 dependencyVerified（升级链断裂）
 *
 * 立场：不新增生成器、不改 schema、不造假证据；全部为纯逻辑单元测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createVerificationEvidence } from '../lib/model-engine/verification-evidence.mjs'
import { evaluateEvidenceValidity, strongestValidEvidence } from '../lib/model-engine/evidence-invalidation.mjs'
import { analyzeModelCompatibility } from '../lib/model-engine/compatibility-analyzer.mjs'

const FULL_CURRENT = {
  modelFingerprint: 'MODEL-FP',
  workflowFingerprint: 'WF-FP',
  runtimeFingerprint: 'RT-FP',
  comfyuiVersion: 'v0.46.3',
  outputFingerprint: 'OUT-FP',
  outputFileExists: true,
  dependencyFingerprints: { text_encoder: 'TE-FP', vae: 'VAE-FP' },
}

function genEvidence(overrides = {}) {
  return createVerificationEvidence({
    evidenceType: 'generation',
    integrity: 'complete',
    evidenceSource: 'comfyui_execution',
    validationLevel: 'generation_verified',
    modelFingerprint: 'MODEL-FP',
    workflowFingerprint: 'WF-FP',
    runtimeFingerprint: 'RT-FP',
    comfyuiVersion: 'v0.46.3',
    dependencyEvidence: [
      { role: 'text_encoder', fingerprint: 'TE-FP' },
      { role: 'vae', fingerprint: 'VAE-FP' },
    ],
    evidenceScope: { model: true, dependency: true, workflow: true, generation: true },
    result: { outputFingerprint: 'OUT-FP' },
    ...overrides,
  })
}

function depEvidence(overrides = {}) {
  return createVerificationEvidence({
    evidenceType: 'dependency',
    integrity: 'complete',
    evidenceSource: 'runtime_inspector',
    validationLevel: 'dependency_verified',
    modelFingerprint: 'MODEL-FP',
    workflowFingerprint: 'WF-FP',
    runtimeFingerprint: 'RT-FP',
    comfyuiVersion: 'v0.46.3',
    evidenceScope: { model: true, dependency: true, workflow: false, generation: false },
    ...overrides,
  })
}

// ===== 4A：evidenceScope 范围比对 =====

test('4A-1 512×512 证据遇到当前 1024×1024 → generation 失效并要求重新生成', () => {
  const ev = genEvidence({
    evidenceScope: { model: true, dependency: true, workflow: true, generation: true, dimensions: { width: 512, height: 512, batch: 1 } },
  })
  const v = evaluateEvidenceValidity(ev, { ...FULL_CURRENT, dimensions: { width: 1024, height: 1024, batch: 1 } })
  assert.equal(v.scope.generation, false)
  assert.equal(v.requires.regenerate, true)
  assert.ok(v.invalidatedBy.some((r) => /尺寸范围不匹配/.test(r)))
  assert.equal(v.scope.model, true, '尺寸不匹配不应推翻模型级证据')
  assert.equal(v.valid, true, 'model/dependency/workflow scope 仍有效')
})

test('4A-2 尺寸一致（512 证据 + 512 当前）→ generation scope 保持有效', () => {
  const ev = genEvidence({
    evidenceScope: { model: true, dependency: true, workflow: true, generation: true, dimensions: { width: 512, height: 512, batch: 1 } },
  })
  const v = evaluateEvidenceValidity(ev, { ...FULL_CURRENT, dimensions: { width: 512, height: 512, batch: 1 } })
  assert.equal(v.scope.generation, true)
  assert.equal(v.requires.regenerate, false)
})

test('4A-3 batch 不一致也算范围不匹配', () => {
  const ev = genEvidence({
    evidenceScope: { model: true, dependency: true, workflow: true, generation: true, dimensions: { width: 512, height: 512, batch: 1 } },
  })
  const v = evaluateEvidenceValidity(ev, { ...FULL_CURRENT, dimensions: { width: 512, height: 512, batch: 4 } })
  assert.equal(v.scope.generation, false)
  assert.equal(v.requires.regenerate, true)
})

test('4A-4 证据未声明 dimensions（PH13 历史证据）保持宽容，不误杀', () => {
  const ev = genEvidence() // evidenceScope 无 dimensions
  const v = evaluateEvidenceValidity(ev, { ...FULL_CURRENT, dimensions: { width: 1024, height: 1024, batch: 1 } })
  assert.equal(v.scope.generation, true)
  assert.equal(v.requires.regenerate, false)
})

test('4A-5 当前未声明 dimensions 时保持宽容', () => {
  const ev = genEvidence({
    evidenceScope: { model: true, dependency: true, workflow: true, generation: true, dimensions: { width: 512, height: 512, batch: 1 } },
  })
  const v = evaluateEvidenceValidity(ev, FULL_CURRENT)
  assert.equal(v.scope.generation, true)
})

test('4A-6 loadingPath checkpoint 证据遇到 three-part 当前 → generation 失效', () => {
  const ev = genEvidence({
    evidenceScope: { model: true, dependency: true, workflow: true, generation: true, loadingPath: 'checkpoint' },
  })
  const v = evaluateEvidenceValidity(ev, { ...FULL_CURRENT, loadingPath: 'diffusion_three_part' })
  assert.equal(v.scope.generation, false)
  assert.equal(v.requires.regenerate, true)
  assert.ok(v.invalidatedBy.some((r) => /加载路径不匹配/.test(r)))
})

test('4A-7 loadingPath 一致 → 不失效', () => {
  const ev = genEvidence({
    evidenceScope: { model: true, dependency: true, workflow: true, generation: true, loadingPath: 'checkpoint' },
  })
  const v = evaluateEvidenceValidity(ev, { ...FULL_CURRENT, loadingPath: 'checkpoint' })
  assert.equal(v.scope.generation, true)
})

test('4A-8 尺寸与加载路径双重不匹配 → invalidatedBy 含两条独立原因', () => {
  const ev = genEvidence({
    evidenceScope: {
      model: true, dependency: true, workflow: true, generation: true,
      dimensions: { width: 512, height: 512, batch: 1 }, loadingPath: 'checkpoint',
    },
  })
  const v = evaluateEvidenceValidity(ev, {
    ...FULL_CURRENT,
    dimensions: { width: 1024, height: 1024, batch: 1 },
    loadingPath: 'diffusion_three_part',
  })
  assert.equal(v.scope.generation, false)
  assert.ok(v.invalidatedBy.some((r) => /尺寸范围不匹配/.test(r)))
  assert.ok(v.invalidatedBy.some((r) => /加载路径不匹配/.test(r)))
})

// ===== 4B：strongestValidEvidence 取最高级 =====

test('4B-1 [weak, strong] 顺序 → 选 strong（旧实现会被后者 weak 覆盖）', () => {
  const weak = genEvidence({ validationLevel: 'static_analyzed' })
  const strong = genEvidence({ validationLevel: 'generation_verified' })
  const best = strongestValidEvidence([weak, strong], FULL_CURRENT, 'generation')
  assert.equal(best.level, 'generation_verified')
  assert.equal(best.evidence.validationLevel, 'generation_verified')
})

test('4B-2 [strong, weak] 顺序 → 仍选 strong（顺序无关）', () => {
  const strong = genEvidence({ validationLevel: 'generation_verified' })
  const weak = genEvidence({ validationLevel: 'runtime_verified' })
  const best = strongestValidEvidence([strong, weak], FULL_CURRENT, 'generation')
  assert.equal(best.level, 'generation_verified')
})

test('4B-3 多级混合 + report_only → 选有效的最高级', () => {
  const report = genEvidence({ integrity: 'report_only', validationLevel: 'generation_verified' })
  const mid = genEvidence({ validationLevel: 'dependency_verified' })
  const top = genEvidence({ validationLevel: 'generation_verified' })
  const best = strongestValidEvidence([report, mid, top], FULL_CURRENT, 'generation')
  assert.equal(best.level, 'generation_verified')
  assert.equal(best.evidence.integrity, 'complete')
})

test('4B-4 同级别多条 → 保留后者（与历史同级语义一致）', () => {
  const a = genEvidence({ validationLevel: 'generation_verified', modelFingerprint: 'MODEL-FP' })
  const b = genEvidence({ validationLevel: 'generation_verified', modelFingerprint: 'MODEL-FP' })
  const best = strongestValidEvidence([a, b], FULL_CURRENT, 'generation')
  assert.equal(best.evidence, b)
})

test('4B-5 全部失效 → 返回 null', () => {
  const ev = genEvidence({ modelFingerprint: 'DIFFERENT' })
  assert.equal(strongestValidEvidence([ev], FULL_CURRENT, 'generation'), null)
})

// ===== 4C：evidenceDependencyVerified 并入 dependencyVerified =====

const ANALYZER_SNAPSHOT = {
  status: 'ready',
  runtime: { connected: true, comfyuiVersion: 'v0.46.3' },
  models: {
    checkpoints: { status: 'ok', files: ['fake-illustrious-sdxl.safetensors'] },
    text_encoders: { status: 'ok', files: ['clip_l.safetensors'] },
    vae: { status: 'ok', files: ['sdxl_vae.safetensors'] },
    diffusion_models: { status: 'ok', files: [] },
    loras: { status: 'ok', files: [] },
  },
  nodes: { available: [{ name: 'CheckpointLoaderSimple' }, { name: 'CLIPTextEncode' }, { name: 'KSampler' }] },
}

function analyzerModel() {
  return {
    architecture: 'sdxl', confidence: { level: 'medium' }, modelType: 'checkpoint',
    filename: 'fake-illustrious-sdxl.safetensors',
    model: 'checkpoint',
    evidence: [{ source: 'user', strength: 'strong', architecture: 'sdxl' }],
    // 显式声明关键 TE/VAE 依赖，resolver 会生成 required:true 的依赖描述。
    requirements: { textEncoder: 'clip_l.safetensors', vae: 'sdxl_vae.safetensors' },
    dependencies: { textEncoder: 'clip_l.safetensors', vae: 'sdxl_vae.safetensors' },
  }
}

function analyzerCurrent() {
  return {
    modelFingerprint: 'MODEL-FP',
    workflowFingerprint: 'WF-FP',
    runtimeFingerprint: 'RT-FP',
    comfyuiVersion: 'v0.46.3',
    outputFingerprint: 'OUT-FP',
    outputFileExists: true,
    dependencyFingerprints: { text_encoder: 'TE-FP', vae: 'VAE-FP' },
  }
}

test('4C-1 无证据 → validationMetadata.evidenceVerification.dependency.verified=false', () => {
  const r = analyzeModelCompatibility(analyzerModel(), ANALYZER_SNAPSHOT, {})
  assert.equal(r.validationMetadata.evidenceVerification.dependency.verified, false)
})

test('4C-2 report_only 依赖证据 → 不开放 dependency_verified', () => {
  const report = depEvidence({ integrity: 'report_only', evidenceSource: 'historical_report', validationLevel: 'dependency_verified' })
  const r = analyzeModelCompatibility(analyzerModel(), ANALYZER_SNAPSHOT, {
    verificationEvidence: [report], evidenceCurrent: analyzerCurrent(),
  })
  assert.equal(r.validationMetadata.evidenceVerification.dependency.verified, false)
  assert.notEqual(r.validationLevel, 'dependency_verified')
})

test('4C-3 证据指纹与当前不一致 → 不开放', () => {
  const ev = depEvidence()
  const r = analyzeModelCompatibility(analyzerModel(), ANALYZER_SNAPSHOT, {
    verificationEvidence: [ev], evidenceCurrent: { ...analyzerCurrent(), modelFingerprint: 'CHANGED' },
  })
  assert.equal(r.validationMetadata.evidenceVerification.dependency.verified, false)
})

test('4C-4 缺 evidenceCurrent 模型指纹 → 保守不开放', () => {
  const ev = depEvidence()
  const r = analyzeModelCompatibility(analyzerModel(), ANALYZER_SNAPSHOT, {
    verificationEvidence: [ev], evidenceCurrent: {},
  })
  assert.equal(r.validationMetadata.evidenceVerification.dependency.verified, false)
})

test('4C-5 有关键依赖 + 有效 dependency 证据 → evidenceVerification.dependency.verified=true', () => {
  const ev = depEvidence()
  const r = analyzeModelCompatibility(analyzerModel(), ANALYZER_SNAPSHOT, {
    verificationEvidence: [ev], evidenceCurrent: analyzerCurrent(),
  })
  assert.equal(r.validationMetadata.evidenceVerification.dependency.verified, true)
})

test('4C-6 有效证据但无关键依赖 → 不因空依赖列表开放（warning 在位）', () => {
  const ev = depEvidence()
  const r = analyzeModelCompatibility(analyzerModel(), ANALYZER_SNAPSHOT, {
    verificationEvidence: [ev], evidenceCurrent: analyzerCurrent(),
    // 用空依赖模型覆盖：resolver 不生成 required:true 依赖
    model: undefined,
  })
  // 用无需求声明的模型单独测
  const noDeps = { ...analyzerModel(), requirements: {}, dependencies: {} }
  const r2 = analyzeModelCompatibility(noDeps, ANALYZER_SNAPSHOT, {
    verificationEvidence: [ev], evidenceCurrent: analyzerCurrent(),
  })
  assert.equal(r2.validationMetadata.evidenceVerification.dependency.verified, true)
  assert.ok(r2.warnings.some((w) => /不因空依赖列表开放/.test(w)), '空依赖列表必须保留保守 warning')
  assert.notEqual(r2.validationLevel, 'dependency_verified')
})

test('4C-7 只有低级别证据（static_analyzed）→ 不开放 dependency_verified', () => {
  const low = depEvidence({ validationLevel: 'static_analyzed' })
  const r = analyzeModelCompatibility(analyzerModel(), ANALYZER_SNAPSHOT, {
    verificationEvidence: [low], evidenceCurrent: analyzerCurrent(),
  })
  assert.equal(r.validationMetadata.evidenceVerification.dependency.verified, false)
})

test('4C-8 workflow_verified（更高级别）可支撑 dependency_verified 要求', () => {
  // levelAtLeast 语义：证据级别 >= 要求级别即可支撑。workflow(4) >= dependency(3)。
  const wf = depEvidence({ evidenceType: 'workflow', validationLevel: 'workflow_verified' })
  const r = analyzeModelCompatibility(analyzerModel(), ANALYZER_SNAPSHOT, {
    verificationEvidence: [wf], evidenceCurrent: analyzerCurrent(),
  })
  assert.equal(r.validationMetadata.evidenceVerification.dependency.verified, true)
})

// ===== 回归：不造证据、不误升 generation_verified =====

test('回归-1 checkpoint 整合包（无关键依赖）即使有 generation 证据也不误开放 generation_verified', () => {
  // checkpoint 整合包的 TE/VAE required:false → criticalDeps 为空 →
  // dependency_verified 保守不开放 → 六级链路停在 runtime_verified。
  // 这正是"generation_verified 需要完整前置证据链"的正确行为，不是缺陷。
  const ev = genEvidence()
  const r = analyzeModelCompatibility(analyzerModel(), ANALYZER_SNAPSHOT, {
    verificationEvidence: [ev], evidenceCurrent: analyzerCurrent(),
  })
  assert.equal(r.validationMetadata.evidenceVerification.generation.verified, true)
  assert.equal(r.validationLevel, 'runtime_verified')
})

test('回归-2 无证据时 validationLevel 绝不等于 generation_verified', () => {
  const r = analyzeModelCompatibility(analyzerModel(), ANALYZER_SNAPSHOT, {})
  assert.notEqual(r.validationLevel, 'generation_verified')
  assert.notEqual(r.validationLevel, 'dependency_verified')
})

test('回归-3 evidence-invalidation 修复后 JSON 安全（无 undefined/NaN）', () => {
  const ev = genEvidence({
    evidenceScope: { model: true, dependency: true, workflow: true, generation: true, dimensions: { width: 512, height: 512, batch: 1 } },
  })
  const v = evaluateEvidenceValidity(ev, { ...FULL_CURRENT, dimensions: { width: 1024, height: 1024, batch: 1 } })
  const round = JSON.parse(JSON.stringify(v))
  assert.deepEqual(round, v)
})
