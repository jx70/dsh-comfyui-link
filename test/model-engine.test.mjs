/**
 * test/model-engine.test.mjs —— 第二阶段：统一模型数据结构与 ModelDetector 基础设施
 *
 * 覆盖：
 *  1. 正常识别已有架构（flux/sd3/sdxl/sd15/hunyuan/cascade）
 *  2. anima 文件名识别
 *  3. krea 文件名识别
 *  4. pony 文件名识别
 *  5. realistic-vision 文件名识别
 *  6. sd_3 命名形式识别
 *  7. 未知模型
 *  8. 多证据冲突
 *  9. 缺失字段
 * 10. JSON 无损序列化
 * 11. 非法输入拒绝 / 清洗
 * 另含：能力标签不反推架构、强证据优先、detectModelResult 精简接口、旧接口兼容基线。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ARCHITECTURE,
  CAPABILITY,
  CONFIDENCE_LEVEL,
  DETECTION_STATUS,
  EVIDENCE_SOURCE,
  EVIDENCE_STRENGTH,
  KNOWN_ARCHITECTURES,
  confidenceScore,
  isKnownArchitecture,
} from '../lib/model-engine/model-types.mjs'
import {
  createModelDescriptor,
  sanitizeValue,
  toJSON,
  validateModelDescriptor,
} from '../lib/model-engine/model-descriptor.mjs'
import {
  classifyFilename,
  detectModel,
  detectModelResult,
} from '../lib/model-engine/model-detector.mjs'
// 旧接口兼容基线：本阶段绝不改变其行为
import { inferModelFamily } from '../lib/comfy.mjs'
import { labelModel } from '../lib/capabilities.mjs'

// ── 1. 正常识别已有架构 ────────────────────────────────────────────────
test('detectModel 正常识别已有架构（flux/sd3/sdxl/sd15/hunyuan/cascade）', () => {
  const cases = [
    ['flux1-dev.safetensors', ARCHITECTURE.FLUX],
    ['sd3.5_large.safetensors', ARCHITECTURE.SD3],
    ['Illustrious-XL-v2.0.safetensors', ARCHITECTURE.SDXL],
    ['v1-5-pruned-emaonly.safetensors', ARCHITECTURE.SD15],
    ['hunyuan_video_t2v.safetensors', ARCHITECTURE.HUNYUAN],
    ['stable_cascade_b.safetensors', ARCHITECTURE.CASCADE],
  ]
  for (const [file, arch] of cases) {
    const d = detectModel(file)
    assert.equal(d.architecture, arch, `${file} 应识别为 ${arch}`)
    assert.equal(d.filename, file)
    assert.ok(d.evidence.length > 0)
    assert.equal(d.evidence[0].source, EVIDENCE_SOURCE.FILENAME)
  }
  assert.equal(KNOWN_ARCHITECTURES.length, 8)
  assert.equal(isKnownArchitecture('anima'), true)
  assert.equal(isKnownArchitecture('unknown'), false)
})

// ── 2. anima 文件名识别 ────────────────────────────────────────────────
test('anima 文件名识别为 anima 架构，且不与 sd15/sdxl 混淆', () => {
  const d = detectModel('anima-base-v1.0.safetensors')
  assert.equal(d.architecture, ARCHITECTURE.ANIMA)
  assert.equal(d.confidence.level, CONFIDENCE_LEVEL.MEDIUM)
  assert.equal(d.compatibility.status, DETECTION_STATUS.NEEDS_CONFIRMATION)
  assert.ok(d.evidence.some((e) => e.architecture === ARCHITECTURE.ANIMA))
  // PHASE 9：架构判断已统一。inferModelFamily 内部委托新引擎，
  // 不再维护第二套正则表 —— 否则 comfy_models 显示 anima、comfy_run 判 unknown。
  assert.equal(inferModelFamily('anima-base-v1.0.safetensors'), ARCHITECTURE.ANIMA)
  assert.ok(labelModel('anima-base-v1.0.safetensors').some((l) => l.includes('文生图')))
})

// ── 3. krea 文件名识别 ─────────────────────────────────────────────────
test('krea 文件名识别为 krea 架构（独立于 anima）', () => {
  const d = detectModel('Krea2-Turbo-fp8_v10.safetensors')
  assert.equal(d.architecture, ARCHITECTURE.KREA)
  assert.notEqual(d.architecture, ARCHITECTURE.ANIMA)
  assert.ok(d.evidence.some((e) => e.architecture === ARCHITECTURE.KREA))
  // PHASE 9：同一条统一来源。注意 model-manager 的 familyConfidence 是另一套
  // 独立的 confidence 基线（仍钉死 low），两者不冲突。
  assert.equal(inferModelFamily('Krea2-Turbo-fp8_v10.safetensors'), ARCHITECTURE.KREA)
})

// ── 4. pony 文件名识别 ─────────────────────────────────────────────────
test('pony 文件名识别为 sdxl 系（修复旧口径：confidence 认 high 但 family 认不出）', () => {
  const d = detectModel('pony-diffusion-v1.safetensors')
  assert.equal(d.architecture, ARCHITECTURE.SDXL)
  assert.equal(d.confidence.level, CONFIDENCE_LEVEL.MEDIUM)
  // PHASE 9：pony 在统一规则表里命中 sdxl，旧接口跟着改口径。
  assert.equal(inferModelFamily('pony-diffusion-v1.safetensors'), ARCHITECTURE.SDXL)
})

// ── 5. realistic-vision 文件名识别 ─────────────────────────────────────
test('realistic-vision 无 xl 后缀时作为弱候选，置信度低并给出 warning', () => {
  const d = detectModel('realistic-vision-v51.safetensors')
  assert.equal(d.architecture, ARCHITECTURE.SDXL)
  assert.equal(d.confidence.level, CONFIDENCE_LEVEL.LOW)
  assert.ok(d.compatibility.warnings.some((w) => /弱特征|置信度低/.test(w)))
  // 带 xl 的是强候选
  const strong = detectModel('realistic-vision-xl-v10.safetensors')
  assert.equal(strong.architecture, ARCHITECTURE.SDXL)
  assert.equal(strong.confidence.level, CONFIDENCE_LEVEL.MEDIUM)
})

// ── 6. sd_3 命名形式识别 ───────────────────────────────────────────────
test('sd_3 / sd3 / sd3.5 多种命名形式识别为 sd3', () => {
  for (const f of ['sd_3_medium.safetensors', 'sd3_medium.safetensors', 'sd3.5_large.safetensors']) {
    assert.equal(detectModel(f).architecture, ARCHITECTURE.SD3, `${f} 应为 sd3`)
  }
  assert.equal(confidenceScore(CONFIDENCE_LEVEL.HIGH), 0.9)
  assert.equal(confidenceScore('bogus'), null)
})

// ── 7. 未知模型 ────────────────────────────────────────────────────────
test('未知模型保留 unknown，绝不自动映射为 sd15/sdxl/stable_diffusion', () => {
  for (const f of ['totally-random.safetensors', 'model.safetensors', '']) {
    const d = detectModel(f)
    assert.equal(d.architecture, ARCHITECTURE.UNKNOWN, `${f} 应为 unknown`)
    assert.equal(d.confidence.level, CONFIDENCE_LEVEL.LOW)
    assert.equal(d.compatibility.status, DETECTION_STATUS.UNKNOWN)
    assert.notEqual(d.architecture, ARCHITECTURE.SD15)
    assert.notEqual(d.architecture, ARCHITECTURE.SDXL)
  }
})

// ── 8. 多证据冲突 ──────────────────────────────────────────────────────
test('多证据冲突：强证据之间冲突保留 unknown，强证据与文件名冲突降级', () => {
  // 强证据之间冲突 → unknown + needs_confirmation
  const c1 = detectModel('any.safetensors', {
    userArchitecture: 'flux',
    metadataArchitecture: 'sd3',
  })
  assert.equal(c1.architecture, ARCHITECTURE.UNKNOWN)
  assert.equal(c1.compatibility.status, DETECTION_STATUS.NEEDS_CONFIRMATION)
  assert.ok(c1.compatibility.warnings.some((w) => /强证据之间架构冲突/.test(w)))

  // 强证据与文件名冲突 → 以强证据为准，但降级 + 记录 conflict 证据
  const c2 = detectModel('anima-base-v1.0.safetensors', { comfyuiArchitecture: 'flux' })
  assert.equal(c2.architecture, ARCHITECTURE.FLUX)
  assert.equal(c2.confidence.level, CONFIDENCE_LEVEL.MEDIUM)
  assert.equal(c2.compatibility.status, DETECTION_STATUS.NEEDS_CONFIRMATION)
  assert.ok(c2.evidence.some((e) => e.source === EVIDENCE_SOURCE.COMFYUI && e.architecture === ARCHITECTURE.FLUX))
  assert.ok(c2.compatibility.warnings.some((w) => /架构证据冲突/.test(w)))
  assert.ok(c2.evidence.some((e) => e.source === EVIDENCE_SOURCE.LEGACY_FAMILY && e.architecture === ARCHITECTURE.ANIMA))
})

test('能力标签不反推架构；多文件名架构命中保留冲突', () => {
  const d = detectModel('random-model.safetensors', { capabilityLabels: ['文生图', 'txt2img'] })
  assert.equal(d.architecture, ARCHITECTURE.UNKNOWN)
  assert.ok(d.capabilities.includes(CAPABILITY.TXT2IMG))
  assert.ok(d.evidence.some((e) => e.source === EVIDENCE_SOURCE.CAPABILITY_LABEL && e.architecture === null))

  // 一个文件名同时含 anima 和 sdxl 特征 → 冲突 → unknown
  const conflict = classifyFilename('anima-sdxl-hybrid.safetensors')
  assert.equal(conflict.conflict, true)
  assert.equal(conflict.architecture, ARCHITECTURE.UNKNOWN)
  assert.ok(conflict.warnings.some((w) => /多个架构特征/.test(w)))
})

// ── 9. 缺失字段 ────────────────────────────────────────────────────────
test('缺失字段：createModelDescriptor 全默认安全，结构完整', () => {
  const d = createModelDescriptor()
  const check = validateModelDescriptor(d)
  assert.equal(check.ok, true, check.errors.join('；'))
  assert.equal(d.architecture, ARCHITECTURE.UNKNOWN)
  assert.equal(d.id, 'unknown')
  assert.equal(d.name, 'unknown')
  assert.equal(d.filename, '')
  assert.equal(d.confidence.level, 'low')
  assert.deepEqual(d.capabilities, [])
  // 第六阶段：ControlNet / CLIP Vision 升为规范化标准字段，默认 null（兼容旧三字段读取）
  assert.deepEqual(d.requirements, { textEncoder: null, vae: null, controlnet: null, clipVision: null, nodes: [] })
  assert.deepEqual(d.dependencies, { textEncoder: null, vae: null, loras: [], controlnet: null, clipVision: null })
  assert.equal(d.compatibility.status, DETECTION_STATUS.UNKNOWN)
  // 任何字段都不是 undefined
  for (const [k, v] of Object.entries(d)) assert.notEqual(v, undefined, `${k} 不应是 undefined`)
})

test('detectModel 面对空输入与部分环境不抛错', () => {
  const empty = detectModel()
  assert.equal(validateModelDescriptor(empty).ok, true)
  const partial = detectModel({ filename: 'flux-dev.safetensors' }, { availableNodes: ['KSampler'] })
  assert.equal(partial.architecture, ARCHITECTURE.FLUX)
  assert.deepEqual(partial.requirements.nodes, ['KSampler'])
  const byObject = detectModel({ filename: 'anima.safetensors', name: '自定义名' })
  assert.equal(byObject.name, '自定义名')
})

// ── 10. JSON 无损序列化 ────────────────────────────────────────────────
test('JSON 无损序列化：round-trip 完全一致，无 undefined/NaN/循环', () => {
  const d = detectModel('anima-base-v1.0.safetensors', {
    capabilityLabels: ['文生图'],
    availableNodes: ['AnimaLLLiteApply'],
  })
  const json = toJSON(d)
  assert.deepEqual(json, JSON.parse(JSON.stringify(json)))
  assert.equal(json.architecture, ARCHITECTURE.ANIMA)
  assert.equal(typeof json.confidence.score, 'number')
  // 原始 descriptor 也不含 undefined
  assert.equal(Object.values(d).some((v) => v === undefined), false)

  // 循环引用 / NaN / 函数 被清洗
  const cyclic = { filename: 'x.safetensors', requirements: { nodes: [] } }
  cyclic.self = cyclic
  const cleaned = createModelDescriptor({ ...cyclic, confidence: { level: 'high', score: NaN } })
  assert.equal(validateModelDescriptor(cleaned).ok, true)
  assert.deepEqual(toJSON(cleaned), JSON.parse(JSON.stringify(cleaned)))
  // SKIP 是内部 symbol：NaN/Infinity 都被清洗成 SKIP，不会进入 JSON
  assert.equal(typeof sanitizeValue(NaN), 'symbol')
  assert.equal(typeof sanitizeValue(Infinity), 'symbol')
  assert.equal(JSON.stringify(sanitizeValue(NaN)), undefined) // symbol 不可序列化，符合「丢弃」语义
})

// ── 11. 非法输入拒绝 / 清洗 ────────────────────────────────────────────
test('非法输入拒绝与清洗：非对象、原型链关键字、非法枚举', () => {
  // 非对象输入走全默认，不抛
  for (const bad of [null, 42, true, () => {}, Symbol('x')]) {
    const d = createModelDescriptor(bad)
    assert.equal(validateModelDescriptor(d).ok, true)
  }
  // 非法枚举被清洗
  const dirty = createModelDescriptor({
    id: 'x',
    architecture: 'not-a-arch',
    modelType: 'galaxy',
    confidence: { level: 'ULTRA', score: Infinity },
    capabilities: ['txt2img', 'bogus', 123],
    compatibility: { status: 'perfect', warnings: [undefined, NaN, 'ok'] },
    requirements: { nodes: ['__proto__', 'KSampler', null] },
  })
  assert.equal(dirty.architecture, ARCHITECTURE.UNKNOWN)
  assert.equal(dirty.modelType, 'unknown')
  assert.equal(dirty.confidence.level, 'low')
  assert.deepEqual(dirty.capabilities, [CAPABILITY.TXT2IMG])
  assert.equal(dirty.compatibility.status, DETECTION_STATUS.UNKNOWN)
  assert.ok(!dirty.requirements.nodes.includes('__proto__'))
  assert.deepEqual(dirty.compatibility.warnings, ['ok'])
  assert.equal(validateModelDescriptor(dirty).ok, true)

  // toJSON 对非法 descriptor 抛错（非 createModelDescriptor 产物）
  assert.throws(() => toJSON({ architecture: 'bogus' }), /ModelDescriptor 非法/)
})

// ── 精简接口与旧接口兼容 ───────────────────────────────────────────────
test('detectModelResult 返回五个必备字段', () => {
  const r = detectModelResult('anima-base-v1.0.safetensors')
  for (const key of ['architecture', 'confidence', 'evidence', 'capabilities', 'warnings']) {
    assert.ok(Object.prototype.hasOwnProperty.call(r, key), `缺字段 ${key}`)
  }
  assert.equal(r.architecture, ARCHITECTURE.ANIMA)
  assert.ok(Array.isArray(r.warnings))
})

test('旧接口行为基线未被本阶段改变', () => {
  assert.equal(inferModelFamily('flux1-dev.safetensors'), 'flux')
  assert.equal(inferModelFamily('Illustrious-XL-v2.0.safetensors'), 'sdxl')
  assert.equal(inferModelFamily('v1-5-pruned-emaonly.safetensors'), 'sd15')
  assert.equal(inferModelFamily('random_name'), 'unknown')
  assert.equal(labelModel('flux1-dev.safetensors').some((l) => l.includes('文生图')), true)
  assert.equal(EVIDENCE_STRENGTH.STRONG, 'strong')
})
