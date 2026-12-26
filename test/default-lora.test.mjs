/**
 * default-lora.test.mjs —— 默认 LoRA（底模匹配 / 文档强度 / 全模式注入 / 存储与路由）
 */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import test from 'node:test'
import { createExec, createFakeCtx } from './helpers/fake-ctx.mjs'
import { buildImg2Img, buildTxt2Img } from '../lib/comfy.mjs'
import {
  DEFAULT_LORA_STRENGTH_FALLBACK,
  defaultLoraKeysForBase,
  injectLorasIntoGraph,
  strengthFromLoraDoc,
} from '../lib/default-lora.mjs'
import { createModelCatalogStore, sanitizeCatalogState } from '../lib/model-catalog.mjs'
const plugin = await import('../index.js')

function boot(config = {}, pluginOptions = {}) {
  const fake = createFakeCtx()
  plugin.apply(fake.ctx, config, pluginOptions)
  return fake
}

function fakeComfy({ loras = [], diffusion_models = ['fake-anima.safetensors'] } = {}) {
  const prompts = []
  const lists = {
    loras,
    diffusion_models,
    checkpoints: [],
    vae: ['fake_qwen_image_vae.safetensors'],
    text_encoders: ['fake_qwen3vl_te.safetensors'],
  }
  const server = createServer((req, res) => {
    const send = (obj, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (req.method === 'GET' && req.url.startsWith('/models/')) {
      send(lists[decodeURIComponent(req.url.slice('/models/'.length))] ?? [])
      return
    }
    if (req.url === '/object_info/CLIPLoader') {
      send({ CLIPLoader: { input: { required: { type: [['qwen_image', 'sdxl', 'stable_diffusion'], {}] } } } })
      return
    }
    if (req.method === 'POST' && req.url === '/prompt') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        prompts.push(body)
        send({ prompt_id: `p-${prompts.length}`, number: prompts.length, node_errors: {} })
      })
      return
    }
    send({})
  })
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      resolvePromise({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        prompts,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

async function seedCatalog(fake, { defaultLoras, files = [], civitai = {} } = {}) {
  const dir = fake.ctx.dshHomePath('comfyui-link')
  await mkdir(dir, { recursive: true })
  const state = sanitizeCatalogState({
    version: 1,
    defaultLoras,
    civitai,
    scan: { at: 1, online: false, files },
  })
  await writeFile(fake.ctx.dshHomePath('comfyui-link', 'model-catalog.json'), `${JSON.stringify(state)}\n`, 'utf8')
  return state
}

function loraFile(name) {
  return {
    key: `loras/${name}`, folder: 'loras', rel: name, name,
    path: `D:/Comfy/models/loras/${name}`, size: 1024, mtimeMs: 1,
  }
}

// ── 纯函数 ───────────────────────────────────────────────────────────────────

test('strengthFromLoraDoc：按推荐/默认行解析真实文档写法', () => {
  assert.equal(strengthFromLoraDoc('推荐权重 : 0.8 ~ 1.0'), 0.9)
  assert.equal(strengthFromLoraDoc('推荐权重 : 0.7 - 0.9（作者原文 Lora-scale: 0.7-0.9）'), 0.8)
  assert.equal(strengthFromLoraDoc('0.7 - 0.9（默认 0.8）'), 0.8)
  assert.equal(strengthFromLoraDoc('推荐权重 : 1（作者正文 0.6-1；官方示例图全部 1.0）'), 1)
  assert.equal(strengthFromLoraDoc('--- ver1.1（作者标注 checkpoint，推荐强度 0.7）---'), 0.7)
  assert.equal(strengthFromLoraDoc('推荐权重 : 1.0（作者原话"推荐强度1.0"）'), 1)
})

test('strengthFromLoraDoc：没有推荐/默认行或异常输入 → null', () => {
  assert.equal(strengthFromLoraDoc('1girl, blue eyes, <lora:foo:0.7>'), null)
  assert.equal(strengthFromLoraDoc('模型版本 v1.1，分辨率 1024x1024'), null)
  assert.equal(strengthFromLoraDoc(''), null)
  assert.equal(strengthFromLoraDoc(null), null)
  assert.equal(strengthFromLoraDoc('推荐权重 : 5'), 2)
})

test('defaultLoraKeysForBase：底模原文相等、按勾选时间排序；底模不明不挂', () => {
  const defaults = { 'loras/b.safetensors': 2000, 'loras/a.safetensors': 1000, 'loras/c.safetensors': 3000 }
  const bases = { 'loras/a.safetensors': 'Anima', 'loras/b.safetensors': 'anima', 'loras/c.safetensors': 'Illustrious' }
  assert.deepEqual(defaultLoraKeysForBase('Anima', defaults, (k) => bases[k] ?? ''),
    ['loras/a.safetensors', 'loras/b.safetensors'])
  assert.deepEqual(defaultLoraKeysForBase('', defaults, (k) => bases[k] ?? ''), [])
  assert.deepEqual(defaultLoraKeysForBase('Qwen 2', defaults, (k) => bases[k] ?? ''), [])
})

test('injectLorasIntoGraph：在采样器 MODEL 链路串 LoraLoaderModelOnly，不动 CLIP', () => {
  const graph = {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'fake-anima.safetensors' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: 'te.safetensors' } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: 'x', clip: ['2', 0] } },
    4: { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['3', 0] } },
    5: { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
  }
  const out = injectLorasIntoGraph(graph, [{ name: 'a.safetensors', strength: 0.7 }, { name: 'b.safetensors', strength: 0.9 }])
  assert.equal(out.ok, true)
  assert.equal(out.inserted, 2)
  assert.deepEqual(graph[4].inputs.model, ['7', 0])
  assert.equal(graph[6].class_type, 'LoraLoaderModelOnly')
  assert.equal(graph[6].inputs.lora_name, 'a.safetensors')
  assert.equal(graph[6].inputs.strength_model, 0.7)
  assert.deepEqual(graph[6].inputs.model, ['1', 0])
  assert.equal(graph[7].inputs.lora_name, 'b.safetensors')
  assert.deepEqual(graph[7].inputs.model, ['6', 0])
  assert.deepEqual(graph[3].inputs.clip, ['2', 0], 'CLIP 连线不该被动')
})

