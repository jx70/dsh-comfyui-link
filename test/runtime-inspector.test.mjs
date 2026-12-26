/**
 * test/runtime-inspector.test.mjs —— 第四阶段 RuntimeInspector
 *   节点定义规范化 / 模型列表采集 / 节点兼容性 / 缓存 / 架构边界
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  inspectRuntime,
  inspectNodeCompatibility,
  runtimeToEvidence,
  createRuntimeInspector,
} from '../lib/model-engine/runtime-inspector.mjs'
import {
  normalizeInputSpec,
  normalizeNodeDefinition,
  normalizeObjectInfo,
  normalizeModelList,
} from '../lib/model-engine/runtime-normalizer.mjs'
import { createRuntimeCache, snapshotFingerprint, CACHE_CONFIG } from '../lib/model-engine/runtime-cache.mjs'
import {
  RUNTIME_STATUS, FETCH_STATUS, NODE_STATUS, CACHE_STATE,
} from '../lib/model-engine/runtime-types.mjs'
import { detectModel } from '../lib/model-engine/model-detector.mjs'
import { ARCHITECTURE } from '../lib/model-engine/model-types.mjs'

/** 造一个 fake client。 */
function fakeClient(overrides = {}) {
  return {
    baseUrl: 'http://fake:8188',
    objectInfo: overrides.objectInfo ?? (async () => ({
      CLIPLoader: {
        input: {
          required: {
            clip_name: ['STRING', {}],
            type: [['stable_diffusion', 'sdxl', 'flux', 'qwen_image'], { default: 'stable_diffusion' }],
          },
          optional: { device: [['default', 'cpu'], { default: 'default' }] },
        },
        output: ['CLIP'], output_name: ['CLIP'],
        display_name: 'Load CLIP', category: 'loaders', description: 'x'.repeat(500),
      },
      KSampler: {
        input: {
          required: { model: ['MODEL'], seed: ['INT', { default: 0, min: 0, max: 100 }], denoise: ['FLOAT', { default: 1 }] },
          optional: {},
        },
        output: ['LATENT'], output_name: ['LATENT'],
      },
    })),
    systemStats: overrides.systemStats ?? (async () => ({
      system: { comfyui_version: 'v1.2', python_version: '3.11.0', os: 'win' },
      devices: [{ name: 'GPU', vram_total: 8 * 2 ** 30, vram_free: 4 * 2 ** 30 }],
    })),
  }
}

/** 造一个 fake rawFetch：可指定按 folder 返回 / 失败。 */
function fakeFetch(byFolder = {}, { failAll = false } = {}) {
  return async (url) => {
    if (failAll) throw new Error('ECONNREFUSED')
    const m = /\/models\/([^/]+)$/.exec(url)
    const folder = decodeURIComponent(m?.[1] ?? '')
    const out = byFolder[folder]
    if (out === undefined) return { ok: true, status: 200, json: async () => ['a.safetensors'] }
    if (out && out.__fail) return { ok: false, status: out.status ?? 500 }
    return { ok: true, status: 200, json: async () => out }
  }
}

// ── 9.1 节点定义 ────────────────────────────────────────────────────────
test('normalizeInputSpec：保留枚举、默认值、meta，不丢信息', () => {
  const spec = normalizeInputSpec([['stable_diffusion', 'sdxl', 'flux'], { default: 'sdxl', tooltip: '类型' }])
  assert.equal(spec.type, 'enum')
  assert.deepEqual(spec.enumValues, ['stable_diffusion', 'sdxl', 'flux'])
  assert.equal(spec.default, 'sdxl')
  assert.equal(spec.meta.tooltip, '类型')
  assert.equal(spec.rawType, 'enum-array')
  const int = normalizeInputSpec(['INT', { default: 5, min: 0, max: 10 }])
  assert.equal(int.type, 'INT')
  assert.equal(int.meta.min, 0)
  assert.equal(int.meta.max, 10)
  assert.equal(normalizeInputSpec('MODEL').type, 'MODEL')
})

