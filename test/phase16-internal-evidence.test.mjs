/**
 * PHASE16 专项测试：内部证据链 / 依赖五状态 / 针对性失效。
 * 全部使用 node:test + node:assert/strict，不使用真实生成。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEPENDENCY_STAGE, STAGE_ORDER, stageRank, dependencyStage, dependencyStagesSummary,
} from '../lib/model-engine/dependency-verification.mjs'
import {
  createEvidenceContext, attachEvidence, resolveContextValidity, contextToAnalyzerOptions,
  TRUSTED_INTERNAL_SOURCES,
} from '../lib/model-engine/internal-evidence.mjs'
import {
  EVIDENCE_TYPE, EVIDENCE_SOURCE, EVIDENCE_INTEGRITY,
  createVerificationEvidence, validateVerificationEvidence,
} from '../lib/model-engine/verification-evidence.mjs'
import { evaluateEvidenceValidity, strongestValidEvidence } from '../lib/model-engine/evidence-invalidation.mjs'
import { analyzeModelCompatibility } from '../lib/model-engine/compatibility-analyzer.mjs'
import { VALIDATION_LEVEL } from '../lib/model-engine/validation-levels.mjs'
import { dependencyTokens, matchCandidates } from '../lib/model-engine/dependency-matcher.mjs'

const MODEL_FP = 'a'.repeat(64)
const OTHER_FP = 'b'.repeat(64)

function genEvidence(overrides = {}) {
  return createVerificationEvidence({
    evidenceType: EVIDENCE_TYPE.GENERATION,
    integrity: EVIDENCE_INTEGRITY.COMPLETE,
    evidenceSource: EVIDENCE_SOURCE.COMFYUI_EXECUTION,
    validationLevel: VALIDATION_LEVEL.GENERATION_VERIFIED,
    modelFingerprint: MODEL_FP,
    workflowFingerprint: 'wf-1',
    evidenceScope: {
      model: true, dependency: true, workflow: true, generation: true,
      dimensions: { width: 512, height: 512, batch: 1 },
      loadingPath: 'checkpoint',
    },
    result: { outputFingerprint: 'out-1' },
    ...overrides,
  })
}

function currentOk(overrides = {}) {
  return {
    modelFingerprint: MODEL_FP,
    workflowFingerprint: 'wf-1',
    runtimeFingerprint: 'rt-1',
    comfyuiVersion: 'v0.46.3',
    outputFingerprint: 'out-1',
    outputFileExists: true,
    dimensions: { width: 512, height: 512, batch: 1 },
    loadingPath: 'checkpoint',
    ...overrides,
  }
}

// ─────────────────────────────── 依赖五状态 ───────────────────────────────
test('依赖五状态：STAGE_ORDER 严格递增且不可跳级', () => {
  assert.deepEqual([...STAGE_ORDER], ['candidate', 'selected', 'matched', 'compatible', 'verified'])
  for (let i = 1; i < STAGE_ORDER.length; i++) {
    assert.ok(stageRank(STAGE_ORDER[i]) > stageRank(STAGE_ORDER[i - 1]))
  }
  assert.equal(stageRank('nonsense'), -1)
  assert.deepEqual(Object.values(DEPENDENCY_STAGE), [...STAGE_ORDER])
})

test('依赖五状态：只有候选、尚未选择 → 停在 candidate', () => {
  const p = dependencyStage({ candidates: ['clip_l.safetensors'], selected: null, fileFound: null })
  assert.equal(p.stage, 'candidate')
  assert.equal(p.stages.candidate, true)
  assert.equal(p.stages.selected, false)
  assert.equal(p.stages.matched, false)
  assert.match(p.reasons.join(' '), /尚未选择/)
})

test('依赖五状态：candidate 不等于 selected', () => {
  const a = dependencyStage({ candidates: ['x'] })
  const b = dependencyStage({ candidates: ['x'], selected: 'x' })
  assert.notEqual(a.stage, b.stage)
  assert.equal(a.stages.selected, false)
  assert.equal(b.stages.selected, true)
})

test('依赖五状态：selected 不等于 matched（架构无 profile 时保守）', () => {
  const p = dependencyStage({
    candidates: ['qwen_image_encoder.safetensors'],
    selected: 'qwen_image_encoder.safetensors',
    fileFound: true,
    architecture: 'anima', role: 'text_encoder',
  })
  assert.equal(p.stages.selected, true)
  assert.equal(p.stages.matched, false)
  assert.match(p.reasons.join(' '), /无可用 Deployment Profile|未命中/)
})

test('依赖五状态：matched 不等于 compatible（compatibilityVerified=false）', () => {
  const p = dependencyStage({
    candidates: [], selected: 'clip_l.safetensors', fileFound: true,
    architecture: 'sdxl', role: 'text_encoder', compatibilityVerified: false,
  })
  assert.equal(p.stages.matched, true)
  assert.equal(p.stages.compatible, false)
  assert.match(p.reasons.join(' '), /无兼容性证据/)
})

test('依赖五状态：compatible 不等于 verified（无有效证据）', () => {
  const p = dependencyStage({
    candidates: [], selected: 'clip_l.safetensors', fileFound: true,
    architecture: 'sdxl', role: 'text_encoder', compatibilityVerified: true,
  }, { verifiedByEvidence: false })
  assert.equal(p.stages.compatible, true)
  assert.equal(p.stages.verified, false)
  assert.equal(p.stage, 'compatible')
})

test('依赖五状态：仅有有效证据才到 verified', () => {
  const p = dependencyStage({
    candidates: [], selected: 'clip_l.safetensors', fileFound: true,
    architecture: 'sdxl', role: 'text_encoder', compatibilityVerified: true,
  }, { verifiedByEvidence: true })
  assert.equal(p.stages.verified, true)
  assert.equal(p.stage, 'verified')
})

test('依赖五状态：文件存在但架构不匹配 → 不 matched', () => {
  const p = dependencyStage({
    candidates: [], selected: 'generic_vae.safetensors', fileFound: true,
    architecture: 'sdxl', role: 'text_encoder',
  })
  assert.equal(p.stages.selected, true)
  assert.equal(p.stages.matched, false)
})

test('依赖五状态：文件名相同但架构不匹配 → 不 matched', () => {
  // clip_l.safetensors 名字命中 sdxl token，但架构标成 anima（unprofiled）
  const p = dependencyStage({
    candidates: ['clip_l.safetensors'], selected: 'clip_l.safetensors',
    architecture: 'anima', role: 'text_encoder',
  })
  assert.equal(p.stages.matched, false)
})

test('依赖五状态：多个候选无法确定时不自动选第一个', () => {
  const p = dependencyStage({
    candidates: [{ filename: 'a.safetensors' }, { filename: 'b.safetensors' }],
    selected: null, fileFound: null, architecture: 'sdxl', role: 'text_encoder',
  })
  assert.equal(p.stages.selected, false)
  assert.equal(p.stages.matched, false)
})

test('依赖五状态：CLIP 类型未知（role 不适用）→ matched=false', () => {
  const tokens = dependencyTokens('sdxl', 'checkpoint')
  assert.deepEqual(tokens, [])
  const p = dependencyStage({ candidates: ['x'], selected: 'x', architecture: 'sdxl', role: 'checkpoint' })
  assert.equal(p.stages.matched, false)
})

test('依赖五状态：VAE 类型 unknown/unprofiled 不静默回退', () => {
  assert.deepEqual(dependencyTokens('unknown', 'vae'), [])
  assert.deepEqual(dependencyTokens('anima', 'vae'), [])
  const p = dependencyStage({ candidates: ['vae.safetensors'], selected: 'vae.safetensors', architecture: 'unknown', role: 'vae' })
  assert.equal(p.stages.matched, false)
})

test('依赖五状态：用户显式指定只到 selected，不绕过 matched/compatible', () => {
  const p = dependencyStage({
    candidates: [], selected: 'user-picked.safetensors', fileFound: true,
    architecture: 'sdxl', role: 'text_encoder',
  })
  assert.equal(p.stages.selected, true)
  assert.equal(p.stages.compatible, false)
  assert.equal(p.stages.verified, false)
})

test('依赖五状态：空依赖列表 summary 不产生 verified', () => {
  const s = dependencyStagesSummary([], { verifiedByEvidence: true })
  assert.equal(s.counts.verified, 0)
  assert.equal(s.counts.candidate, 0)
  assert.equal(s.counts.none, 0)
})

// ─────────────────────────────── 证据传递 ───────────────────────────────
test('证据传递：内部可信源创建的上下文 sourceTrusted=true', () => {
  const ctx = createEvidenceContext({
    executionContext: { source: EVIDENCE_SOURCE.COMFYUI_EXECUTION },
    verificationEvidence: [genEvidence()],
    evidenceCurrent: currentOk(),
  })
  assert.equal(ctx.sourceTrusted, true)
  assert.equal(ctx.verificationEvidence.length, 1)
})

test('证据传递：普通用户输入（非内部源）不能伪造最高可信度', () => {
  const forged = genEvidence({ evidenceSource: EVIDENCE_SOURCE.USER_DECLARATION })
  const ctx = createEvidenceContext({
    executionContext: { source: 'mcp_user_input' },
    verificationEvidence: [forged],
  })
  assert.equal(ctx.sourceTrusted, false)
  assert.equal(ctx.verificationEvidence[0].integrity, EVIDENCE_INTEGRITY.REPORT_ONLY)
  assert.ok(ctx.warnings.some((w) => /降级为 report_only/.test(w)))
})

test('证据传递：历史报告自动转真实证据被阻止', () => {
  const ctx = createEvidenceContext({
    executionContext: { source: EVIDENCE_SOURCE.HISTORICAL_REPORT },
    verificationEvidence: [genEvidence({ evidenceSource: EVIDENCE_SOURCE.HISTORICAL_REPORT })],
  })
  assert.equal(ctx.verificationEvidence[0].integrity, EVIDENCE_INTEGRITY.REPORT_ONLY)
})

test('证据传递：来源 / 范围 / 指纹字段完整保留', () => {
  const ev = genEvidence()
  const ctx = createEvidenceContext({
    executionContext: { source: EVIDENCE_SOURCE.COMFYUI_EXECUTION },
    verificationEvidence: [ev],
    evidenceCurrent: currentOk(),
  })
  const kept = ctx.verificationEvidence[0]
  assert.equal(kept.evidenceSource, EVIDENCE_SOURCE.COMFYUI_EXECUTION)
  assert.equal(kept.modelFingerprint, MODEL_FP)
  assert.equal(kept.evidenceScope.loadingPath, 'checkpoint')
  assert.deepEqual({ ...kept.evidenceScope.dimensions }, { width: 512, height: 512, batch: 1 })
  assert.equal(validateVerificationEvidence(kept).ok, true)
})

test('证据传递：attachEvidence 不可变地追加', () => {
  const ctx = createEvidenceContext({ executionContext: { source: EVIDENCE_SOURCE.COMFYUI_EXECUTION } })
  const next = attachEvidence(ctx, genEvidence())
  assert.equal(ctx.verificationEvidence.length, 0)
  assert.equal(next.verificationEvidence.length, 1)
})

test('证据传递：evidenceCurrent 不从证据 validationLevel 反推', () => {
  const ctx = createEvidenceContext({
    executionContext: { source: EVIDENCE_SOURCE.COMFYUI_EXECUTION },
    verificationEvidence: [genEvidence()],
    evidenceCurrent: {}, // 当前观测完全缺失
  })
  assert.equal(ctx.evidenceCurrent.modelFingerprint, null)
  assert.equal(ctx.evidenceCurrent.outputFingerprint, null)
})

test('证据传递：证据缺失时 resolveContextValidity 保守', () => {
  const ctx = createEvidenceContext({ executionContext: { source: EVIDENCE_SOURCE.COMFYUI_EXECUTION } })
  const v = resolveContextValidity(ctx, 'generation')
  assert.equal(v.hasModelFingerprint, false)
  assert.equal(v.strongest, null)
})

test('证据传递：contextToAnalyzerOptions 不含可覆盖可信度的开关', () => {
  const ctx = createEvidenceContext({
    executionContext: { source: EVIDENCE_SOURCE.COMFYUI_EXECUTION },
    verificationEvidence: [genEvidence()],
  })
  const opts = contextToAnalyzerOptions(ctx)
  const keys = Object.keys(opts).sort()
  assert.deepEqual(keys, ['evidenceCurrent', 'evidenceOrigin', 'verificationEvidence'])
  assert.equal(opts.trusted, undefined)
  assert.equal(opts.forceVerified, undefined)
})

test('证据传递：Analyzer 能消费内部上下文产生的证据', () => {
  const ctx = createEvidenceContext({
    executionContext: { source: EVIDENCE_SOURCE.COMFYUI_EXECUTION },
    verificationEvidence: [genEvidence()],
    evidenceCurrent: currentOk(),
  })
  const result = analyzeModelCompatibility(
    {
      architecture: 'sdxl', confidence: { level: 'medium' }, modelType: 'checkpoint',
      filename: 'fake-illustrious-sdxl.safetensors', model: 'checkpoint',
      evidence: [{ source: 'user', strength: 'strong', architecture: 'sdxl' }],
    },
    {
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
    },
    contextToAnalyzerOptions(ctx),
  )
  // 内部上下文证据被 Analyzer 真消费：generation 级证据被识别。
  assert.equal(result.validationMetadata.evidenceVerification.generation.verified, true)
  assert.ok(result.validationMetadata.dependencyStageProjection)
  // checkpoint 整合包无关键依赖 → 六级链路停在 runtime_verified（PHASE15 回归-1 同口径），
  // 这是保守正确行为，不因拿到 generation 证据就伪造整体 generation_verified。
  assert.equal(result.validationLevel, VALIDATION_LEVEL.RUNTIME_VERIFIED)
})

test('证据传递：report_only 证据不提升 Analyzer', () => {
  const ctx = createEvidenceContext({
    executionContext: { source: EVIDENCE_SOURCE.COMFYUI_EXECUTION },
    verificationEvidence: [genEvidence({ integrity: EVIDENCE_INTEGRITY.REPORT_ONLY })],
    evidenceCurrent: currentOk(),
  })
  const result = analyzeModelCompatibility(
    { name: 'fake-illustrious-sdxl.safetensors', architecture: 'sdxl', confidence: { level: 'medium' } },
    { status: 'ready', connected: true, models: { checkpoints: { status: 'ok', files: ['fake-illustrious-sdxl.safetensors'] } } },
    contextToAnalyzerOptions(ctx),
  )
  assert.notEqual(result.validationLevel, VALIDATION_LEVEL.GENERATION_VERIFIED)
})

// ─────────────────────────────── 证据失效 ───────────────────────────────
test('证据失效：模型指纹变化 → 全 scope 失效', () => {
  const v = evaluateEvidenceValidity(genEvidence(), currentOk({ modelFingerprint: OTHER_FP }))
  assert.equal(v.valid, false)
  assert.equal(v.scope.generation, false)
  assert.match(v.invalidatedBy.join(' '), /模型文件指纹变化/)
})

test('证据失效：依赖文件指纹变化 → dependency 及以上失效，model 保留', () => {
  const ev = genEvidence({
    evidenceType: EVIDENCE_TYPE.DEPENDENCY,
    dependencyEvidence: [{ role: 'text_encoder', fingerprint: 'dep-old' }],
    evidenceScope: { model: true, dependency: true, workflow: false, generation: false },
  })
  const v = evaluateEvidenceValidity(ev, currentOk({
    dependencyFingerprints: { text_encoder: 'dep-new' },
  }))
  assert.equal(v.scope.dependency, false)
  assert.equal(v.scope.model, true)
  assert.match(v.invalidatedBy.join(' '), /依赖 text_encoder 文件指纹变化/)
})

test('证据失效：工作流指纹变化 → workflow/generation 失效', () => {
  const v = evaluateEvidenceValidity(genEvidence(), currentOk({ workflowFingerprint: 'wf-2' }))
  assert.equal(v.scope.workflow, false)
  assert.equal(v.scope.generation, false)
  assert.match(v.invalidatedBy.join(' '), /工作流指纹变化/)
})

test('证据失效：节点定义变化 → workflow/generation 需重评', () => {
  const ev = genEvidence({ nodesFingerprint: { CLIPTextEncode: 'n-old', KSampler: 'k-old' } })
  const v = evaluateEvidenceValidity(ev, currentOk({
    nodesFingerprint: { CLIPTextEncode: 'n-new', KSampler: 'k-old' },
  }))
  assert.equal(v.scope.workflow, false)
  assert.match(v.invalidatedBy.join(' '), /节点定义变化/)
  assert.equal(v.requires.reverifyWorkflow, true)
})

test('证据失效：无关节点变化不误伤', () => {
  const ev = genEvidence({ nodesFingerprint: { CLIPTextEncode: 'n-old' } })
  const v = evaluateEvidenceValidity(ev, currentOk({
    nodesFingerprint: { CLIPTextEncode: 'n-old', SomeUnrelatedNode: 'u-1' },
  }))
  assert.equal(v.scope.generation, true)
  assert.equal(v.invalidatedBy.length, 0)
})

test('证据失效：依赖架构变化 → dependency/generation 失效', () => {
  const ev = genEvidence({ dependencyArchitectures: { text_encoder: 'sdxl' } })
  const v = evaluateEvidenceValidity(ev, currentOk({
    dependencyArchitectures: { text_encoder: 'flux' },
  }))
  assert.equal(v.scope.dependency, false)
  assert.match(v.invalidatedBy.join(' '), /依赖架构变化/)
})

test('证据失效：loadingPath 变化 → generation 失效', () => {
  const v = evaluateEvidenceValidity(genEvidence(), currentOk({ loadingPath: 'diffusion_three_part' }))
  assert.equal(v.scope.generation, false)
  assert.match(v.invalidatedBy.join(' '), /加载路径不匹配/)
})

test('证据失效：dimensions 变化 → generation 失效', () => {
  const v = evaluateEvidenceValidity(genEvidence(), currentOk({
    dimensions: { width: 1024, height: 1024, batch: 1 },
  }))
  assert.equal(v.scope.generation, false)
  assert.match(v.invalidatedBy.join(' '), /生图尺寸范围不匹配/)
})

test('证据失效：batch 变化超范围 → generation 失效', () => {
  const v = evaluateEvidenceValidity(genEvidence(), currentOk({
    dimensions: { width: 512, height: 512, batch: 4 },
  }))
  assert.equal(v.scope.generation, false)
})

test('证据失效：输出文件变化 / 缺失 → generation 失效', () => {
  assert.equal(evaluateEvidenceValidity(genEvidence(), currentOk({ outputFingerprint: 'out-2' })).scope.generation, false)
  assert.equal(evaluateEvidenceValidity(genEvidence(), currentOk({ outputFileExists: false })).scope.generation, false)
})

test('证据失效：失效不删除历史证据，只标记', () => {
  const ev = genEvidence()
  const v = evaluateEvidenceValidity(ev, currentOk({ modelFingerprint: OTHER_FP }))
  assert.equal(typeof ev.evidenceId, 'string')
  assert.ok(v.invalidatedBy.length > 0)
  assert.match(v.note, /失效|重新/)
})

test('证据失效：多份证据组合按 LEVEL_RANK 取最高，与顺序无关', () => {
  const strong = genEvidence()
  const weak = genEvidence({ validationLevel: VALIDATION_LEVEL.STATIC_ANALYZED })
  const cur = currentOk()
  const a = strongestValidEvidence([strong, weak], cur, 'generation')
  const b = strongestValidEvidence([weak, strong], cur, 'generation')
  assert.equal(a.evidence.evidenceId, strong.evidenceId)
  assert.equal(b.evidence.evidenceId, strong.evidenceId)
})

test('证据失效：失效证据不参与 strongest 提升', () => {
  const ev = genEvidence()
  const cur = currentOk({ modelFingerprint: OTHER_FP })
  assert.equal(strongestValidEvidence([ev], cur, 'generation'), null)
})

test('证据失效：report_only 永不参与提升', () => {
  const ev = genEvidence({ integrity: EVIDENCE_INTEGRITY.REPORT_ONLY })
  assert.equal(strongestValidEvidence([ev], currentOk(), 'generation'), null)
})

// ─────────────────────────────── 回归 ───────────────────────────────
test('回归：内部源白名单覆盖可信内部源集合', () => {
  for (const s of TRUSTED_INTERNAL_SOURCES) {
    assert.equal(typeof s, 'string')
    assert.ok(Object.values(EVIDENCE_SOURCE).includes(s))
  }
})

test('回归：matchCandidates 只做候选发现，不输出兼容/验证字段', () => {
  const r = matchCandidates(['clip_l.safetensors', 't5xxl.safetensors'], ['clip_l', 'sdxl'])
  assert.equal(r, 'clip_l.safetensors')
  assert.equal(typeof r, 'string')
})

test('回归：Analyzer 输出 analysisMetadata.version 仍为 2', () => {
  const result = analyzeModelCompatibility(
    { name: 'x.safetensors', architecture: 'unknown', confidence: { level: 'low' } },
    { status: 'ready', connected: true, models: {} }, {},
  )
  assert.equal(result.analysisMetadata.version, 2)
})