test('injectLorasIntoGraph：没有采样器或 MODEL 入口不唯一 → 跳过不硬插', () => {
  const empty = { 1: { class_type: 'SaveImage', inputs: { images: ['2', 0] } } }
  assert.match(injectLorasIntoGraph(empty, [{ name: 'a.safetensors' }]).reason, /找不到采样器/)
  const two = {
    1: { class_type: 'UNETLoader', inputs: {} },
    2: { class_type: 'UNETLoader', inputs: {} },
    3: { class_type: 'KSampler', inputs: { model: ['1', 0] } },
    4: { class_type: 'KSampler', inputs: { model: ['2', 0] } },
  }
  assert.match(injectLorasIntoGraph(two, [{ name: 'a.safetensors' }]).reason, /多个不同/)
})

test('buildTxt2Img / buildImg2Img：多条 loras 按序串联，单条保持原节点号', () => {
  const g1 = buildTxt2Img({
    unet: 'u.safetensors', clip: 'c.safetensors', clipType: 'qwen_image', vae: 'v.safetensors',
    prompt: 'p', negative: 'n', loras: [{ name: 'a.safetensors', strength: 0.7 }, { name: 'b.safetensors', strength: 0.9 }],
  })
  assert.equal(g1[10].inputs.lora_name, 'a.safetensors')
  assert.equal(g1[11].inputs.lora_name, 'b.safetensors')
  assert.deepEqual(g1[11].inputs.model, ['10', 0])
  assert.deepEqual(g1[7].inputs.model, ['11', 0])
  assert.deepEqual(g1[4].inputs.clip, ['11', 1])

  const g2 = buildImg2Img({ imageName: 'x.png', unet: 'u.safetensors', clip: 'c.safetensors', clipType: 'qwen_image', vae: 'v.safetensors', prompt: 'p', negative: 'n', loras: [{ name: 'a.safetensors', strength: 0.6 }] })
  assert.equal(g2[11].inputs.lora_name, 'a.safetensors')
  assert.deepEqual(g2[8].inputs.model, ['11', 0])
  assert.equal(DEFAULT_LORA_STRENGTH_FALLBACK, 0.8)
})