test('normalizeNodeDefinition / normalizeObjectInfo：required/optional/输出/显示名齐全', () => {
  const def = normalizeNodeDefinition('CLIPLoader', {
    input: { required: { clip_name: ['STRING', {}] }, optional: { device: [['cpu'], {}] } },
    output: ['CLIP'], output_name: ['CLIP'], display_name: 'Load CLIP', category: 'loaders', description: 'd',
  })
  assert.equal(def.parsed, true)
  assert.deepEqual(Object.keys(def.required), ['clip_name'])
  assert.deepEqual(Object.keys(def.optional), ['device'])
  assert.deepEqual(def.outputTypes, ['CLIP'])
  assert.equal(def.displayName, 'Load CLIP')
  const whole = normalizeObjectInfo({ CLIPLoader: {}, badNode: 123 })
  assert.deepEqual(whole.available, ['CLIPLoader'])
  assert.deepEqual(whole.unknownStructures, ['badNode'])
  assert.ok(whole.warnings.some((w) => /无法识别/.test(w)))
})

test('normalizeObjectInfo：空对象 / 非对象都给 warning，不伪造节点', () => {
  const empty = normalizeObjectInfo({})
  assert.deepEqual(empty.available, [])
  assert.ok(empty.warnings.some((w) => /空对象/.test(w)))
  const bad = normalizeObjectInfo(null)
  assert.deepEqual(bad.available, [])
  assert.ok(bad.warnings.some((w) => /顶层不是对象/.test(w)))
})

// ── 9.2 模型列表 ────────────────────────────────────────────────────────
test('normalizeModelList：区分成功空列表、成功有值、失败、不支持', () => {
  assert.equal(normalizeModelList({ ok: true, list: [] }).status, FETCH_STATUS.EMPTY)
  assert.equal(normalizeModelList({ ok: true, list: ['a.safetensors'] }).status, FETCH_STATUS.OK)
  assert.equal(normalizeModelList({ ok: false, error: 'timeout' }).status, FETCH_STATUS.FAILED)
  assert.equal(normalizeModelList({ ok: false, error: 'HTTP 404', status: 404 }).status, FETCH_STATUS.UNSUPPORTED)
  const dup = normalizeModelList({ ok: true, list: ['a', 'a', 'b'] })
  assert.deepEqual(dup.files, ['a', 'b'])
  assert.deepEqual(dup.duplicates, ['a'])
})

test('inspectRuntime：各目录正常 + 空目录 + 部分失败，不把失败伪装为空', async () => {
  const snap = await inspectRuntime({
    client: fakeClient(),
    rawFetch: fakeFetch({ loras: [], text_encoders: { __fail: true, status: 500 } }),
    baseUrl: 'http://fake:8188',
  })
  assert.equal(snap.status, RUNTIME_STATUS.PARTIAL)
  assert.equal(snap.models.diffusionModels.status, FETCH_STATUS.OK)
  assert.equal(snap.models.loras.status, FETCH_STATUS.EMPTY)
  assert.equal(snap.models.textEncoders.status, FETCH_STATUS.FAILED)
  assert.ok(snap.warnings.some((w) => /text_encoders 采集失败.*不代表目录为空/.test(w)))
  assert.equal(snap.nodes.definitions.CLIPLoader.required.type.default, 'stable_diffusion')
})

test('inspectRuntime：全部失败 → unavailable；系统可达但无版本 → version=null', async () => {
  // 场景一：节点、系统、模型全部失败 → unavailable
  const offline = fakeClient({
    objectInfo: async () => { throw new Error('offline') },
    systemStats: async () => { throw new Error('offline') },
  })
  const snap = await inspectRuntime({ client: offline, rawFetch: fakeFetch({}, { failAll: true }), baseUrl: 'http://fake:8188' })
  assert.equal(snap.status, RUNTIME_STATUS.UNAVAILABLE)
  assert.equal(snap.runtime.version, null)
  assert.ok(snap.errors.some((e) => /不可用/.test(e)))
  assert.deepEqual(snap.nodes.available, [])

  // 场景二：系统可达但没有版本信息 → version=null + warning，不编造
  const noVersion = fakeClient({
    systemStats: async () => ({ system: {}, devices: [] }),
  })
  const snap2 = await inspectRuntime({ client: noVersion, rawFetch: fakeFetch(), baseUrl: 'http://fake:8188' })
  assert.equal(snap2.runtime.version, null)
  assert.equal(snap2.runtime.connected, true)
  assert.ok(snap2.warnings.some((w) => /未提供版本信息/.test(w)))
})

