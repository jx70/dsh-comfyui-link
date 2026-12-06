/**
 * test/model-engine-pilot.test.mjs —— 第八阶段 新引擎试点接入
 *   已知架构 / unknown / 弱证据不升级 / 强证据冲突 / 用户声明冲突 /
 *   anima 不绑 qwen / feature flag / 安全降级 / 不回退默认架构 /
 *   静态 ready ≠ generation_verified / 缓存与去重 / 敏感信息不泄漏
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isPilotEnabled, detectArchitectureForDisplay, buildParityRecords,
  architectureTag, ARCHITECTURE_FOLDERS, PILOT_CONFIG, PILOT_ENV_KEY,
  clearDetectionCache, getDetectionCacheStats, DETECTION_CACHE_CONFIG, safeBasename,
  detectArchitectureWithDeclaration,
} from '../lib/model-engine/pilot.mjs'
import { ARCHITECTURE } from '../lib/model-engine/model-types.mjs'
import { labelModel } from '../lib/capabilities.mjs'

// ── 已知架构 ───────────────────────────────────────────────────────────
test('已知架构识别：sdxl / sd15 / flux / hunyuan / cascade / anima / krea', () => {
  const cases = [
    ['Illustrious-XL-v2.0.safetensors', ARCHITECTURE.SDXL],
    ['sd15-unet.safetensors', ARCHITECTURE.SD15],
    ['flux-dev.safetensors', ARCHITECTURE.FLUX],
    ['hunyuan-video.safetensors', ARCHITECTURE.HUNYUAN],
    ['cascade-stage.safetensors', ARCHITECTURE.CASCADE],
    ['anima-base-v1.0.safetensors', ARCHITECTURE.ANIMA],
    ['Krea2-Turbo-fp8_v10.safetensors', ARCHITECTURE.KREA],
  ]
  for (const [name, arch] of cases) {
    const r = detectArchitectureForDisplay(name)
    assert.equal(r.architecture, arch, `${name} 应为 ${arch}`)
    assert.equal(r.unknown, false)
  }
})

// ── unknown 保持 ───────────────────────────────────────────────────────
test('未知架构保持 unknown，绝不回退成 stable_diffusion/sdxl', () => {
  for (const name of ['totally-unknown.safetensors', 'mystery_model_v3.safetensors', '', 'x.bin']) {
    const r = detectArchitectureForDisplay(name)
    assert.equal(r.architecture, ARCHITECTURE.UNKNOWN)
    assert.equal(r.unknown, true)
    assert.notEqual(r.architecture, 'stable_diffusion')
    assert.notEqual(r.architecture, 'sdxl')
  }
})

// ── 弱证据不升级 ───────────────────────────────────────────────────────
test('弱文件名证据不升级为高置信度（纯文件名最高 medium）', () => {
  const r = detectArchitectureForDisplay('Illustrious-XL-v2.0.safetensors')
  assert.equal(r.architecture, ARCHITECTURE.SDXL)
  assert.notEqual(r.confidence.level, 'high', '纯文件名不得给 high')
  assert.equal(r.confidence.level, 'medium')
})

// ── 冲突 ───────────────────────────────────────────────────────────────
test('文件名命中多个架构 → 保留 unknown + 冲突标记', () => {
  const r = detectArchitectureForDisplay('anima-sdxl-hybrid.safetensors')
  assert.equal(r.architecture, ARCHITECTURE.UNKNOWN)
  assert.equal(r.conflict, true, '冲突必须记录，不静默选一个')
})

// ── anima 边界 ─────────────────────────────────────────────────────────
test('anima：不因识别出 anima 就绑定 qwen 编码器或改变架构', () => {
  const r = detectArchitectureForDisplay('anima-base-v1.0.safetensors')
  assert.equal(r.architecture, ARCHITECTURE.ANIMA)
  // pilot 只输出架构，不产出任何依赖/编码器选择
  assert.equal(r.textEncoder, undefined)
  assert.equal(r.vae, undefined)
  assert.equal(r.clipType, undefined)
})

// ── feature flag ────────────────────────────────────────────────────────
test('feature flag：默认开启，DSH_COMFYUI_MODEL_ENGINE=off 关闭，其它值视为开启', () => {
  assert.equal(PILOT_CONFIG.defaultEnabled, true)
  assert.equal(isPilotEnabled({}).enabled, true, '空环境默认开启')
  assert.equal(isPilotEnabled({ [PILOT_ENV_KEY]: 'off' }).enabled, false)
  assert.equal(isPilotEnabled({ [PILOT_ENV_KEY]: 'OFF' }).enabled, false, '大小写不敏感')
  assert.equal(isPilotEnabled({ [PILOT_ENV_KEY]: '0' }).enabled, false)
  assert.equal(isPilotEnabled({ [PILOT_ENV_KEY]: 'false' }).enabled, false)
  assert.equal(isPilotEnabled({ [PILOT_ENV_KEY]: 'on' }).enabled, true)
  assert.equal(isPilotEnabled({ [PILOT_ENV_KEY]: '1' }).enabled, true)
  // 关闭时必须给出可执行理由（可回滚）
  const off = isPilotEnabled({ [PILOT_ENV_KEY]: 'off' })
  assert.ok(/退回旧行为/.test(off.reason))
})

// ── 安全降级 ───────────────────────────────────────────────────────────
test('新引擎异常时安全降级为 unknown，不影响调用方', () => {
  // 用非法输入触发内部异常路径（detectModel 本身很稳，这里验证兜底结构）
  for (const bad of [null, undefined, 42, {}, []]) {
    const r = detectArchitectureForDisplay(bad)
    assert.equal(r.architecture, ARCHITECTURE.UNKNOWN)
    assert.equal(typeof r.confidence.level, 'string')
    assert.deepEqual(r, JSON.parse(JSON.stringify(r)))
  }
})

// ── 不回退默认架构 ─────────────────────────────────────────────────────
test('architectureTag：unknown 明说 unknown，绝不写 stable_diffusion', () => {
  const unknownTag = architectureTag({ unknown: true, architecture: 'unknown' })
  assert.ok(/unknown/.test(unknownTag))
  assert.equal(unknownTag.includes('stable_diffusion'), false)
  const knownTag = architectureTag({ unknown: false, architecture: 'sdxl', confidence: { level: 'medium' } })
  assert.ok(/sdxl/.test(knownTag))
  assert.ok(/中/.test(knownTag))
})

// ── 静态 ready ≠ 生成验证 ──────────────────────────────────────────────
test('试点只产出 static_analyzed，绝不产出 generation_verified', () => {
  const { records } = buildParityRecords(['Illustrious-XL-v2.0.safetensors', 'anima-base-v1.0.safetensors'], labelModel)
  for (const r of records) {
    assert.equal(r.validationLevel, 'static_analyzed')
    assert.notEqual(r.validationLevel, 'generation_verified')
    assert.notEqual(r.validationLevel, 'dependency_verified')
    assert.notEqual(r.validationLevel, 'runtime_verified')
  }
})

// ── 新旧并行对照 ───────────────────────────────────────────────────────
test('新旧结果同时保留，互不覆盖', () => {
  const { records, summary } = buildParityRecords(
    ['Illustrious-XL-v2.0.safetensors', 'anima-base-v1.0.safetensors', 'totally-unknown.safetensors'],
    labelModel,
  )
  assert.equal(summary.total, 3)
  for (const r of records) {
    // 旧结果与新结果字段各自存在
    assert.ok(Array.isArray(r.legacyResult.labels), '旧标签必须保留')
    assert.ok(r.modelDescriptor && typeof r.modelDescriptor.architecture === 'string', '新架构必须保留')
    assert.equal(typeof r.architecture, 'string')
    assert.ok(Array.isArray(r.conflicts))
    assert.equal(typeof r.validationLevel, 'string')
  }
  // anima：旧引擎给「文生图」用途标签，新引擎 unknown？不 —— anima 可识别
  const anima = records.find((r) => r.filename.includes('anima'))
  assert.equal(anima.architecture, ARCHITECTURE.ANIMA)
  assert.deepEqual(anima.legacyResult.labels, ['文生图'], '旧用途标签仍在')
})

test('对照记录不含路径、完整元数据或敏感信息', () => {
  const { records } = buildParityRecords(['C:/secret/path/model.safetensors'], labelModel)
  const text = JSON.stringify(records)
  assert.equal(text.includes('C:/secret'), false, '不得泄漏完整路径')
  assert.equal('/secret/path' in (records[0] ?? {}), false)
  // 只保留必要字段
  const keys = Object.keys(records[0]).sort()
  assert.deepEqual(keys, ['architecture', 'confidence', 'conflicts', 'differReason', 'differs', 'evidenceCount', 'filename', 'legacyResult', 'modelDescriptor', 'validationLevel'])
})

// ── 缓存 / 不重复读文件 ────────────────────────────────────────────────
test('多次查询不重复读取模型文件（只吃文件名，不触 safetensors reader）', () => {
  clearDetectionCache()
  // detectArchitectureForDisplay 是同步纯函数：不返回 Promise、不做 I/O
  const r1 = detectArchitectureForDisplay('Illustrious-XL-v2.0.safetensors', { now: 6000 })
  const r2 = detectArchitectureForDisplay('Illustrious-XL-v2.0.safetensors', { now: 6001 })
  assert.equal(r1 instanceof Promise, false, '必须同步返回，无 I/O')
  assert.deepEqual(r1, r2, '同输入同输出（稳定、可缓存）')
  assert.equal(ARCHITECTURE_FOLDERS.includes('diffusion_models'), true)
  assert.equal(ARCHITECTURE_FOLDERS.includes('checkpoints'), true)
  // TE/VAE/LoRA 不做架构识别（组件不是底模）
  assert.equal(ARCHITECTURE_FOLDERS.includes('text_encoders'), false)
  assert.equal(ARCHITECTURE_FOLDERS.includes('vae'), false)
  assert.equal(ARCHITECTURE_FOLDERS.includes('loras'), false)
})

// ── 缓存命中与失效 ─────────────────────────────────────────────────────
test('缓存命中：同一文件名第二次查询命中缓存，不重复计算', () => {
  clearDetectionCache()
  const before = getDetectionCacheStats()
  const r1 = detectArchitectureForDisplay('Illustrious-XL-v2.0.safetensors', { now: 1000 })
  const mid = getDetectionCacheStats()
  assert.equal(mid.misses, before.misses + 1, '首次是 miss')
  assert.equal(mid.size, 1)
  const r2 = detectArchitectureForDisplay('Illustrious-XL-v2.0.safetensors', { now: 1001 })
  const after = getDetectionCacheStats()
  assert.equal(after.hits, mid.hits + 1, '第二次命中')
  assert.equal(after.size, 1, '缓存条目数不增长')
  assert.deepEqual(r1, r2, '命中结果与计算结果一致')
  assert.equal(r2.architecture, ARCHITECTURE.SDXL)
})

test('缓存失效：TTL 过期后重新计算', () => {
  clearDetectionCache()
  const t0 = 5000
  detectArchitectureForDisplay('anima-base-v1.0.safetensors', { now: t0 })
  const expiredAt = t0 + DETECTION_CACHE_CONFIG.ttlMs + 1
  const before = getDetectionCacheStats()
  const r = detectArchitectureForDisplay('anima-base-v1.0.safetensors', { now: expiredAt })
  const after = getDetectionCacheStats()
  assert.equal(after.expired, before.expired + 1, '必须记为过期失效')
  assert.equal(r.architecture, ARCHITECTURE.ANIMA, '失效后结果仍正确')
  // TTL 内不失效
  clearDetectionCache()
  detectArchitectureForDisplay('anima-base-v1.0.safetensors', { now: t0 })
  const inside = getDetectionCacheStats()
  detectArchitectureForDisplay('anima-base-v1.0.safetensors', { now: t0 + DETECTION_CACHE_CONFIG.ttlMs - 1 })
  assert.equal(getDetectionCacheStats().hits, inside.hits + 1, 'TTL 内仍是命中')
})

test('缓存容量上限：超出 maxEntries 淘汰最旧条目', () => {
  clearDetectionCache()
  const n = DETECTION_CACHE_CONFIG.maxEntries + 5
  for (let i = 0; i < n; i += 1) {
    detectArchitectureForDisplay(`model_${i}.safetensors`, { now: 1000 + i })
  }
  const st = getDetectionCacheStats()
  assert.ok(st.size <= DETECTION_CACHE_CONFIG.maxEntries, `条目数 ${st.size} 不得超过上限`)
  assert.ok(st.evictions >= 5, '必须发生淘汰')
})

test('缓存键用 basename：不同目录的同名文件共用一个条目，且不泄漏目录', () => {
  clearDetectionCache()
  const a = detectArchitectureForDisplay('D:/models/checkpoints/Illustrious-XL-v2.0.safetensors', { now: 2000 })
  const st = getDetectionCacheStats()
  detectArchitectureForDisplay('/other/place/Illustrious-XL-v2.0.safetensors', { now: 2001 })
  assert.equal(getDetectionCacheStats().hits, st.hits + 1, '同名不同目录应命中同一条目')
  assert.equal(a.architecture, ARCHITECTURE.SDXL)
  assert.equal(safeBasename('D:/models/checkpoints/x.safetensors'), 'x.safetensors')
})

test('useCache:false 时不读写缓存（回滚/调试用）', () => {
  clearDetectionCache()
  detectArchitectureForDisplay('flux-dev.safetensors', { now: 3000, useCache: false })
  assert.equal(getDetectionCacheStats().size, 0, '禁用缓存时不得写入')
})

// ── 用户声明架构与文件名冲突 ───────────────────────────────────────────
test('用户声明架构与文件名冲突：保留冲突信息，不静默选一个', () => {
  clearDetectionCache()
  // 文件名说 anima，用户说 flux → 冲突必须被记录
  const c = detectArchitectureWithDeclaration('anima-base-v1.0.safetensors', 'flux')
  assert.equal(c.declaredConflict, true, '声明与文件名指向不同架构必须标冲突')
  assert.equal(c.conflict, true)
  // 声明一致时不误报冲突
  const same = detectArchitectureWithDeclaration('anima-base-v1.0.safetensors', 'anima')
  assert.equal(same.declaredConflict, false)
  assert.equal(same.architecture, ARCHITECTURE.ANIMA)
  // 声明非法 → 退回文件名结果，不编造声明
  const bad = detectArchitectureWithDeclaration('anima-base-v1.0.safetensors', 'not_a_real_arch')
  assert.equal(bad.declaredConflict, false)
  assert.equal(bad.architecture, ARCHITECTURE.ANIMA)
  // 空声明
  const none = detectArchitectureWithDeclaration('anima-base-v1.0.safetensors', '')
  assert.equal(none.declaredConflict, false)
})

test('用户声明架构：声明为 anima 时绝不自动绑定 qwen 编码器/VAE', () => {
  clearDetectionCache()
  const c = detectArchitectureWithDeclaration('anima-base-v1.0.safetensors', 'anima')
  assert.equal(c.textEncoder, undefined)
  assert.equal(c.vae, undefined)
  assert.equal(c.clipType, undefined)
  assert.equal(c.dependencies, undefined)
})

// ── 能力标签不反推架构 ─────────────────────────────────────────────────
test('能力标签（旧 labelModel）不参与架构判定', () => {
  // 'anima' 与 'krea' 在旧 labelModel 里被标「文生图」（用途），
  // 但架构判定完全来自 FILENAME_RULES，不是从标签反推。
  const r = detectArchitectureForDisplay('anima-base-v1.0.safetensors')
  assert.equal(r.architecture, ARCHITECTURE.ANIMA)
  // 一个只含用途词、没有架构词的名字，架构必须 unknown
  const noArch = detectArchitectureForDisplay('my-custom-model.safetensors')
  assert.equal(noArch.architecture, ARCHITECTURE.UNKNOWN)
})

// ── 输入不被修改 ───────────────────────────────────────────────────────
test('buildParityRecords 不修改输入数组', () => {
  const files = ['a.safetensors', 'b.safetensors']
  const before = JSON.stringify(files)
  buildParityRecords(files, labelModel)
  assert.equal(JSON.stringify(files), before)
})

// ── 可序列化 ───────────────────────────────────────────────────────────
test('所有输出可无损 JSON 序列化，无 undefined/NaN/函数', () => {
  const { records, summary } = buildParityRecords(
    ['Illustrious-XL-v2.0.safetensors', 'anima-base-v1.0.safetensors', 'x.safetensors'],
    labelModel,
  )
  assert.deepEqual(records, JSON.parse(JSON.stringify(records)))
  assert.deepEqual(summary, JSON.parse(JSON.stringify(summary)))
  const text = JSON.stringify({ records, summary })
  assert.equal(text.includes('undefined'), false)
  assert.equal(text.includes('NaN'), false)
})

test('非法 labelModel 输入不崩溃', () => {
  for (const bad of [null, 42, () => { throw new Error('boom') }, 'str']) {
    const { records } = buildParityRecords(['a.safetensors'], bad)
    assert.equal(records.length, 1)
    assert.deepEqual(records[0].legacyResult.labels, [])
  }
  const { records: empty } = buildParityRecords(null, labelModel)
  assert.deepEqual(empty, [])
})