// ── 存储与路由 ────────────────────────────────────────────────────────────────

test('createModelCatalogStore：默认 LoRA 勾选与取消持久化，时间戳即顺序', async () => {
  const fake = createFakeCtx()
  const store = createModelCatalogStore({ filePath: fake.ctx.dshHomePath('comfyui-link', 'model-catalog.json') })
  const t1 = await store.setDefaultLora('loras/a.safetensors', true)
  const t2 = await store.setDefaultLora('loras/b.safetensors', true)
  assert.ok(t1 < t2)
  assert.equal(await store.setDefaultLora('checkpoints/x.safetensors', true), null)
  const state = await createModelCatalogStore({ filePath: store.path }).getState()
  assert.equal(state.defaultLoras['loras/a.safetensors'], t1)
  assert.equal(state.defaultLoras['loras/b.safetensors'], t2)
  await store.setDefaultLora('loras/a.safetensors', false)
  const after = await createModelCatalogStore({ filePath: store.path }).getState()
  assert.equal(after.defaultLoras['loras/a.safetensors'], undefined)
  assert.equal(after.defaultLoras['loras/b.safetensors'], t2)
})

test('sanitizeCatalogState：丢掉非 loras 前缀与坏时间戳', () => {
  const s = sanitizeCatalogState({
    defaultLoras: {
      'loras/ok.safetensors': 123,
      'checkpoints/bad.safetensors': 123,
      'loras/nan.safetensors': 'nope',
    },
  })
  assert.deepEqual(s.defaultLoras, { 'loras/ok.safetensors': 123 })
})

// ── 执行链集成 ────────────────────────────────────────────────────────────────

test('comfy_run：按底模自动挂上多个默认 LoRA，按勾选时间串联并读文档强度', async () => {
  const server = await fakeComfy({ loras: ['a.safetensors', 'b.safetensors'] })
  const fake = boot({ baseUrl: server.baseUrl, timeoutMs: 2000, draw: { unet: 'fake-anima.safetensors', clipType: 'qwen_image', lora: true } }, {
    fitContextFor: async () => ({ baseModel: 'Anima', family: 'anima', source: 'test', reason: '' }),
  })
  await seedCatalog(fake, {
    defaultLoras: { 'loras/b.safetensors': 2000, 'loras/a.safetensors': 1000 },
    files: [loraFile('a.safetensors'), loraFile('b.safetensors')],
  })
  try {
    const res = await fake.tools.get('comfy_run').execute({ mode: 'template', prompt: '1girl', lora_doc: 'off' }, createExec())
    assert.match(res.text, /默认 LoRA：按底模 Anima 自动挂上 a\.safetensors（强度 0\.8）、b\.safetensors（强度 0\.8）/)
    assert.equal(server.prompts.length, 1)
    const submitted = JSON.parse(server.prompts[0]).prompt
    assert.equal(submitted[10].inputs.lora_name, 'a.safetensors')
    assert.equal(submitted[11].inputs.lora_name, 'b.safetensors')
    assert.deepEqual(submitted[7].inputs.model, ['11', 0])
  } finally { await server.close() }
})