// ── 9.3 节点兼容性 ──────────────────────────────────────────────────────
test('inspectNodeCompatibility：节点存在 + 枚举合法 + required 齐全 → compatible', async () => {
  const snap = await inspectRuntime({ client: fakeClient(), rawFetch: fakeFetch(), baseUrl: 'http://fake:8188' })
  const wf = { 1: { class_type: 'KSampler', inputs: { model: ['2', 0], seed: 42, denoise: 0.8 } } }
  const r = inspectNodeCompatibility(wf, snap)
  assert.equal(r.results[0].status, NODE_STATUS.COMPATIBLE)
  assert.equal(r.summary.compatible, 1)
})

test('inspectNodeCompatibility：枚举非法 / required 缺失 / 类型不匹配 → incompatible', async () => {
  const snap = await inspectRuntime({ client: fakeClient(), rawFetch: fakeFetch(), baseUrl: 'http://fake:8188' })
  const wf = {
    1: { class_type: 'CLIPLoader', inputs: { clip_name: 'a', type: 'bogus-enum' } }, // 枚举非法 + 非字符串 clip_name? 用字符串
    2: { class_type: 'KSampler', inputs: { seed: 'not-int' } }, // required 缺 model/denoise + seed 类型错
  }
  const r = inspectNodeCompatibility(wf, snap)
  const c1 = r.results.find((x) => x.classType === 'CLIPLoader')
  const c2 = r.results.find((x) => x.classType === 'KSampler')
  assert.equal(c1.status, NODE_STATUS.INCOMPATIBLE)
  assert.ok(c1.issues.some((i) => i.code === 'ENUM_MISMATCH'))
  assert.equal(c2.status, NODE_STATUS.INCOMPATIBLE)
  assert.ok(c2.issues.some((i) => i.code === 'MISSING_REQUIRED'))
  assert.ok(c2.issues.some((i) => i.code === 'TYPE_MISMATCH'))
})

test('inspectNodeCompatibility：节点定义缺失 → unknown（不直接判不兼容）', async () => {
  const snap = await inspectRuntime({ client: fakeClient(), rawFetch: fakeFetch(), baseUrl: 'http://fake:8188' })
  const wf = { 9: { class_type: 'TotallyCustomNode', inputs: { x: 1 } } }
  const r = inspectNodeCompatibility(wf, snap)
  assert.equal(r.results[0].status, NODE_STATUS.UNKNOWN)
  assert.ok(r.results[0].issues.some((i) => i.code === 'NODE_DEFINITION_UNAVAILABLE'))
})

// ── 9.4 缓存 ────────────────────────────────────────────────────────────
test('createRuntimeCache：首次采集 / TTL 命中 / 过期 / 主动失效', async () => {
  let now = 1000
  const cache = createRuntimeCache({ ttlMs: 1000, now: () => now })
  let calls = 0
  const loader = async () => ({ status: RUNTIME_STATUS.READY, nodes: { available: ['A'] }, models: { diffusionModels: { files: ['m'] } } })
  const wrap = () => cache.getOrLoad('http://a', async () => { calls += 1; return loader() })
  await wrap(); assert.equal(calls, 1)
  now += 500; await wrap(); assert.equal(calls, 1, 'TTL 内应命中')
  now += 600; await wrap(); assert.equal(calls, 2, 'TTL 过期应重采')
  assert.equal(cache.invalidate('http://a'), 1)
  await wrap(); assert.equal(calls, 3, '主动失效应重采')
})

