/**
 * test/adapter-registry.test.mjs —— 第六阶段 Adapter Registry
 *   注册 / 重复 / 注销 / 查询 / 未知架构 / 多匹配歧义 / 异常 / 无效 Adapter
 *   + SD15/SDXL 依赖要求与节点要求 + 安全边界
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createAdapterRegistry, isValidAdapter } from '../lib/model-engine/adapter-registry.mjs'
import { createSD15Adapter } from '../lib/model-engine/adapters/sd15-adapter.mjs'
import { createSDXLAdapter } from '../lib/model-engine/adapters/sdxl-adapter.mjs'
import { BaseAdapter, jsonSafe } from '../lib/model-engine/adapters/base-adapter.mjs'
import { ARCHITECTURE } from '../lib/model-engine/model-types.mjs'
import { ADAPTER_STATUS } from '../lib/model-engine/adapter-types.mjs'

const defaultRegistry = () => createAdapterRegistry({ adapters: [createSD15Adapter(), createSDXLAdapter()] })

// ── Registry 基础 ───────────────────────────────────────────────────────
test('正常注册：list 返回安全摘要（不含函数），get 可取回实例', () => {
  const reg = defaultRegistry()
  const list = reg.list()
  assert.deepEqual(list.map((a) => a.id), ['sd15', 'sdxl'])
  assert.ok(list.every((a) => typeof a.architecture === 'string'))
  assert.equal(typeof list[0].detectApplicability, 'undefined', '摘要不含方法')
  assert.ok(reg.get('sdxl'))
  assert.equal(reg.get('missing'), null)
})

test('重复注册：被拒绝，不覆盖既有 Adapter', () => {
  const reg = createAdapterRegistry()
  assert.equal(reg.register(createSDXLAdapter()).ok, true)
  const dup = reg.register(createSD15Adapter()) // 不同实例但 id 若重复才拒绝；这里 id=sd15 不重复
  assert.equal(dup.ok, true)
  const dup2 = reg.register(createSDXLAdapter()) // id=sdxl 重复
  assert.equal(dup2.ok, false)
  assert.ok(/重复/.test(dup2.reason))
  assert.equal(reg.get('sdxl').name, 'SDXL 架构适配器', '既有注册未被覆盖')
})

test('注销：unregister 生效，重复注销返回 ok:false', () => {
  const reg = defaultRegistry()
  assert.equal(reg.unregister('sd15').ok, true)
  assert.equal(reg.get('sd15'), null)
  assert.equal(reg.unregister('sd15').ok, false)
})

test('查询：findByArchitecture 按架构过滤', () => {
  const reg = defaultRegistry()
  assert.equal(reg.findByArchitecture(ARCHITECTURE.SDXL).length, 1)
  assert.equal(reg.findByArchitecture(ARCHITECTURE.SDXL)[0].id, 'sdxl')
  assert.equal(reg.findByArchitecture(ARCHITECTURE.ANIMA).length, 0)
})

// ── resolve 判定 ────────────────────────────────────────────────────────
test('resolve：架构匹配 → ready，返回带方法的 adapter 实例', () => {
  const reg = defaultRegistry()
  const r = reg.resolve({ architecture: ARCHITECTURE.SDXL, confidence: { level: 'high' } })
  assert.equal(r.status, ADAPTER_STATUS.READY)
  assert.equal(r.adapterId, 'sdxl')
  assert.equal(typeof r.adapter.resolveRequirements, 'function', 'adapter 实例方法可用')
  assert.equal(r.needsConfirmation, false)
})

test('resolve：低置信度 → needs_confirmation', () => {
  const reg = defaultRegistry()
  const r = reg.resolve({ architecture: ARCHITECTURE.SD15, confidence: { level: 'low' } })
  assert.equal(r.status, ADAPTER_STATUS.NEEDS_CONFIRMATION)
  assert.equal(r.needsConfirmation, true)
})

test('resolve：未知架构 → unsupported_adapter（不等于模型不支持）', () => {
  const reg = defaultRegistry()
  for (const arch of [ARCHITECTURE.ANIMA, ARCHITECTURE.FLUX, ARCHITECTURE.SD3, 'unknown', 'qwen_image']) {
    const r = reg.resolve({ architecture: arch, confidence: { level: 'high' } })
    assert.equal(r.status, ADAPTER_STATUS.UNSUPPORTED_ADAPTER)
    assert.equal(r.adapter, null)
    assert.ok(/不代表模型本身不支持/.test(r.reason))
  }
})

test('resolve：多个 Adapter 同时匹配 → needs_confirmation + 歧义，不选第一个', () => {
  const reg = createAdapterRegistry({
    adapters: [
      createSDXLAdapter(),
      // 第二个同样服务 sdxl 的适配器（不同 id）
      new BaseAdapter({
        id: 'sdxl-alt', name: 'SDXL 备选', architecture: ARCHITECTURE.SDXL,
      }),
    ],
  })
  const r = reg.resolve({ architecture: ARCHITECTURE.SDXL, confidence: { level: 'high' } })
  assert.equal(r.status, ADAPTER_STATUS.NEEDS_CONFIRMATION)
  assert.equal(r.adapter, null, '歧义时不返回任何 adapter')
  assert.equal(r.adapterId, null)
  assert.equal(r.candidates.length, 2)
  assert.equal(r.needsConfirmation, true)
})

test('resolve：Adapter 运行异常被隔离，不崩溃', () => {
  const broken = new BaseAdapter({ id: 'broken', architecture: ARCHITECTURE.SD15 })
  broken.detectApplicability = () => { throw new Error('boom') }
  const reg = createAdapterRegistry({ adapters: [broken] })
  const r = reg.resolve({ architecture: ARCHITECTURE.SD15 })
  assert.equal(r.status, ADAPTER_STATUS.UNSUPPORTED_ADAPTER)
  assert.equal(r.errors.length, 1)
  assert.ok(/boom/.test(r.errors[0].message))
})

test('isValidAdapter：无效 Adapter 被识别', () => {
  assert.equal(isValidAdapter(null).ok, false)
  assert.equal(isValidAdapter({ id: '', architecture: 'x' }).ok, false)
  assert.equal(isValidAdapter({ id: 'x', architecture: 'y' }).ok, false, '缺方法')
  assert.equal(isValidAdapter(createSDXLAdapter()).ok, true)
  const reg = createAdapterRegistry()
  const r = reg.register({ id: 'bad', architecture: 'x' })
  assert.equal(r.ok, false)
  assert.ok(/无效 Adapter/.test(r.reason))
})

// ── 第一批 Adapter：SD15 / SDXL ────────────────────────────────────────
test('SD15/SDXL：证据充分的架构识别（high 置信 → ready）', () => {
  const reg = defaultRegistry()
  for (const arch of [ARCHITECTURE.SD15, ARCHITECTURE.SDXL]) {
    const r = reg.resolve({ architecture: arch, confidence: { level: 'high' } })
    assert.equal(r.status, ADAPTER_STATUS.READY)
    assert.ok(r.evidence.some((e) => e.source === 'model_descriptor'))
  }
})

test('依赖要求生成：三件套需要 TE+VAE；整合包不生成外部 TE/VAE', () => {
  for (const adapter of [createSD15Adapter(), createSDXLAdapter()]) {
    const unet = adapter.resolveRequirements({ architecture: adapter.architecture, modelType: 'diffusion_model' })
    assert.deepEqual(unet.dependencies.map((d) => d.role), ['text_encoder', 'vae'])
    assert.ok(unet.dependencies.every((d) => d.required === true && d.status === 'unknown'))
    const ckpt = adapter.resolveRequirements({ architecture: adapter.architecture, modelType: 'checkpoint' })
    assert.deepEqual(ckpt.dependencies, [], '整合包不带外部依赖')
  }
})

test('节点要求：整合包用 CheckpointLoaderSimple；三件套用 UNETLoader/CLIPLoader/VAELoader', () => {
  const sdxl = createSDXLAdapter()
  const ckpt = sdxl.inspectWorkflowRequirements({ modelType: 'checkpoint' })
  assert.deepEqual(ckpt.nodesByRole.loaders, ['CheckpointLoaderSimple'])
  const unet = sdxl.inspectWorkflowRequirements({ modelType: 'diffusion_model' })
  assert.deepEqual(unet.nodesByRole.loaders, ['UNETLoader', 'CLIPLoader', 'VAELoader'])
  assert.ok(unet.nodesByRole.common.includes('KSampler'))
})

test('依赖候选与节点错误保留 unknown，不擅自判兼容', () => {
  const req = createSDXLAdapter().resolveRequirements({ architecture: ARCHITECTURE.SDXL, modelType: 'diffusion_model' })
  assert.ok(req.dependencies.every((d) => d.note && /不自动选第一个|不自动绑/.test(d.note)))
  // base adapter 默认不判依赖/节点
  const base = new BaseAdapter({ id: 'b', architecture: ARCHITECTURE.SD15 })
  assert.equal(base.inspectDependencies().status, ADAPTER_STATUS.UNKNOWN)
  assert.deepEqual(base.inspectWorkflowRequirements().nodes, [])
})

// ── 安全边界 ───────────────────────────────────────────────────────────
test('安全：输入不被修改，输出可 JSON 序列化，无 undefined/函数/原型污染', () => {
  const reg = defaultRegistry()
  const model = { architecture: ARCHITECTURE.SDXL, confidence: { level: 'high' } }
  const before = JSON.stringify(model)
  const r = reg.resolve(model)
  assert.equal(JSON.stringify(model), before, '不修改输入')
  const serializable = jsonSafe({ status: r.status, adapterId: r.adapterId, reason: r.reason, evidence: r.evidence })
  assert.deepEqual(serializable, JSON.parse(JSON.stringify(serializable)))
  // 原型污染键不会进输出
  const dirty = new BaseAdapter({ id: '__proto__', architecture: ARCHITECTURE.SD15 })
  const out = jsonSafe(dirty.resolveRequirements({ requirements: { __proto__: { x: 1 } } }))
  assert.deepEqual(out, JSON.parse(JSON.stringify(out)))
})
