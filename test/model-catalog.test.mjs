/**
 * model-catalog.test.mjs —— 模型页的数据层与路由回归
 * ============================================================================
 * 覆盖：
 *   · 固定分类 / folder_paths 归一化 / 目录扫描 / SHA256 / safetensors 触发词兜底
 *   · Civitai 记录压缩、baseModel → 架构、搭配建议（checkpoint / diffusion / unprofiled）
 *   · 状态存储：哈希 + Civitai 缓存 + 用户搭配 + 上次扫描（离线可读）
 *   · 路由：/api/comfyui/model-catalog、/refresh、/pairing
 * ============================================================================
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createFakeCtx } from './helpers/fake-ctx.mjs'
import {
  MODEL_CATEGORIES,
  architectureFromBaseModel,
  categoryRoots,
  compactCivitaiRecord,
  createModelCatalogStore,
  listModelFiles,
  normalizeFolderPaths,
  resolveModelPairing,
  sanitizeCatalogState,
  sha256File,
  triggerWordsFromMetadata,
} from '../lib/model-catalog.mjs'

const plugin = await import('../index.js')
const HERE = fileURLToPath(new URL('.', import.meta.url))
const SKILL_SCRIPTS = join(HERE, '..', 'skills', 'lora-download', 'scripts')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 造一个带合法 header 的 safetensors（只有 header + 4 字节占位，够 reader 读元数据） */
function safetensorsWithMeta(meta) {
  const json = JSON.stringify({
    __metadata__: meta,
    w: { dtype: 'F32', shape: [1], data_offsets: [0, 4] },
  })
  const header = Buffer.from(json, 'utf8')
  const len = Buffer.alloc(8)
  len.writeBigUInt64LE(BigInt(header.length), 0)
  return Buffer.concat([len, header, Buffer.alloc(4)])
}

/** 最小的假 ComfyUI：只接 /internal/folder_paths 与 /object_info/CLIPLoader */
function startFakeComfy(folders) {
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/internal/folder_paths') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(folders))
      return
    }
    if (req.method === 'GET' && req.url === '/object_info/CLIPLoader') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        CLIPLoader: { input: { required: { type: [['stable_diffusion', 'sdxl', 'sd3', 'flux'], {}] } } },
      }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(done)),
      })
    })
  })
}

function routeOf(routes, path) {
  return routes.find((r) => r.path === path)
}

/* ── 纯函数 ───────────────────────────────────────────────────────────── */

test('固定分类是 14 类，folder_paths 归一化兼容平铺与包装两种形状，别名一并收进来', () => {
  assert.equal(MODEL_CATEGORIES.length, 14)
  assert.ok(MODEL_CATEGORIES.includes('diffusion_models'))
  assert.ok(MODEL_CATEGORIES.includes('ipadapter'))
  const plain = normalizeFolderPaths({ checkpoints: ['/a'], text_encoders: ['/t', '/t2'], configs: ['/c'] })
  assert.deepEqual(plain.checkpoints, ['/a'])
  assert.deepEqual(plain.configs, ['/c'])
  const wrapped = normalizeFolderPaths({ folder_names_and_paths: { loras: ['/l'], bad: 'x' } })
  assert.deepEqual(wrapped.loras, ['/l'])
  assert.equal(wrapped.bad, undefined)
  const roots = categoryRoots({ diffusion_models: ['/d'], unet: ['/u'], text_encoders: ['/t'], clip: ['/c'], loras: ['/l'] })
  assert.deepEqual(roots.diffusion_models, ['/d', '/u'])
  assert.deepEqual(roots.text_encoders, ['/t', '/c'])
  assert.deepEqual(roots.embeddings, [])
})