test('createRuntimeCache：endpoint 隔离 / 指纹变化 / 并发复用 / 失败不写缓存', async () => {
  const cache = createRuntimeCache()
  const snapA = { status: 'ready', nodes: { available: ['A'] }, models: { diffusionModels: { files: ['m'] } } }
  await cache.getOrLoad('http://a', async () => snapA)
  await cache.getOrLoad('http://b', async () => ({ ...snapA, nodes: { available: ['B'] } }))
  assert.notEqual(cache.peek('http://a').fingerprint, cache.peek('http://b').fingerprint, '不同 endpoint 各自缓存')

  // 指纹变化 → invalidated
  const changed = cache.get('http://a', snapshotFingerprint({ ...snapA, nodes: { available: ['A', 'NEW'] } }))
  assert.equal(changed.state, CACHE_STATE.INVALIDATED)

  // 并发复用：同一 endpoint 同时两次只调用一次 loader
  const cache2 = createRuntimeCache()
  let loads = 0
  const slow = async () => { loads += 1; await new Promise((r) => setTimeout(r, 20)); return snapA }
  const [a, b] = await Promise.all([cache2.getOrLoad('http://x', slow), cache2.getOrLoad('http://x', slow)])
  assert.equal(loads, 1)
  assert.equal(b.cache.shared, true)

  // 采集失败不写缓存
  const cache3 = createRuntimeCache()
  await assert.rejects(cache3.getOrLoad('http://fail', async () => { throw new Error('boom') }), /boom/)
  assert.equal(cache3.size(), 0)
  // unavailable 快照也不写
  cache3.set('http://u', { status: RUNTIME_STATUS.UNAVAILABLE, nodes: {}, models: {} })
  assert.equal(cache3.size(), 0)
})

test('createRuntimeInspector：getRuntimeSnapshot 复用 / invalidate / refresh / JSON 序列化', async () => {
  let objectCalls = 0
  const client = fakeClient({ objectInfo: async () => { objectCalls += 1; return fakeClient().objectInfo ? (await fakeClient().objectInfo()) : {} } })
  const insp = createRuntimeInspector({ client, rawFetch: fakeFetch(), baseUrl: 'http://fake:8188', ttlMs: 100000 })
  const a = await insp.getRuntimeSnapshot()
  const b = await insp.getRuntimeSnapshot()
  assert.equal(b.cache.hit, true)
  assert.equal(objectCalls, 1)
  insp.invalidateRuntimeCache()
  const c = await insp.getRuntimeSnapshot()
  assert.equal(c.cache.hit, false)
  await insp.refreshRuntimeSnapshot()
  assert.deepEqual(JSON.parse(JSON.stringify(c)), c)
})

// ── 9.5 架构边界 ────────────────────────────────────────────────────────
test('架构边界：节点/模型存在不确认架构；runtimeToEvidence 全 architecture=null', async () => {
  const client = fakeClient({
    objectInfo: async () => ({
      AnimaLLLiteApply: { input: { required: {}, optional: {} }, output: ['MODEL'] },
      CLIPLoader: { input: { required: { clip_name: ['STRING', {}], type: [['qwen_image'], {}] }, optional: {} }, output: ['CLIP'] },
    }),
  })
  const snap = await inspectRuntime({ client, rawFetch: fakeFetch({ qwen_image: ['fake_qwen3vl_te.safetensors'] }), baseUrl: 'http://fake:8188' })
  assert.ok(snap.nodes.available.includes('AnimaLLLiteApply'))
  assert.ok(snap.models.diffusionModels.files.length > 0 || snap.models.loras.files.length > 0)
  const ev = runtimeToEvidence(snap)
  assert.ok(ev.length > 0)
  assert.ok(ev.every((e) => e.architecture === null), '运行时证据绝不携带架构结论')
  assert.ok(ev.every((e) => JSON.stringify(e) !== undefined))
})

test('架构边界：qwen_image 编码器 / AnimaLLLiteApply 节点存在不改变 ModelDetector 结果', async () => {
  const snap = await inspectRuntime({ client: fakeClient(), rawFetch: fakeFetch({ text_encoders: ['fake_qwen3vl_te.safetensors'] }), baseUrl: 'http://fake:8188' })
  const evidence = runtimeToEvidence(snap)
  // 只把运行时证据作上下文注入，不改 architecture
  const d = detectModel('totally-random.safetensors', {
    capabilityLabels: [],
    comfyuiRuntime: { nodes: snap.nodes.available, models: snap.models.diffusionModels.files, available: true },
  })
  assert.equal(d.architecture, ARCHITECTURE.UNKNOWN)
  assert.equal(d.dependencies.textEncoder, null)
  assert.equal(d.requirements.vae, null)
  assert.ok(evidence.every((e) => e.architecture === null))
})
