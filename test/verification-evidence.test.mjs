/**
 * test/verification-evidence.test.mjs —— 验证证据数据模型测试（PHASE14）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EVIDENCE_TYPE,
  EVIDENCE_SOURCE,
  EVIDENCE_INTEGRITY,
  createVerificationEvidence,
  validateVerificationEvidence,
  sanitizeEvidence,
} from '../lib/model-engine/verification-evidence.mjs'

test('EVIDENCE_TYPE 四个 scope 值冻结', () => {
  assert.deepEqual(
    Object.values(EVIDENCE_TYPE).sort(),
    ['dependency', 'generation', 'model', 'workflow'],
  )
})

test('EVIDENCE_SOURCE 七个来源按可信度分级，含 historical_report', () => {
  assert.ok(Object.values(EVIDENCE_SOURCE).includes('comfyui_execution'))
  assert.ok(Object.values(EVIDENCE_SOURCE).includes('filesystem'))
  assert.ok(Object.values(EVIDENCE_SOURCE).includes('historical_report'))
})

test('createVerificationEvidence 生成稳定 evidenceId（内容指纹派生）', () => {
  const a = createVerificationEvidence({ evidenceType: 'generation', modelFingerprint: 'fpA', result: 'ok' })
  const b = createVerificationEvidence({ evidenceType: 'generation', modelFingerprint: 'fpA', result: 'ok' })
  const c = createVerificationEvidence({ evidenceType: 'generation', modelFingerprint: 'fpB', result: 'ok' })
  assert.equal(a.evidenceId, b.evidenceId)
  assert.notEqual(a.evidenceId, c.evidenceId)
})

test('createVerificationEvidence 默认 integrity=report_only、source=historical_report', () => {
  const d = createVerificationEvidence({})
  assert.equal(d.integrity, 'report_only')
  assert.equal(d.evidenceSource, 'historical_report')
  assert.equal(d.evidenceType, 'model')
})

test('非法枚举值回退到保守默认', () => {
  const d = createVerificationEvidence({ evidenceType: 'bogus', integrity: 'bogus', evidenceSource: 'bogus' })
  assert.equal(d.evidenceType, 'model')
  assert.equal(d.integrity, 'report_only')
  assert.equal(d.evidenceSource, 'historical_report')
})

test('validateVerificationEvidence 通过合法记录', () => {
  const d = createVerificationEvidence({
    evidenceType: 'generation',
    integrity: 'complete',
    evidenceSource: 'comfyui_execution',
    modelIdentity: { filename: 'x.safetensors', architecture: 'sdxl', modelType: 'checkpoint' },
    modelFingerprint: 'fp1',
    validationLevel: 'generation_verified',
  })
  const check = validateVerificationEvidence(d)
  assert.deepEqual(check, { ok: true, errors: [] })
})

test('validateVerificationEvidence 报告缺 evidenceId', () => {
  const check = validateVerificationEvidence({})
  assert.equal(check.ok, false)
  assert.ok(check.errors.some((e) => /evidenceId/.test(e)))
})

test('依赖证据列表被规范化并过滤非法项', () => {
  const d = createVerificationEvidence({
    dependencyEvidence: [
      { role: 'vae', filename: 'v.safetensors', fingerprint: 'fpV' },
      { role: '' }, // 无 role 被过滤
      'not-an-object', // 非法项被过滤
    ],
  })
  assert.equal(d.dependencyEvidence.length, 1)
  assert.equal(d.dependencyEvidence[0].role, 'vae')
})

test('evidenceScope 明确记录四级 + 尺寸 + 加载路径', () => {
  const d = createVerificationEvidence({
    evidenceScope: {
      model: true, dependency: true, workflow: true, generation: true,
      dimensions: { width: 512, height: 512, batch: 1 },
      loadingPath: 'checkpoint',
    },
  })
  assert.deepEqual(d.evidenceScope.dimensions, { width: 512, height: 512, batch: 1 })
  assert.equal(d.evidenceScope.loadingPath, 'checkpoint')
})

test('sanitizeEvidence 丢弃 undefined/NaN/函数/循环引用', () => {
  const a = {}
  a.self = a
  const out = sanitizeEvidence({ x: undefined, n: NaN, f: () => {}, cyc: a })
  assert.equal(out.x, undefined)
  assert.equal(out.n, undefined)
  assert.deepEqual(out.cyc, { self: '[Circular]' })
  assert.deepEqual(Object.keys(out), ['cyc'])
})

test('sanitizeEvidence 阻止原型污染键', () => {
  const out = sanitizeEvidence({ ['__proto__']: { evil: 1 }, ['constructor']: 'x', ok: 1 })
  assert.equal(out.ok, 1)
  assert.equal(Object.prototype.evil, undefined)
})

test('evidenceType 决定 JSON 输出不含 undefined/函数', () => {
  const d = createVerificationEvidence({
    evidenceType: 'workflow',
    result: { a: undefined, b: 1 },
  })
  const round = JSON.parse(JSON.stringify(d))
  assert.deepEqual(round.result, { b: 1 })
})

test('validationLevel 缺省为空字符串可校验', () => {
  const d = createVerificationEvidence({ validationLevel: '' })
  assert.equal(d.validationLevel, '')
  assert.equal(validateVerificationEvidence(d).ok, true)
})
