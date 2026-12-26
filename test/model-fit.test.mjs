/**
 * model-fit.test.mjs —— LoRA 与生图模型「适配」判定（三档 + 三段式取数 + 执行链硬拦）
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { createExec, createFakeCtx } from './helpers/fake-ctx.mjs'
const plugin = await import('../index.js')
import {
  FIT_STATUS,
  decideLoraFit,
  fitFamilyOf,
  graphBaseModelName,
  graphLoraNames,
  headerFamilyOf,
  resolveFitContext,
} from '../lib/model-fit.mjs'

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
    text_encoders: ['fake_qwen3vl_te.safetensors'],
    vae: ['fake_qwen_image_vae.safetensors'],
    checkpoints: [],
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

// ── 纯函数 ───────────────────────────────────────────────────────────────────

test('decideLoraFit：底模原文相同 → 适配', () => {
  const v = decideLoraFit({ loraBase: 'Anima', baseBase: 'Anima', loraName: 'x.safetensors', baseName: 'y.safetensors' })
  assert.equal(v.status, FIT_STATUS.FIT)
  assert.match(v.reason, /底模相同/)
})

test('decideLoraFit：原文不同但同架构族（SDXL LoRA 配 Illustrious 整合包）→ 适配', () => {
  const v = decideLoraFit({
    loraBase: 'SDXL 1.0', baseBase: 'Illustrious',
    loraName: 'sdxl_lora.safetensors', baseName: 'fake-illustrious-sdxl.safetensors',
  })
  assert.equal(v.status, FIT_STATUS.FIT)
  assert.match(v.reason, /同架构族：sdxl/)
})

test('decideLoraFit：架构族明确不同（Illustrious LoRA 配 Anima）→ 不适配', () => {
  const v = decideLoraFit({
    loraBase: 'Illustrious', baseBase: 'Anima',
    loraName: 'fake-asuka.safetensors', baseName: 'fake-anima.safetensors',
  })
  assert.equal(v.status, FIT_STATUS.UNFIT)
  assert.match(v.reason, /sdxl.*anima|不同/)
})

test('decideLoraFit：Anima LoRA 配 Qwen 2 生图模型 → 不适配', () => {
  const v = decideLoraFit({
    loraBase: 'Anima', baseBase: 'Qwen 2',
    loraName: 'yume.safetensors', baseName: 'fake_qwen_image_2.safetensors',
  })
  assert.equal(v.status, FIT_STATUS.UNFIT)
  assert.equal(v.loraFamily, 'anima')
  assert.equal(v.baseFamily, 'qwen_image')
  assert.match(v.reason, /anima.*qwen_image/)
})

test('decideLoraFit：MOSS Image LoRA 配 Qwen 2 → 不适配；同族互配 → 适配', () => {
  const bad = decideLoraFit({
    loraBase: 'MOSS Image', baseBase: 'Qwen 2',
    loraName: 'fake-moss-lora.safetensors', baseName: 'fake_qwen_image_2.safetensors',
  })
  assert.equal(bad.status, FIT_STATUS.UNFIT)
  assert.equal(bad.loraFamily, 'moss_image')
  assert.equal(bad.baseFamily, 'qwen_image')
  assert.equal(decideLoraFit({
    loraBase: 'Qwen 2', baseBase: 'Qwen 2',
    loraName: 'qwen_lora.safetensors', baseName: 'fake_qwen_image_2.safetensors',
  }).status, FIT_STATUS.FIT)
  assert.equal(decideLoraFit({
    loraBase: 'MOSS Image', baseBase: 'MOSS Image',
    loraName: 'fake-moss-lora.safetensors', baseName: 'fake-moss-base.safetensors',
  }).status, FIT_STATUS.FIT)
})

test('decideLoraFit：原文不同且至少一方归不出架构（Anima 配 Qwen / Other）→ 无法判定', () => {
  for (const baseBase of ['Qwen', 'Other']) {
    const v = decideLoraFit({
      loraBase: 'Anima', baseBase,
      loraName: 'yume.safetensors', baseName: 'unknown-base.safetensors',
    })
    assert.equal(v.status, FIT_STATUS.UNKNOWN)
    assert.equal(v.loraFamily, 'anima')
    assert.equal(v.baseFamily, '')
  }
})

test('decideLoraFit：命中已知不兼容文件名规则 → 不适配', () => {
  const v = decideLoraFit({ loraName: 'my_sdxl_lora.safetensors', baseFamily: 'sd15', baseName: 'sd15.safetensors' })
  assert.equal(v.status, FIT_STATUS.UNFIT)
  assert.match(v.reason, /不兼容/)
})

test('fitFamilyOf：Civitai baseModel 优先，认不出再退文件名；未知返回空串', () => {
  assert.equal(fitFamilyOf('Illustrious', 'anything.safetensors'), 'sdxl')
  assert.equal(fitFamilyOf('Qwen 2', 'fake_qwen_image_2.safetensors'), 'qwen_image')
  assert.equal(fitFamilyOf('MOSS Image', 'fake-moss-base.safetensors'), 'moss_image')
  assert.equal(fitFamilyOf('Qwen', 'fake_qwen3vl_te_bf16.safetensors'), '')
  assert.equal(fitFamilyOf('Other', 'fake_qwen_image_vae_alt.safetensors'), '')
  assert.equal(fitFamilyOf('', 'fake-anima.safetensors'), 'anima')
})

test('headerFamilyOf：safetensors 训练元数据 → 架构族', () => {
  assert.equal(headerFamilyOf({ 'modelspec.architecture': 'stable-diffusion-xl-v1-base/lora' }), 'sdxl')
  assert.equal(headerFamilyOf({ ss_base_model_version: 'anima' }), 'anima')
  assert.equal(headerFamilyOf({ ss_base_model_version: 'moss_image' }), 'moss_image')
  assert.equal(headerFamilyOf({ ss_base_model_version: 'qwen_image_2.1' }), 'qwen_image')
  assert.equal(headerFamilyOf({ ss_base_model_version: 'qwen3-vl' }), '')
  assert.equal(headerFamilyOf({ ss_base_model_version: 'krea2' }), 'krea')
  assert.equal(headerFamilyOf({ format: 'pt' }), '')
  assert.equal(headerFamilyOf(null), '')
})

test('graphBaseModelName / graphLoraNames：整合包与三件套都能读出加载器与 LoRA', () => {
  const ckpt = {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'fake-illustrious-sdxl.safetensors' } },
    8: { class_type: 'LoraLoader', inputs: { lora_name: 'a.safetensors' } },
    9: { class_type: 'LoraLoaderModelOnly', inputs: { lora_name: 'b.safetensors' } },
  }
  assert.equal(graphBaseModelName(ckpt), 'fake-illustrious-sdxl.safetensors')
  assert.deepEqual(graphLoraNames(ckpt), ['a.safetensors', 'b.safetensors'])
  const unet = { 1: { class_type: 'UNETLoader', inputs: { unet_name: 'fake-anima.safetensors' } } }
  assert.equal(graphBaseModelName(unet), 'fake-anima.safetensors')
  assert.deepEqual(graphLoraNames(unet), [])
})

// ── 三段式取数 ───────────────────────────────────────────────────────────────

test('resolveFitContext：缓存命中直接返回，不算哈希也不查 Civitai', async () => {
  const ctx = await resolveFitContext({
    name: 'fake-asuka.safetensors',
    cachedRecord: { baseModel: 'Illustrious' },
    sha256File: async () => { throw new Error('不该走到这里') },
    civitaiLookup: async () => { throw new Error('不该走到这里') },
  })
  assert.equal(ctx.source, 'cache')
  assert.equal(ctx.baseModel, 'Illustrious')
  assert.equal(ctx.family, 'sdxl')
})

test('resolveFitContext：缓存里是未收录 null 也不再查', async () => {
  const ctx = await resolveFitContext({
    name: 'unknown.safetensors',
    cachedRecord: null,
    sha256File: async () => { throw new Error('不该走到这里') },
    civitaiLookup: async () => { throw new Error('不该走到这里') },
  })
  assert.equal(ctx.source, 'unresolved')
})

test('resolveFitContext：第三段算哈希 + 反查，并回写缓存', async () => {
  const saved = []
  const ctx = await resolveFitContext({
    name: 'x.pt',
    path: '/tmp/x.pt',
    sha256File: async () => 'ABC',
    civitaiLookup: async (sha) => ({ ok: true, found: true, record: { baseModel: 'Anima' } }),
    rememberHash: async (p, fields) => { saved.push(['hash', p, fields]) },
    rememberCivitai: async (sha, rec) => { saved.push(['civitai', sha, rec]) },
  })
  assert.equal(ctx.source, 'civitai')
  assert.equal(ctx.baseModel, 'Anima')
  assert.equal(ctx.family, 'anima')
  assert.ok(saved.some(([kind]) => kind === 'civitai'))
})

test('resolveFitContext：反查超时降级 unresolved，不抛错', async () => {
  const ctx = await resolveFitContext({
    name: 'x.pt',
    path: '/tmp/x.pt',
    sha256File: async () => 'ABC',
    civitaiLookup: async () => ({ ok: false, error: 'timeout' }),
  })
  assert.equal(ctx.source, 'unresolved')
  assert.match(ctx.reason, /不可用/)
})

// ── 执行链集成 ───────────────────────────────────────────────────────────────

test('comfy_run：显式不适配的 LoRA 被硬拦，工作流不提交', async () => {
  const server = await fakeComfy({ loras: ['fake-asuka.safetensors'] })
  const fit = (folder) => folder === 'loras'
    ? { baseModel: 'Illustrious', family: 'sdxl', source: 'test', reason: '' }
    : { baseModel: 'Anima', family: 'anima', source: 'test', reason: '' }
  const { tools } = boot({ baseUrl: server.baseUrl, timeoutMs: 2000, draw: { unet: 'fake-anima.safetensors', clipType: 'qwen_image', lora: true } }, { fitContextFor: fit })
  try {
    await assert.rejects(
      tools.get('comfy_run').execute({ mode: 'template', prompt: '1girl', lora: 'fake-asuka.safetensors' }, createExec()),
      /LoRA 与生图模型不适配/,
    )
    assert.equal(server.prompts.length, 0)
  } finally { await server.close() }
})

test('comfy_run：适配的 LoRA 正常提交', async () => {
  const server = await fakeComfy({ loras: ['yume.safetensors'] })
  const { tools } = boot({ baseUrl: server.baseUrl, timeoutMs: 2000, draw: { unet: 'fake-anima.safetensors', clipType: 'qwen_image', lora: true } }, {
    fitContextFor: async () => ({ baseModel: 'Anima', family: 'anima', source: 'test', reason: '' }),
  })
  try {
    const res = await tools.get('comfy_run').execute({ mode: 'template', prompt: '1girl', lora: 'yume.safetensors' }, createExec())
    assert.match(res.text, /LoRA：yume\.safetensors/)
    assert.equal(server.prompts.length, 1)
  } finally { await server.close() }
})

test('comfy_run：mode="graph" 里的 LoRA 与加载器不适配也硬拦', async () => {
  const server = await fakeComfy()
  const { tools } = boot({ baseUrl: server.baseUrl, timeoutMs: 2000 }, {
    fitContextFor: (folder) => folder === 'loras'
      ? { baseModel: 'Illustrious', family: 'sdxl', source: 'test', reason: '' }
      : { baseModel: 'Anima', family: 'anima', source: 'test', reason: '' },
  })
  try {
    await assert.rejects(
      tools.get('comfy_run').execute({
        mode: 'graph',
        graph: {
          1: { class_type: 'UNETLoader', inputs: { unet_name: 'fake-anima.safetensors' } },
          2: { class_type: 'LoraLoader', inputs: { lora_name: 'fake-asuka.safetensors' } },
        },
      }, createExec()),
      /LoRA 与生图模型不适配/,
    )
    assert.equal(server.prompts.length, 0)
  } finally { await server.close() }
})

test('comfy_run：lora:"auto" 候选全不适配 → 不挂 LoRA 照常出图并说明', async () => {
  const server = await fakeComfy({ loras: ['fake-asuka.safetensors'] })
  const { tools } = boot({ baseUrl: server.baseUrl, timeoutMs: 2000, draw: { unet: 'fake-anima.safetensors', clipType: 'qwen_image', lora: true } }, {
    fitContextFor: (folder) => folder === 'loras'
      ? { baseModel: 'Illustrious', family: 'sdxl', source: 'test', reason: '' }
      : { baseModel: 'Anima', family: 'anima', source: 'test', reason: '' },
  })
  try {
    const res = await tools.get('comfy_run').execute({ mode: 'template', prompt: '画个fake-asuka', lora: 'auto' }, createExec())
    assert.match(res.text, /都与当前生图模型不适配，这次没挂/)
    assert.equal(server.prompts.length, 1)
    assert.ok(!server.prompts[0].includes('LoraLoader'))
  } finally { await server.close() }
})

test('comfy_workflow_validate：不适配给 error，无法判定给 warn', async () => {
  const server = await fakeComfy()
  const { tools, routes } = boot({ baseUrl: server.baseUrl, timeoutMs: 2000 }, {
    fitContextFor: (folder, name) => folder === 'loras'
      ? { baseModel: name === 'fake-asuka.safetensors' ? 'Illustrious' : '', family: name === 'fake-asuka.safetensors' ? 'sdxl' : '', source: 'test', reason: '' }
      : { baseModel: 'Anima', family: 'anima', source: 'test', reason: '' },
  })
  try {
    const graph = {
      1: { class_type: 'UNETLoader', inputs: { unet_name: 'fake-anima.safetensors', weight_dtype: 'default' } },
      2: { class_type: 'CLIPLoader', inputs: { clip_name: 'fake_qwen3vl_te.safetensors', type: 'qwen_image' } },
      3: { class_type: 'VAELoader', inputs: { vae_name: 'fake_qwen_image_vae.safetensors' } },
      4: { class_type: 'LoraLoader', inputs: { model: ['1', 0], clip: ['2', 0], lora_name: 'fake-asuka.safetensors' } },
      5: { class_type: 'SaveImage', inputs: { images: ['1', 0] } },
    }
    const bad = await tools.get('comfy_workflow_validate').execute({ graph }, createExec())
    assert.match(bad.text, /结论：✗ 有问题/)
    assert.match(bad.text, /不适配/)

    const unknownGraph = structuredClone(graph)
    unknownGraph[4].inputs.lora_name = 'mystery.safetensors'
    const unsure = await tools.get('comfy_workflow_validate').execute({ graph: unknownGraph }, createExec())
    assert.match(unsure.text, /无法判定适配/)
    assert.ok(routes.some((r) => r.path === '/api/comfyui/workspace/lora-fit'))
  } finally { await server.close() }
})

test('POST /api/comfyui/workspace/lora-fit：按生图模型返回每个 LoRA 的适配结论', async () => {
  const server = await fakeComfy({ loras: ['anima-lora.safetensors', 'sdxl-lora.safetensors'] })
  const fake = boot({ baseUrl: server.baseUrl, timeoutMs: 2000 }, {
    fitContextFor: (folder, name) => folder === 'loras'
      ? { baseModel: name.startsWith('anima') ? 'Anima' : 'Illustrious', family: name.startsWith('anima') ? 'anima' : 'sdxl', source: 'test', reason: '' }
      : { baseModel: 'Anima', family: 'anima', source: 'test', reason: '' },
  })
  const route = fake.routes.find((r) => r.path === '/api/comfyui/workspace/lora-fit')
  assert.ok(route, '适配路由没注册')
  try {
    const res = await route.fetch({ text: async () => JSON.stringify({ model: 'fake-anima.safetensors' }) })
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.fits['anima-lora.safetensors'].status, FIT_STATUS.FIT)
    assert.equal(body.fits['sdxl-lora.safetensors'].status, FIT_STATUS.UNFIT)
  } finally { await server.close() }
})
