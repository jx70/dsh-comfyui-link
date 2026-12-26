/**
 * test/evidence-invalidation.test.mjs —— 证据失效判定测试（PHASE14）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createVerificationEvidence } from '../lib/model-engine/verification-evidence.mjs'
import { evaluateEvidenceValidity, strongestValidEvidence } from '../lib/model-engine/evidence-invalidation.mjs'

function genEvidence(overrides = {}) {
  return createVerificationEvidence({
    evidenceType: 'generation',
    integrity: 'complete',
    evidenceSource: 'comfyui_execution',
    validationLevel: 'generation_verified',
    modelIdentity: { filename: 'fake-illustrious-sdxl.safetensors', architecture: 'sdxl', modelType: 'checkpoint' },
    modelFingerprint: 'model-fp-0001',
    workflowFingerprint: 'wf-fp-0001',
    runtimeFingerprint: 'rt-fp-0001',
    comfyuiVersion: 'v0.46.3',
    dependencyEvidence: [
      { role: 'vae', filename: 'vae.safetensors', fingerprint: 'vae-fp-0001' },
      { role: 'text_encoder', filename: 'te.safetensors', fingerprint: 'te-fp-0001' },
    ],
    evidenceScope: { model: true, dependency: true, workflow: true, generation: true },
    result: { outputFingerprint: 'out-fp-0001' },
    ...overrides,
  })
}

test('report_only 证据永不支撑可信度', () => {
  const ev = genEvidence({ integrity: 'report_only' })
  const v = evaluateEvidenceValidity(ev, {})
  assert.equal(v.valid, false)
  assert.deepEqual(v.scope, { model: false, dependency: false, workflow: false, generation: false })
  assert.ok(v.invalidatedBy.some((r) => /report_only/.test(r)))
})

test('完全匹配当前状态 → 证据有效且四级 scope 全 true', () => {
  const ev = genEvidence()
  const v = evaluateEvidenceValidity(ev, {
    modelFingerprint: 'model-fp-0001',
    workflowFingerprint: 'wf-fp-0001',
    runtimeFingerprint: 'rt-fp-0001',
    comfyuiVersion: 'v0.46.3',
    outputFileExists: true,
    outputFingerprint: 'out-fp-0001',
    dependencyFingerprints: {
      vae: 'vae-fp-0001',
      text_encoder: 'te-fp-0001',
    },
  })
  assert.equal(v.valid, true)
  assert.deepEqual(v.scope, { model: true, dependency: true, workflow: true, generation: true })
  assert.deepEqual(v.invalidatedBy, [])
})

test('模型文件指纹变化 → 全部失效并需全链路重新验证', () => {
  const ev = genEvidence()
  const v = evaluateEvidenceValidity(ev, { modelFingerprint: 'model-fp-CHANGED' })
  assert.equal(v.valid, false)
  assert.equal(v.scope.model, false)
  assert.equal(v.requires.reanalyze, true)
  assert.equal(v.requires.regenerate, true)
})

test('路径不变但内容变化能被识别（指纹判定而非路径）', () => {
  const ev = genEvidence()
  // 路径不变（modelIdentity 没变），但指纹不同。
  const v = evaluateEvidenceValidity(ev, { modelFingerprint: 'model-fp-DIFFERENT' })
  assert.equal(v.valid, false)
  assert.ok(v.invalidatedBy.some((r) => /模型文件指纹变化/.test(r)))
})

test('运行时/ComfyUI 版本变化 → 只收窄 dependency 及以上，model 仍有效', () => {
  const ev = genEvidence()
  const v = evaluateEvidenceValidity(ev, {
    modelFingerprint: 'model-fp-0001',
    comfyuiVersion: 'v0.47.0',
  })
  assert.equal(v.scope.model, true)
  assert.equal(v.scope.dependency, false)
  assert.equal(v.requires.reverifyDependency, true)
})

test('依赖文件变化只使 dependency 及以上失效', () => {
  const ev = genEvidence()
  const v = evaluateEvidenceValidity(ev, {
    modelFingerprint: 'model-fp-0001',
    workflowFingerprint: 'wf-fp-0001',
    runtimeFingerprint: 'rt-fp-0001',
    comfyuiVersion: 'v0.46.3',
    dependencyFingerprints: { vae: 'vae-fp-CHANGED', text_encoder: 'te-fp-0001' },
  })
  assert.equal(v.scope.model, true)
  assert.equal(v.scope.dependency, false)
  assert.equal(v.requires.reverifyDependency, true)
})

test('工作流指纹变化只使 workflow/generation 失效', () => {
  const ev = genEvidence()
  const v = evaluateEvidenceValidity(ev, {
    modelFingerprint: 'model-fp-0001',
    workflowFingerprint: 'wf-fp-CHANGED',
    runtimeFingerprint: 'rt-fp-0001',
    comfyuiVersion: 'v0.46.3',
    dependencyFingerprints: { vae: 'vae-fp-0001', text_encoder: 'te-fp-0001' },
  })
  assert.equal(v.scope.model, true)
  assert.equal(v.scope.dependency, true)
  assert.equal(v.scope.workflow, false)
  assert.equal(v.scope.generation, false)
})

test('输出文件丢失只使 generation 失效', () => {
  const ev = genEvidence()
  const v = evaluateEvidenceValidity(ev, {
    modelFingerprint: 'model-fp-0001',
    workflowFingerprint: 'wf-fp-0001',
    runtimeFingerprint: 'rt-fp-0001',
    comfyuiVersion: 'v0.46.3',
    dependencyFingerprints: { vae: 'vae-fp-0001', text_encoder: 'te-fp-0001' },
    outputFileExists: false,
  })
  assert.equal(v.scope.workflow, true)
  assert.equal(v.scope.generation, false)
  assert.equal(v.requires.regenerate, true)
})

test('输出文件内容变化能被检测', () => {
  const ev = genEvidence()
  const v = evaluateEvidenceValidity(ev, {
    modelFingerprint: 'model-fp-0001',
    workflowFingerprint: 'wf-fp-0001',
    runtimeFingerprint: 'rt-fp-0001',
    comfyuiVersion: 'v0.46.3',
    dependencyFingerprints: { vae: 'vae-fp-0001', text_encoder: 'te-fp-0001' },
    outputFileExists: true,
    outputFingerprint: 'out-fp-CHANGED',
  })
  assert.equal(v.scope.generation, false)
  assert.ok(v.invalidatedBy.some((r) => /输出文件内容变化/.test(r)))
})

test('不相关变化（未提供指纹）不清空证据', () => {
  const ev = genEvidence()
  // 只提供与证据无关的依赖角色指纹。
  const v = evaluateEvidenceValidity(ev, {
    modelFingerprint: 'model-fp-0001',
    workflowFingerprint: 'wf-fp-0001',
    runtimeFingerprint: 'rt-fp-0001',
    comfyuiVersion: 'v0.46.3',
    dependencyFingerprints: { controlnet: 'unrelated-fp' },
  })
  assert.equal(v.valid, true)
  assert.equal(v.scope.model, true)
  assert.equal(v.scope.generation, true)
})

test('evidenceType=model 的初始 scope 只覆盖 model', () => {
  const ev = createVerificationEvidence({
    evidenceType: 'model', integrity: 'complete', evidenceSource: 'static_analysis',
    modelFingerprint: 'm1',
  })
  const v = evaluateEvidenceValidity(ev, { modelFingerprint: 'm1' })
  assert.deepEqual(v.scope, { model: true, dependency: false, workflow: false, generation: false })
})

test('evidenceType=dependency 不覆盖 workflow/generation', () => {
  const ev = createVerificationEvidence({
    evidenceType: 'dependency', integrity: 'complete', evidenceSource: 'runtime_inspector',
    modelFingerprint: 'm1',
  })
  const v = evaluateEvidenceValidity(ev, { modelFingerprint: 'm1' })
  assert.deepEqual(v.scope, { model: true, dependency: true, workflow: false, generation: false })
})

test('strongestValidEvidence 返回 scope 内最高级别有效证据，报告声明不入选', () => {
  const report = genEvidence({ integrity: 'report_only', validationLevel: 'generation_verified' })
  const real = genEvidence({ validationLevel: 'generation_verified' })
  const list = [report, real]
  const best = strongestValidEvidence(list, { modelFingerprint: 'model-fp-0001', workflowFingerprint: 'wf-fp-0001', runtimeFingerprint: 'rt-fp-0001', comfyuiVersion: 'v0.46.3', outputFileExists: true, outputFingerprint: 'out-fp-0001', dependencyFingerprints: { vae: 'vae-fp-0001', text_encoder: 'te-fp-0001' } }, 'generation')
  assert.equal(best.level, 'generation_verified')
  assert.equal(best.evidence.integrity, 'complete')
})

test('strongestValidEvidence 无有效证据时返回 null', () => {
  const report = genEvidence({ integrity: 'report_only' })
  const best = strongestValidEvidence([report], {}, 'generation')
  assert.equal(best, null)
})