test('listModelFiles：递归扫子目录、只认模型扩展名、同 key 去重、空文件跳过', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-comfy-cat-scan-'))
  try {
    await mkdir(join(root, 'loras', 'Anima'), { recursive: true })
    await writeFile(join(root, 'loras', 'a.safetensors'), 'x')
    await writeFile(join(root, 'loras', 'Anima', 'b.safetensors'), 'yy')
    await writeFile(join(root, 'loras', 'note.txt'), 'zzz')
    await writeFile(join(root, 'loras', 'empty.safetensors'), '')
    const files = await listModelFiles({ loras: [root] }).catch(() => [])
    // 上面没建 loras 根，所以再按正确根扫一遍
    const real = await listModelFiles({ loras: [join(root, 'loras')] })
    assert.equal(Array.isArray(files), true)
    assert.deepEqual(real.map((f) => f.rel).sort(), ['Anima/b.safetensors', 'a.safetensors'])
    assert.ok(real.every((f) => f.folder === 'loras' && f.key.startsWith('loras/')))
    assert.ok(real.every((f) => f.size > 0))
    const b = real.find((f) => f.rel === 'Anima/b.safetensors')
    assert.equal(b.name, 'b.safetensors')
    assert.equal(b.path, join(root, 'loras', 'Anima', 'b.safetensors'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sha256File 走流式哈希，输出大写十六进制、与 node:crypto 一致', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-comfy-cat-hash-'))
  try {
    const file = join(root, 'x.safetensors')
    await writeFile(file, Buffer.from('hello model'))
    const expected = createHash('sha256').update('hello model').digest('hex').toUpperCase()
    assert.equal(await sha256File(file), expected)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('architectureFromBaseModel：常见底模文本映射到插件架构，认不出的留空', () => {
  assert.equal(architectureFromBaseModel('SDXL 1.0'), 'sdxl')
  assert.equal(architectureFromBaseModel('Illustrious'), 'sdxl')
  assert.equal(architectureFromBaseModel('Pony'), 'sdxl')
  assert.equal(architectureFromBaseModel('NoobAI'), 'sdxl')
  assert.equal(architectureFromBaseModel('SD 1.5'), 'sd15')
  assert.equal(architectureFromBaseModel('Flux.1 D'), 'flux')
  assert.equal(architectureFromBaseModel('SD3.5 Large'), 'sd3')
  assert.equal(architectureFromBaseModel('Stable Cascade'), 'cascade')
  assert.equal(architectureFromBaseModel('Hunyuan Video'), 'hunyuan')
  assert.equal(architectureFromBaseModel('Anima'), 'anima')
  assert.equal(architectureFromBaseModel('Krea 2'), 'krea')
  assert.equal(architectureFromBaseModel('Qwen 2'), 'qwen_image')
  assert.equal(architectureFromBaseModel('Qwen Image'), 'qwen_image')
  assert.equal(architectureFromBaseModel('MOSS Image'), 'moss_image')
  assert.equal(architectureFromBaseModel('Qwen'), '')
  assert.equal(architectureFromBaseModel('Other'), '')
  assert.equal(architectureFromBaseModel(''), '')
})

test('compactCivitaiRecord：只留展示字段，图片截到 12 张，触发词截到 50 条', () => {
  const raw = {
    id: 11, name: 'v1.0', modelId: 22,
    baseModel: 'Illustrious', baseModelType: 'Standard',
    trainedWords: Array.from({ length: 60 }, (_, i) => `t${i}`),
    nsfw: true, nsfwLevel: 4, updatedAt: '2026-01-01T00:00:00Z',
    model: { id: 22, name: 'Some LoRA', type: 'LORA' },
    files: [{ name: 'x.safetensors', type: 'Model', sizeKB: 123.4, hashes: { SHA256: 'ab'.repeat(32) } }],
    images: Array.from({ length: 20 }, (_, i) => ({ url: `https://img/${i}.png`, width: 1024, height: 1024, nsfwLevel: 2 })),
  }
  const rec = compactCivitaiRecord(raw)
  assert.equal(rec.versionId, 11)
  assert.equal(rec.modelId, 22)
  assert.equal(rec.modelName, 'Some LoRA')
  assert.equal(rec.modelType, 'LORA')
  assert.equal(rec.baseModel, 'Illustrious')
  assert.equal(rec.trainedWords.length, 50)
  assert.equal(rec.images.length, 12)
  assert.equal(rec.images[0].url, 'https://img/0.png')
  assert.equal(rec.files[0].sha256, 'AB'.repeat(32))
  assert.equal(compactCivitaiRecord(null), null)
})

test('resolveModelPairing：整合包自带；sdxl 扩散模型按规则匹配本机文件；anima 留空', () => {
  const filesByFolder = {
    vae: ['sdxl_vae.safetensors', 'other.safetensors'],
    text_encoders: ['clip_l.safetensors', 't5xxl_fp16.safetensors'],
  }
  const checkpoint = resolveModelPairing({ folder: 'checkpoints', rel: 'a.safetensors', civitai: null, filesByFolder })
  assert.equal(checkpoint.kind, 'checkpoint')
  assert.equal(checkpoint.profiled, false)

  const sdxl = resolveModelPairing({
    folder: 'diffusion_models',
    rel: 'whatever.safetensors',
    civitai: { baseModel: 'Illustrious' },
    filesByFolder,
  })
  assert.equal(sdxl.kind, 'diffusion')
  assert.equal(sdxl.profiled, true)
  assert.equal(sdxl.architecture, 'sdxl')
  assert.equal(sdxl.auto.vae, 'sdxl_vae.safetensors')
  assert.equal(sdxl.auto.clip, 'clip_l.safetensors')
  assert.equal(sdxl.auto.clipType, 'sdxl')

  const anima = resolveModelPairing({
    folder: 'diffusion_models',
    rel: 'anima_base.safetensors',
    civitai: { baseModel: 'Anima' },
    filesByFolder,
  })
  assert.equal(anima.kind, 'diffusion')
  assert.equal(anima.profiled, false)
  assert.deepEqual(anima.auto, { vae: '', clip: '', clipType: '' })

  const other = resolveModelPairing({ folder: 'loras', rel: 'x.safetensors', civitai: null, filesByFolder })
  assert.equal(other.kind, 'other')
})

test('triggerWordsFromMetadata：trigger_phrase 原样取，ss_tag_frequency 取频次最高的几个', () => {
  const meta = {
    'modelspec.trigger_phrase': 'phrase_one',
    ss_tag_frequency: JSON.stringify({
      a: { cat: 5, dog: 2 },
      b: { cat: 3, bird: 9 },
    }),
  }
  const words = triggerWordsFromMetadata(meta)
  assert.equal(words[0], 'phrase_one')
  assert.ok(words.includes('bird'))
  assert.ok(words.includes('cat'))
  assert.ok(words.includes('dog'))
  assert.deepEqual(triggerWordsFromMetadata({}), [])
})

/* ── 状态存储 ─────────────────────────────────────────────────────────── */

test('store：记住哈希 / Civitai 结果 / 用户搭配 / 上次扫描，重开能读回；坏字段被丢掉', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-comfy-cat-store-'))
  const filePath = join(dir, 'model-catalog.json')
  try {
    const store = createModelCatalogStore({ filePath })
    const sha = 'AB'.repeat(32)
    await store.rememberHash('/models/loras/a.safetensors', { size: 10, mtimeMs: 100, sha256: sha.toLowerCase() })
    await store.rememberCivitai(sha, { modelName: 'A', baseModel: 'SDXL 1.0' })
    await store.rememberCivitai('CD'.repeat(32), null)
    await store.setPairing('diffusion_models/x.safetensors', { vae: 'sdxl_vae.safetensors', clip: 'clip_l.safetensors', clipType: 'sdxl' })
    await store.setRoots({ loras: ['/models/loras'], bogus: ['/x'] })
    await store.setScan({
      at: 123,
      online: true,
      files: [{ key: 'loras/a.safetensors', folder: 'loras', rel: 'a.safetensors', name: 'a.safetensors', path: '/models/loras/a.safetensors', size: 10, mtimeMs: 100 }],
    })
    const state = await store.getState()
    assert.equal(state.hashes['/models/loras/a.safetensors'].sha256, sha)
    assert.equal(state.civitai[sha].modelName, 'A')
    assert.equal(state.civitai['CD'.repeat(32)], null)
    assert.equal(state.pairings['diffusion_models/x.safetensors'].clipType, 'sdxl')
    assert.deepEqual(Object.keys(state.roots), ['loras'])
    assert.equal(state.scan.files.length, 1)

    // 重新开一个 store 读同一个文件：状态还在
    const again = createModelCatalogStore({ filePath })
    const reloaded = await again.getState()
    assert.equal(reloaded.hashes['/models/loras/a.safetensors'].sha256, sha)
    assert.equal(reloaded.pairings['diffusion_models/x.safetensors'].vae, 'sdxl_vae.safetensors')
    assert.equal(reloaded.scan.online, true)

    // clearMissing 只清「查无此模型」的 null
    const dropped = await again.clearMissing()
    assert.equal(dropped, 1)
    const after = await again.getState()
    assert.equal(after.civitai[sha].modelName, 'A')
    assert.equal(Object.prototype.hasOwnProperty.call(after.civitai, 'CD'.repeat(32)), false)

    // 写盘的 JSON 能读，且坏字段被 sanitize 丢掉
    const onDisk = JSON.parse(await readFile(filePath, 'utf8'))
    assert.equal(onDisk.version, 1)
    const dirty = sanitizeCatalogState({
      hashes: { '/a': { size: 1, mtimeMs: 1, sha256: 'not-a-hash' }, '/b': { size: 1, mtimeMs: 1, sha256: 'EF'.repeat(32) } },
      civitai: { bad: 'x', ['AB'.repeat(32)]: { modelName: 'B' } },
      pairings: { k: { vae: 'v', clip: 5, clipType: 'sdxl' } },
      scan: { at: 'x', files: [{ key: 'loras/a.safetensors', folder: 'loras', rel: 'a.safetensors', name: 'a.safetensors', path: '/p', size: 1, mtimeMs: 2 }] },
    })
    assert.deepEqual(Object.keys(dirty.hashes), ['/b'])
    assert.deepEqual(Object.keys(dirty.civitai), ['AB'.repeat(32)])
    assert.equal(dirty.pairings.k.clip, '')
    assert.equal(dirty.scan.at, 0)
    assert.equal(dirty.scan.files.length, 1)
    assert.equal(dirty.scan.online, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* ── 路由级 ───────────────────────────────────────────────────────────── */

test('路由：模型清单 + 后台补齐 + 搭配建议 + 用户搭配 + 刷新', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-comfy-cat-route-'))
  try {
    const models = join(root, 'models')
    await mkdir(join(models, 'checkpoints'), { recursive: true })
    await mkdir(join(models, 'loras', 'Anima'), { recursive: true })
    await mkdir(join(models, 'vae'), { recursive: true })
    await mkdir(join(models, 'text_encoders'), { recursive: true })
    await mkdir(join(models, 'diffusion_models'), { recursive: true })

    const loraA = safetensorsWithMeta({ 'modelspec.trigger_phrase': 'meta phrase' })
    const loraB = safetensorsWithMeta({ 'modelspec.trigger_phrase': 'phraseB' })
    await writeFile(join(models, 'loras', 'loraA.safetensors'), loraA)
    await writeFile(join(models, 'loras', 'Anima', 'loraB.safetensors'), loraB)
    await writeFile(join(models, 'vae', 'sdxl_vae.safetensors'), 'vae-bytes')
    await writeFile(join(models, 'text_encoders', 'clip_l.safetensors'), 'clip-bytes')
    await writeFile(join(models, 'diffusion_models', 'sdxl_base_test.safetensors'), 'diffusion-sdxl')
    await writeFile(join(models, 'diffusion_models', 'anima_test.safetensors'), 'diffusion-anima')
    await writeFile(join(models, 'checkpoints', 'bundle.safetensors'), 'bundle-bytes')
    await writeFile(join(models, 'loras', 'note.txt'), 'not a model')

    const loraASha = await sha256File(join(models, 'loras', 'loraA.safetensors'))
    const loraBSha = await sha256File(join(models, 'loras', 'Anima', 'loraB.safetensors'))
    const sdxlSha = await sha256File(join(models, 'diffusion_models', 'sdxl_base_test.safetensors'))
    const animaSha = await sha256File(join(models, 'diffusion_models', 'anima_test.safetensors'))

    const lookups = []
    const civitaiLookup = async (sha) => {
      lookups.push(sha)
      if (sha === loraASha) {
        return { ok: true, found: true, record: compactCivitaiRecord({
          id: 101, name: 'v1.0', modelId: 100, baseModel: 'Illustrious',
          trainedWords: ['trigA', 'trigA2'],
          model: { id: 100, name: 'Lora A 模型', type: 'LORA' },
          images: [{ url: 'https://img/a.png', width: 800, height: 1200, nsfwLevel: 1 }],
        }) }
      }
      if (sha === sdxlSha) {
        return { ok: true, found: true, record: compactCivitaiRecord({
          id: 201, name: 'base v1', modelId: 200, baseModel: 'Illustrious',
          trainedWords: [],
          model: { id: 200, name: 'SDXL Base 测试', type: 'Checkpoint' },
          images: [],
        }) }
      }
      if (sha === animaSha) {
        return { ok: true, found: true, record: compactCivitaiRecord({
          id: 301, name: 'anima v1', modelId: 300, baseModel: 'Anima',
          trainedWords: [],
          model: { id: 300, name: 'Anima 测试', type: 'Checkpoint' },
          images: [],
        }) }
      }
      return { ok: true, found: false } // 其余（含 loraB）在 Civitai 上查不到
    }

    const folders = {
      checkpoints: [join(models, 'checkpoints')],
      loras: [join(models, 'loras')],
      vae: [join(models, 'vae')],
      text_encoders: [join(models, 'text_encoders')],
      diffusion_models: [join(models, 'diffusion_models')],
    }
    const comfy = await startFakeComfy(folders)
    try {
      const fake = createFakeCtx()
      plugin.apply(fake.ctx, { baseUrl: comfy.baseUrl, timeoutMs: 3000 }, { civitaiLookup })
      const catalogRoute = routeOf(fake.routes, '/api/comfyui/model-catalog')
      assert.ok(catalogRoute, '缺 /api/comfyui/model-catalog 路由')
      assert.ok(routeOf(fake.routes, '/api/comfyui/model-catalog/refresh'), '缺 refresh 路由')
      assert.ok(routeOf(fake.routes, '/api/comfyui/model-catalog/pairing'), '缺 pairing 路由')

      const first = await (await catalogRoute.fetch(new Request('http://x/api/comfyui/model-catalog'))).json()
      assert.equal(first.ok, true)
      assert.equal(first.online, true)
      assert.equal(first.categories.length, 14)
      assert.equal(first.categories.find((c) => c.id === 'loras').count, 2)
      assert.equal(first.categories.find((c) => c.id === 'checkpoints').count, 1)
      assert.equal(first.categories.find((c) => c.id === 'diffusion_models').count, 2)
      assert.equal(first.files.length, 7)
      assert.deepEqual(first.options.vae, ['sdxl_vae.safetensors'])
      assert.deepEqual(first.options.text_encoders, ['clip_l.safetensors'])
      assert.deepEqual(first.options.clipTypes, ['stable_diffusion', 'sdxl', 'sd3', 'flux'])

      // 等后台补齐完成（小文件，几十毫秒）
      let data = first
      for (let i = 0; i < 80 && !(data.enriching === false && data.progress.fetched === data.progress.total); i += 1) {
        await sleep(25)
        data = await (await catalogRoute.fetch(new Request('http://x/api/comfyui/model-catalog'))).json()
      }
      assert.equal(data.progress.total, 7)
      assert.equal(data.progress.hashed, 7)
      assert.equal(data.progress.fetched, 7)
      assert.equal(data.enriching, false)

      const byName = (name) => data.files.find((f) => f.name === name)
      const a = byName('loraA.safetensors')
      assert.equal(a.status, 'ready')
      assert.equal(a.civitai.modelName, 'Lora A 模型')
      assert.equal(a.civitai.baseModel, 'Illustrious')
      assert.deepEqual(a.triggers, ['trigA', 'trigA2'])
      assert.equal(a.civitai.images[0].url, 'https://img/a.png')
      assert.equal(a.pairing.kind, 'other')

      // Civitai 没收录的 LoRA：状态 missing，触发词用 safetensors 头里的兜底
      const b = byName('loraB.safetensors')
      assert.equal(b.status, 'missing')
      assert.equal(b.civitai, null)
      assert.deepEqual(b.triggers, ['phraseB'])

      // 扩散模型：baseModel → sdxl 架构规则 → 本机实际文件
      const sdxl = byName('sdxl_base_test.safetensors')
      assert.equal(sdxl.pairing.kind, 'diffusion')
      assert.equal(sdxl.pairing.profiled, true)
      assert.equal(sdxl.pairing.architecture, 'sdxl')
      assert.equal(sdxl.pairing.auto.vae, 'sdxl_vae.safetensors')
      assert.equal(sdxl.pairing.auto.clip, 'clip_l.safetensors')
      assert.equal(sdxl.pairing.auto.clipType, 'sdxl')
      assert.equal(sdxl.pairing.user, null)

      // anima：没有搭配规则 → 全空，等用户自己选
      const anima = byName('anima_test.safetensors')
      assert.equal(anima.pairing.kind, 'diffusion')
      assert.equal(anima.pairing.profiled, false)
      assert.deepEqual(anima.pairing.auto, { vae: '', clip: '', clipType: '' })

      const checkpoint = byName('bundle.safetensors')
      assert.equal(checkpoint.pairing.kind, 'checkpoint')

      // 用户手动给 anima 选搭配 → 记住，并在下一次快照里带回来
      const pairingRoute = routeOf(fake.routes, '/api/comfyui/model-catalog/pairing')
      const bad = await pairingRoute.fetch(new Request('http://x/api/comfyui/model-catalog/pairing', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops',
      }))
      assert.equal(bad.status, 400)
      const unknown = await pairingRoute.fetch(new Request('http://x/api/comfyui/model-catalog/pairing', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'diffusion_models/nope.safetensors', vae: 'x.safetensors', clip: '', clipType: '' }),
      }))
      assert.equal(unknown.status, 404)
      const saved = await (await pairingRoute.fetch(new Request('http://x/api/comfyui/model-catalog/pairing', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          key: anima.key,
          vae: 'sdxl_vae.safetensors',
          clip: 'clip_l.safetensors',
          clipType: 'stable_diffusion',
        }),
      }))).json()
      assert.equal(saved.ok, true)
      assert.equal(saved.pairing.clipType, 'stable_diffusion')

      const afterPair = await (await catalogRoute.fetch(new Request('http://x/api/comfyui/model-catalog'))).json()
      const anima2 = afterPair.files.find((f) => f.key === anima.key)
      assert.deepEqual(anima2.pairing.user, {
        vae: 'sdxl_vae.safetensors', clip: 'clip_l.safetensors', clipType: 'stable_diffusion',
      })
      // 自动建议仍保持原样（用户选择是叠加在 auto 之上的）
      assert.deepEqual(anima2.pairing.auto, { vae: '', clip: '', clipType: '' })

      // 状态文件落在 <DSH_HOME>/comfyui-link/model-catalog.json
      assert.equal(existsSync(join(fake.ctx.dshHomePath('comfyui-link'), 'model-catalog.json')), true)

      // 手动刷新：重扫 + 把「查无此模型」(null) 清掉再查一次
      const before = lookups.length
      const refreshRes = await (await routeOf(fake.routes, '/api/comfyui/model-catalog/refresh').fetch(
        new Request('http://x/api/comfyui/model-catalog/refresh', { method: 'POST' }),
      )).json()
      assert.equal(refreshRes.ok, true)
      for (let i = 0; i < 80 && lookups.length < before + 4; i += 1) await sleep(25)
      assert.ok(lookups.length >= before + 4, '刷新后应重新查缺失项（loraB 再次被查）')
      assert.ok(lookups.indexOf(loraBSha) > 0)
    } finally {
      await comfy.close()
    }

    // ComfyUI 离线：沿用上次扫描的缓存，仍能列出模型
    const offline = await startFakeComfy(folders) // 先起一个假的拿到地址再停掉它，确保端口不通
    const deadUrl = offline.baseUrl
    await offline.close()
    const fake2 = createFakeCtx({ useEnvHome: false })
    plugin.apply(fake2.ctx, { baseUrl: deadUrl, timeoutMs: 800 }, { civitaiLookup: async () => ({ ok: true, found: false }) })
    // 复用上一个状态文件：把同一份状态文件放到 fake2 的 home 下不现实，这里只验证全新 home 的离线行为
    const offlineRoute = routeOf(fake2.routes, '/api/comfyui/model-catalog')
    const offData = await (await offlineRoute.fetch(new Request('http://x/api/comfyui/model-catalog'))).json()
    assert.equal(offData.ok, true)
    assert.equal(offData.online, false)
    assert.deepEqual(offData.files, [])
    assert.equal(offData.categories.length, 14)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('内嵌的 lora-download skill 在插件包里：脚本与说明都在', () => {
  for (const name of ['scan_lora.py', 'civitai_lookup.py', 'classify_lora.py', 'build_inventory.py', 'download_lora.py', 'archive_lora.py']) {
    assert.equal(existsSync(join(SKILL_SCRIPTS, name)), true, `缺 ${name}`)
  }
  for (const name of ['SKILL.md', 'references/classification-rules.md', 'references/download-playbook.md']) {
    assert.equal(existsSync(join(SKILL_SCRIPTS, '..', name)), true, `缺 ${name}`)
  }
})