test('comfy_run：显式 lora 优先，默认 LoRA 让位；会话 LoRA 开关关闭时默认也不挂', async () => {
  const server = await fakeComfy({ loras: ['a.safetensors', 'explicit.safetensors'] })
  const fit = async () => ({ baseModel: 'Anima', family: 'anima', source: 'test', reason: '' })
  const fake = boot({ baseUrl: server.baseUrl, timeoutMs: 2000, draw: { unet: 'fake-anima.safetensors', clipType: 'qwen_image', lora: true } }, { fitContextFor: fit })
  await seedCatalog(fake, {
    defaultLoras: { 'loras/a.safetensors': 1000 },
    files: [loraFile('a.safetensors')],
  })
  try {
    const res = await fake.tools.get('comfy_run').execute(
      { mode: 'template', prompt: '1girl', lora: 'explicit.safetensors', lora_doc: 'off' }, createExec(),
    )
    assert.match(res.text, /LoRA：explicit\.safetensors/)
    assert.ok(!res.text.includes('默认 LoRA：'))
    const submitted = JSON.parse(server.prompts[0]).prompt
    assert.equal(submitted[10].inputs.lora_name, 'explicit.safetensors')
    assert.equal(submitted[11], undefined)
  } finally { await server.close() }

  const server2 = await fakeComfy({ loras: ['a.safetensors'] })
  const fake2 = boot({ baseUrl: server2.baseUrl, timeoutMs: 2000, draw: { unet: 'fake-anima.safetensors', clipType: 'qwen_image', lora: false } }, { fitContextFor: fit })
  await seedCatalog(fake2, {
    defaultLoras: { 'loras/a.safetensors': 1000 },
    files: [loraFile('a.safetensors')],
  })
  try {
    await fake2.tools.get('comfy_run').execute({ mode: 'template', prompt: '1girl' }, createExec())
    assert.equal(server2.prompts.length, 1)
    assert.ok(!JSON.parse(server2.prompts[0])[10], 'LoRA 开关关掉时不该挂默认 LoRA')
  } finally { await server2.close() }
})

test('comfy_run：graph 模式也注入默认 LoRA（LoraLoaderModelOnly）', async () => {
  const server = await fakeComfy({ loras: ['a.safetensors'] })
  const fake = boot({ baseUrl: server.baseUrl, timeoutMs: 2000 }, {
    fitContextFor: async () => ({ baseModel: 'Anima', family: 'anima', source: 'test', reason: '' }),
  })
  await seedCatalog(fake, {
    defaultLoras: { 'loras/a.safetensors': 1000 },
    files: [loraFile('a.safetensors')],
  })
  try {
    const graph = {
      1: { class_type: 'UNETLoader', inputs: { unet_name: 'fake-anima.safetensors' } },
      2: { class_type: 'CLIPTextEncode', inputs: { text: '1girl', clip: ['3', 0] } },
      3: { class_type: 'CLIPLoader', inputs: { clip_name: 'te.safetensors', type: 'qwen_image' } },
      4: { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['2', 0] } },
      5: { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    }
    await fake.tools.get('comfy_run').execute({ mode: 'graph', graph, lora_doc: 'off' }, createExec())
    const submitted = JSON.parse(server.prompts[0]).prompt
    assert.equal(submitted[6].class_type, 'LoraLoaderModelOnly')
    assert.equal(submitted[6].inputs.lora_name, 'a.safetensors')
    assert.deepEqual(submitted[4].inputs.model, ['6', 0])
    assert.deepEqual(submitted[2].inputs.clip, ['3', 0])
  } finally { await server.close() }
})

test('POST /api/comfyui/model-catalog/default-lora：勾选/取消 + 底模未就绪拒绝', async () => {
  const server = await fakeComfy({ loras: ['a.safetensors', 'unknown.safetensors'] })
  const fake = boot({ baseUrl: server.baseUrl, timeoutMs: 2000 }, {
    fitContextFor: async (folder, name) => name === 'unknown.safetensors'
      ? { baseModel: '', family: '', source: 'unresolved', reason: '' }
      : { baseModel: 'Anima', family: 'anima', source: 'test', reason: '' },
  })
  await seedCatalog(fake, { files: [loraFile('a.safetensors'), loraFile('unknown.safetensors')] })
  const route = fake.routes.find((r) => r.path === '/api/comfyui/model-catalog/default-lora')
  assert.ok(route, '默认 LoRA 路由没注册')
  try {
    const call = (payload) => route.fetch({ text: async () => JSON.stringify(payload) })
    const noBase = await call({ key: 'loras/unknown.safetensors', enabled: true })
    assert.equal(noBase.status, 422)
    const ok = await call({ key: 'loras/a.safetensors', enabled: true })
    assert.equal(ok.status, 200)
    assert.equal((await ok.json()).ok, true)
    const state = await createModelCatalogStore({ filePath: fake.ctx.dshHomePath('comfyui-link', 'model-catalog.json') }).getState()
    assert.ok(Number.isFinite(state.defaultLoras['loras/a.safetensors']))
    const off = await call({ key: 'loras/a.safetensors', enabled: false })
    assert.equal((await off.json()).defaultLora, null)
  } finally { await server.close() }
})
