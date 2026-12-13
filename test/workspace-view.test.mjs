/**
 * workspace-view.test.mjs —— k91 会话视图「ComfyUI」页的回归测试
 * ============================================================================
 * 覆盖：
 *   · extractWorkflowParams / applyWorkflowParams：从 API 图抽参数、写回原图
 *   · 旁侧索引：append / findByPromptId / findByFilename / recent / 坏行跳过
 *   · resolveWorkflow：索引优先 → history 兜底 → 查不到给可读原因
 *   · 4 条 workspace 路由都注册上
 *   · snapshot / workflow / image / submit 路由的实际行为
 * ============================================================================
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createFakeCtx } from './helpers/fake-ctx.mjs'
import {
  applyNodeEdits,
  applyWorkflowParams,
  createWorkspaceStore,
  extractWorkflowParams,
  resolveWorkflow,
  safeFilename,
} from '../lib/workspace-store.mjs'

const plugin = await import('../index.js')

const GRAPH = {
  '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'model.safetensors' } },
  '2': { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['1', 1] } },
  '3': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry, lowres', clip: ['1', 1] } },
  '4': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 768, batch_size: 1 } },
  '5': {
    class_type: 'KSampler',
    inputs: {
      seed: 12345, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal',
      positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0], model: ['1', 0],
    },
  },
}

// ── 参数抽取 / 写回 ──────────────────────────────────────────────────────

test('extractWorkflowParams 按连线找到正负提示词与采样参数', () => {
  const p = extractWorkflowParams(GRAPH)
  assert.equal(p.prompt, 'a cat')
  assert.equal(p.negative, 'blurry, lowres')
  assert.equal(p.width, 1024)
  assert.equal(p.height, 768)
  assert.equal(p.steps, 20)
  assert.equal(p.cfg, 7)
  assert.equal(p.seed, 12345)
  assert.equal(p.sampler, 'euler')
  assert.equal(p.scheduler, 'normal')
  assert.equal(p.model, 'model.safetensors')
  assert.equal(p.nodes.samplerId, '5')
  assert.equal(p.nodes.latentId, '4')
  assert.equal(p.nodes.positiveId, '2')
  assert.equal(p.nodes.negativeId, '3')
})

test('applyWorkflowParams 只改参数，不动节点 id 与连线', () => {
  const p = extractWorkflowParams(GRAPH)
  const next = applyWorkflowParams(GRAPH, {
    ...p,
    prompt: 'a dog', width: 800, steps: 30, cfg: 4.5, seed: 999,
  })
  assert.equal(next['2'].inputs.text, 'a dog')
  assert.equal(next['3'].inputs.text, 'blurry, lowres')
  assert.equal(next['4'].inputs.width, 800)          // 800 按 16 对齐 → 800
  assert.equal(next['4'].inputs.height, 768)
  assert.equal(next['5'].inputs.steps, 30)
  assert.equal(next['5'].inputs.cfg, 4.5)
  assert.equal(next['5'].inputs.seed, 999)
  assert.equal(next['5'].inputs.positive[0], '2')     // 连线没变
  assert.notEqual(next, GRAPH)                          // 返回副本，不改原图
  assert.equal(GRAPH['2'].inputs.text, 'a cat')
})

test('applyWorkflowParams 指定 samplerId 时只改目标采样器（k124 多采样器）', () => {
  // 两个采样器共用一张图：extract 默认认第一个，但前端选中第二个时只应改第二个
  const graph = structuredClone(GRAPH)
  graph['6'] = {
    class_type: 'KSampler',
    inputs: {
      seed: 777, steps: 15, cfg: 5, sampler_name: 'ddim', scheduler: 'simple',
      positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0], model: ['1', 0],
    },
  }
  const next = applyWorkflowParams(graph, {
    nodes: { samplerId: '6' },
    steps: 40, cfg: 3.2, seed: 888, sampler: 'euler', scheduler: 'karras',
  })
  // 目标节点被改
  assert.equal(next['6'].inputs.steps, 40)
  assert.equal(next['6'].inputs.cfg, 3.2)
  assert.equal(next['6'].inputs.seed, 888)
  assert.equal(next['6'].inputs.sampler_name, 'euler')
  assert.equal(next['6'].inputs.scheduler, 'karras')
  // 非目标采样器原样保留
  assert.equal(next['5'].inputs.steps, 20)
  assert.equal(next['5'].inputs.cfg, 7)
  assert.equal(next['5'].inputs.seed, 12345)
  assert.equal(next['5'].inputs.sampler_name, 'euler')
  // 原图未被改动
  assert.equal(graph['6'].inputs.steps, 15)
  assert.notEqual(next, graph)
})

test('applyWorkflowParams 对 KSamplerAdvanced 写 noise_seed 而非 seed（k124）', () => {
  const graph = structuredClone(GRAPH)
  graph['5'] = {
    class_type: 'KSamplerAdvanced',
    inputs: {
      noise_seed: 111, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal',
      add_noise: 'enable', start_at_step: 0, end_at_step: 20, return_with_leftover_noise: 'disable',
      positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0], model: ['1', 0],
    },
  }
  const p = extractWorkflowParams(graph)
  assert.equal(p.seed, 111, 'extract 应读取 noise_seed')
  const next = applyWorkflowParams(graph, { nodes: { samplerId: '5' }, seed: 222, steps: 25 })
  assert.equal(next['5'].inputs.noise_seed, 222)
  assert.equal(next['5'].inputs.steps, 25)
  assert.equal('seed' in next['5'].inputs, false, '不应凭空添加 seed 键')
})

test('applyNodeEdits 按 nodeId 写任意节点参数，不动连线/其他节点/原图', () => {
  const graph = structuredClone(GRAPH)
  graph['6'] = {
    class_type: 'KSampler',
    inputs: {
      seed: 777, steps: 15, cfg: 5, sampler_name: 'ddim', scheduler: 'simple',
      positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0], model: ['1', 0],
    },
  }
  const next = applyNodeEdits(graph, {
    '6': { steps: 40, sampler_name: 'euler' },
    '2': { text: 'a dog' },
    '4': { width: 800 },
    '99': { steps: 999 },                       // 不存在的节点跳过
    '5': { positive: ['6', 0], steps: null },   // 连线 / null 跳过
    '3': { text: { nested: 1 }, cfg: NaN },     // 对象 / 非有限数跳过
  })
  assert.equal(next['6'].inputs.steps, 40)
  assert.equal(next['6'].inputs.sampler_name, 'euler')
  assert.equal(next['6'].inputs.cfg, 5)
  assert.deepEqual(next['6'].inputs.positive, ['2', 0])
  assert.equal(next['2'].inputs.text, 'a dog')
  assert.deepEqual(next['2'].inputs.clip, ['1', 1])
  assert.equal(next['4'].inputs.width, 800)
  assert.equal(next['5'].inputs.steps, 20)
  assert.deepEqual(next['5'].inputs.positive, ['2', 0])
  assert.equal(next['3'].inputs.text, 'blurry, lowres')
  assert.equal('99' in next, false)
  assert.equal(graph['6'].inputs.steps, 15, '原图不变')
  assert.notEqual(next, graph)
})

test('applyWorkflowParams 改已有 LoRA 节点的名字与强度', () => {
  const graph = structuredClone(GRAPH)
  graph['6'] = { class_type: 'LoraLoader', inputs: { lora_name: 'old.safetensors', strength_model: 1, strength_clip: 1, model: ['1', 0], clip: ['1', 1] } }
  const p = extractWorkflowParams(graph)
  assert.equal(p.lora.length, 1)
  const next = applyWorkflowParams(graph, {
    ...p,
    lora: [{ id: '6', name: 'new.safetensors', strengthModel: 0.7, strengthClip: 0.6 }],
  })
  assert.equal(next['6'].inputs.lora_name, 'new.safetensors')
  assert.equal(next['6'].inputs.strength_model, 0.7)
  assert.equal(next['6'].inputs.strength_clip, 0.6)
})

test('applyWorkflowParams 增删 LoRA 时重建 model/clip 链并保持连线', () => {
  // 基座 checkpoint → LoraLoader → KSampler/CLIPTextEncode 的标准链
  const graph = structuredClone(GRAPH)
  graph['6'] = {
    class_type: 'LoraLoader',
    inputs: { lora_name: 'a.safetensors', strength_model: 1, strength_clip: 1, model: ['1', 0], clip: ['1', 1] },
  }
  graph['2'].inputs.clip = ['6', 1]
  graph['3'].inputs.clip = ['6', 1]
  graph['5'].inputs.model = ['6', 0]
  const p = extractWorkflowParams(graph)
  assert.equal(p.lora.length, 1)

  // 加一个 LoRA（新项无 id），应插两个节点：链头指向基座，链尾接回消费者
  const added = applyWorkflowParams(graph, {
    ...p,
    lora: [
      { id: '6', name: 'a.safetensors', strengthModel: 1, strengthClip: 1 },
      { id: '', name: 'b.safetensors', strengthModel: 0.6, strengthClip: 0.7 },
    ],
  })
  const loraIds = Object.keys(added).filter((id) => added[id].class_type === 'LoraLoader')
  assert.equal(loraIds.length, 2, '应有两个 LoRA 节点')
  const newId = loraIds.find((id) => added[id].inputs.lora_name === 'b.safetensors')
  assert.ok(newId)
  assert.deepEqual(added[newId].inputs.model, ['6', 0], '新 LoRA 接在旧 LoRA 之后')
  assert.equal(added[newId].inputs.strength_model, 0.6)
  assert.equal(added[newId].inputs.strength_clip, 0.7)
  assert.deepEqual(added['5'].inputs.model, [newId, 0], 'KSampler.model 改指向新链尾')
  assert.deepEqual(added['2'].inputs.clip, [newId, 1], 'CLIP.clip 改指向新链尾')

  // 全删 LoRA，应退回基座 checkpoint，消费者直连 ['1',0] / ['1',1]
  const removed = applyWorkflowParams(graph, { ...p, lora: [] })
  const loraAfter = Object.keys(removed).filter((id) => removed[id].class_type === 'LoraLoader')
  assert.equal(loraAfter.length, 0, 'LoRA 节点应全删')
  assert.deepEqual(removed['5'].inputs.model, ['1', 0], 'KSampler.model 退回基座')
  assert.deepEqual(removed['2'].inputs.clip, ['1', 1], 'CLIP.clip 退回基座')
  // 原图不被修改
  assert.ok(graph['6'], '原图仍有原 LoRA 节点')
})

test('safeFilename 拒绝路径穿越与绝对路径', () => {
  assert.equal(safeFilename('ComfyUI_00001.png'), 'ComfyUI_00001.png')
  assert.equal(safeFilename('../secret.png'), '')
  assert.equal(safeFilename('a/b.png'), '')
  assert.equal(safeFilename('C:\\x.png'), '')
  assert.equal(safeFilename(''), '')
})

// ── 旁侧索引 ──────────────────────────────────────────────────────────────

async function withTempRoot(fn) {
  const root = await mkdtemp(join(tmpdir(), 'k91-ws-'))
  try { return await fn(root) } finally { await rm(root, { recursive: true, force: true }) }
}

test('索引：append / findByPromptId / findByFilename / recent，坏行跳过', async () => {
  await withTempRoot(async (root) => {
    const store = createWorkspaceStore({ root })
    await store.append({
      promptId: 'p1', graph: GRAPH, params: extractWorkflowParams(GRAPH),
      files: [{ filename: 'a.png', type: 'output', subfolder: '' }], title: 'first',
    })
    await store.append({
      promptId: 'p2', graph: GRAPH, params: extractWorkflowParams(GRAPH),
      files: [{ filename: 'b.png', type: 'output', subfolder: 'dsh' }], title: 'second',
    })
    assert.equal((await store.findByPromptId('p1'))?.title, 'first')
    assert.equal((await store.findByFilename('b.png'))?.promptId, 'p2')
    assert.equal((await store.findByFilename('nope.png')), null)
    assert.deepEqual((await store.recent(5)).map((e) => e.promptId), ['p2', 'p1'])

    // 写入一条半截坏行，readAll 应跳过它
    const file = await store.indexPath()
    const text = await readFile(file, 'utf8')
    await writeFile(file, `${text}{"promptId":"broken"\n`, 'utf8')
    assert.equal(await store.findByPromptId('broken'), null)
    assert.equal((await store.findByPromptId('p1'))?.title, 'first')
  })
})

test('索引：并发 append 20 条不丢记录（写锁串行化）', async () => {
  await withTempRoot(async (root) => {
    const store = createWorkspaceStore({ root })
    // 同时发起 20 个 append；无锁时 read-modify-write 会互相覆盖，最终只剩几条。
    await Promise.all(Array.from({ length: 20 }, (_, i) =>
      store.append({ promptId: `p${i}`, graph: GRAPH, files: [] })))
    const all = await store.recent(2000)
    const ids = new Set(all.map((e) => e.promptId))
    assert.equal(ids.size, 20, `并发 append 后应保留全部 20 条，实际 ${ids.size} 条`)
  })
})

test('索引：并发 append 与 updateFiles 混跑不丢图', async () => {
  await withTempRoot(async (root) => {
    const store = createWorkspaceStore({ root })
    await store.append({ promptId: 'base', graph: GRAPH, files: [] })
    const ops = []
    for (let i = 0; i < 15; i += 1) {
      ops.push(store.append({ promptId: `p${i}`, graph: GRAPH, files: [] }))
      ops.push(store.updateFiles('base', [{ filename: `img${i}.png`, type: 'output', subfolder: '' }]))
    }
    await Promise.all(ops)
    const base = await store.findByPromptId('base')
    // base 的 files 累积合并，不该被并发的 append 覆盖成空或只剩一两张
    assert.ok(base.files.length >= 10, `base 应累积多张图，实际 ${base.files.length} 张`)
    assert.equal((await store.recent(2000)).length, 16)
  })
})

test('索引：maxRecords 默认 2000 不裁剪，自定义值超限后裁剪最旧记录且不坏索引', async () => {
  await withTempRoot(async (root) => {
    // 默认：3 条以内不裁剪，且写入顺序保留
    const loose = createWorkspaceStore({ root })
    for (let i = 0; i < 3; i += 1) {
      await loose.append({ promptId: `d${i}`, graph: GRAPH, files: [], createdAt: new Date(2026, 0, i + 1).toISOString() })
    }
    assert.equal((await loose.recent(10)).length, 3)

    // 自定义 maxRecords=2：塞 5 条（createdAt 递增），只留最新 2 条
    const tight = createWorkspaceStore({ root, maxRecords: 2 })
    for (let i = 0; i < 5; i += 1) {
      await tight.append({ promptId: `t${i}`, graph: GRAPH, files: [], createdAt: new Date(2026, 0, i + 1).toISOString() })
    }
    const kept = (await tight.recent(10)).map((e) => e.promptId).sort()
    assert.deepEqual(kept, ['t3', 't4'], '超出 maxRecords 应只留最新 2 条')
    // 索引不坏：新记录仍可查，裁剪不会产生坏行
    assert.equal((await tight.findByPromptId('t4'))?.promptId, 't4')
    assert.equal(await tight.findByPromptId('t0'), null, '最旧的 t0 应已被裁剪')

    // 并发写 + 裁剪：仍不丢最新记录、不产生坏行
    const conc = createWorkspaceStore({ root: `${root}-conc`, maxRecords: 4 })
    await Promise.all(Array.from({ length: 12 }, (_, i) =>
      conc.append({ promptId: `c${i}`, graph: GRAPH, files: [], createdAt: new Date(2026, 0, i + 1).toISOString() })))
    const concKept = (await conc.recent(20)).map((e) => e.promptId).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    assert.equal(concKept.length, 4, '并发裁剪后应恰剩 4 条')
    assert.deepEqual(concKept, ['c8', 'c9', 'c10', 'c11'], '应只留 createdAt 最新的 4 条')
  })
})

test('索引：updateFiles 去重合并，覆盖同文件名', async () => {
  await withTempRoot(async (root) => {
    const store = createWorkspaceStore({ root })
    await store.append({ promptId: 'p1', graph: GRAPH, files: [{ filename: 'a.png', type: 'output', subfolder: '' }] })
    await store.updateFiles('p1', [
      { filename: 'a.png', type: 'output', subfolder: '' },
      { filename: 'b.png', type: 'output', subfolder: '' },
    ])
    const hit = await store.findByPromptId('p1')
    assert.equal(hit.files.length, 2)
    assert.equal(await store.updateFiles('missing', [{ filename: 'x.png' }]), false)
  })
})

test('removeImage：删磁盘文件 + 摘索引 + 记入删除名单（含子目录）', async () => {
  await withTempRoot(async (root) => {
    const store = createWorkspaceStore({ root })
    const sub = join(root, 'dsh')
    await mkdir(sub, { recursive: true })
    await writeFile(join(root, 'a.png'), 'A')
    await writeFile(join(sub, 'b.png'), 'B')
    await store.append({ promptId: 'p1', graph: GRAPH, files: [
      { filename: 'a.png', type: 'output', subfolder: '' },
      { filename: 'b.png', type: 'output', subfolder: 'dsh' },
    ] })
    const r1 = await store.removeImage({ filename: 'a.png', type: 'output', subfolder: '' })
    assert.equal(r1.ok, true)
    assert.equal(r1.removedFile, true)
    assert.equal(r1.removedFromIndex, true)
    assert.equal((await store.findByPromptId('p1')).files.length, 1)

    const r2 = await store.removeImage({ filename: 'b.png', type: 'output', subfolder: 'dsh' })
    assert.equal(r2.ok, true)
    assert.equal((await store.findByPromptId('p1')).files.length, 0)
    // 删除名单把两条都记下了，快照据此过滤 history 回写
    const keys = await store.deletedKeys()
    assert.ok(keys.has('output||a.png'))
    assert.ok(keys.has('output|dsh|b.png'))

    // 再删一次：文件已不在，仍返回 ok（幂等），索引不会重复减
    const again = await store.removeImage({ filename: 'a.png', type: 'output', subfolder: '' })
    assert.equal(again.ok, true)
    assert.equal(again.missingFile, true)
  })
})

test('removeImage：拒绝路径穿越与非法文件名', async () => {
  await withTempRoot(async (root) => {
    const store = createWorkspaceStore({ root })
    assert.equal((await store.removeImage({ filename: '../secret.png' })).ok, false)
    assert.equal((await store.removeImage({ filename: 'a/b.png' })).ok, false)
    assert.equal((await store.removeImage({ filename: '' })).ok, false)
    assert.equal((await store.removeImage({ filename: 'x.png', subfolder: '../evil' })).ok, false)
  })
})

// ── 反查 ──────────────────────────────────────────────────────────────────

test('resolveWorkflow：索引命中优先，不碰 ComfyUI 历史', async () => {
  await withTempRoot(async (root) => {
    const store = createWorkspaceStore({ root })
    await store.append({ promptId: 'p1', graph: GRAPH, params: extractWorkflowParams(GRAPH), files: [{ filename: 'a.png', type: 'output', subfolder: '' }] })
    let historyCalled = false
    const client = {
      historyEntry: async () => { historyCalled = true; return null },
      history: async () => { historyCalled = true; return [] },
    }
    const result = await resolveWorkflow({ store, client, promptId: 'p1' })
    assert.equal(result.ok, true)
    assert.equal(result.source, 'index')
    assert.equal(result.promptId, 'p1')
    assert.equal(result.params.prompt, 'a cat')
    assert.equal(historyCalled, false)
  })
})

test('resolveWorkflow：索引没命中时走 history 兜底，按文件名找到 prompt', async () => {
  await withTempRoot(async (root) => {
    const store = createWorkspaceStore({ root })
    const client = {
      history: async () => [{ promptId: 'h1', entry: { prompt: [0, GRAPH, {}], outputs: { '9': { images: [{ filename: 'from-history.png', type: 'output' }] } } } }],
      historyEntry: async (id) => (id === 'h1' ? { prompt: [0, GRAPH, {}], outputs: {} } : null),
    }
    const byFile = await resolveWorkflow({ store, client, filename: 'from-history.png' })
    assert.equal(byFile.ok, true)
    assert.equal(byFile.source, 'history')
    assert.equal(byFile.promptId, 'h1')
    assert.equal(byFile.params.prompt, 'a cat')

    const byId = await resolveWorkflow({ store, client, promptId: 'h1' })
    assert.equal(byId.ok, true)
    assert.equal(byId.params.steps, 20)
  })
})

test('resolveWorkflow：查不到给可读提示，不抛错', async () => {
  const client = { historyEntry: async () => null, history: async () => [] }
  const byId = await resolveWorkflow({ client, promptId: 'missing-id' })
  assert.equal(byId.ok, false)
  assert.match(byId.reason, /missing-id/)
  const byFile = await resolveWorkflow({ client, filename: 'gone.png' })
  assert.equal(byFile.ok, false)
  assert.match(byFile.reason, /gone\.png/)
  const nothing = await resolveWorkflow({ client })
  assert.equal(nothing.ok, false)
})

// ── 路由注册与行为 ────────────────────────────────────────────────────────

function startFakeComfy(options = {}) {
  const promptIds = []
  // historyWithImage=true 时 /history 返回一条带产出图的记录，模拟「换了电脑、没有旁侧索引」。
  const historyWithImage = !!options.historyWithImage
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (req.method === 'GET' && url.pathname === '/system_stats') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ system: { argv: ['/tmp/ComfyUI/main.py'] } }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/queue') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ queue_running: [[1, 'run-1', {}]], queue_pending: [[2, 'wait-1', {}]] }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/models/loras') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify([{ name: 'detail_tuner.safetensors' }, { name: 'film.safetensors' }]))
      return
    }
    if (req.method === 'GET' && url.pathname === '/object_info/KSampler') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        KSampler: { input: { required: {
          sampler_name: [['euler', 'dpmpp_2m', 'ddim'], ''],
          scheduler: [['simple', 'karras', 'normal'], ''],
        } } },
      }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/jobs') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jobs: [{ id: 'run-1', status: 'completed' }, { id: 'wait-1', status: 'pending' }] }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/prompt') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        promptIds.push(JSON.parse(body))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ prompt_id: `fake-${promptIds.length}`, number: promptIds.length }))
      })
      return
    }
    if (req.method === 'GET' && url.pathname.startsWith('/history/')) {
      const id = decodeURIComponent(url.pathname.slice('/history/'.length))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(id === 'hist-1' ? { 'hist-1': { prompt: [0, GRAPH, {}], outputs: {} } } : {}))
      return
    }
    if (req.method === 'GET' && url.pathname === '/history') {
      res.writeHead(200, { 'content-type': 'application/json' })
      const hist = historyWithImage
        ? { 'hist-img': { prompt: [0, GRAPH, {}], outputs: { '9': { images: [{ filename: 'from-history.png', type: 'output', subfolder: 'dsh' }] } } } }
        : {}
      res.end(JSON.stringify(hist))
      return
    }
    if (req.method === 'GET' && url.pathname === '/view') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(png)
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        promptIds,
        close: () => new Promise((done) => server.close(done)),
      })
    })
  })
}

function routeOf(routes, path) {
  return routes.find((r) => r.path === path)
}

test('5 条 workspace 路由都注册上', () => {
  const fake = createFakeCtx()
  plugin.apply(fake.ctx, {})
  for (const path of [
    '/api/comfyui/workspace/snapshot',
    '/api/comfyui/workspace/workflow',
    '/api/comfyui/workspace/image',
    '/api/comfyui/workspace/submit',
    '/api/comfyui/workspace/delete',
  ]) {
    assert.ok(routeOf(fake.routes, path), `缺路由 ${path}`)
  }
})

test('snapshot 路由：返回在线状态 / 队列 / jobs / 最近生成', async () => {
  const comfy = await startFakeComfy()
  try {
    await withTempRoot(async (root) => {
      const fake = createFakeCtx()
      plugin.apply(fake.ctx, { baseUrl: comfy.baseUrl, outputRoot: root })
      const route = routeOf(fake.routes, '/api/comfyui/workspace/snapshot')
      const res = await route.fetch(new Request('http://x/api/comfyui/workspace/snapshot'))
      const data = await res.json()
      assert.equal(data.ok, true)
      assert.equal(data.online, true)
      assert.equal(data.queue.running.length, 1)
      assert.equal(data.queue.pending.length, 1)
      assert.equal(data.jobs.length, 2)
      assert.equal(data.baseUrl, comfy.baseUrl)
      assert.deepEqual(data.samplers, ['euler', 'dpmpp_2m', 'ddim'])
      assert.deepEqual(data.schedulers, ['simple', 'karras', 'normal'])
      assert.equal(data.loras.length, 2)
      assert.equal(data.loras[0].name, 'detail_tuner.safetensors')
    })
  } finally { await comfy.close() }
})

test('snapshot 路由：没有旁侧索引时把 history 里有图的任务合成进 generated（换了电脑也能看产出图）', async () => {
  const comfy = await startFakeComfy({ historyWithImage: true })
  try {
    await withTempRoot(async (root) => {
      const fake = createFakeCtx()
      plugin.apply(fake.ctx, { baseUrl: comfy.baseUrl, outputRoot: root })
      const route = routeOf(fake.routes, '/api/comfyui/workspace/snapshot')
      const res = await route.fetch(new Request('http://x/api/comfyui/workspace/snapshot'))
      const data = await res.json()
      // 索引为空，generated 也应从 history 补出这条带图的记录。
      assert.equal(data.generated.length, 1)
      const rec = data.generated[0]
      assert.equal(rec.promptId, 'hist-img')
      assert.equal(rec.source, 'history')
      assert.equal(rec.files[0].filename, 'from-history.png')
      assert.equal(rec.params.prompt, 'a cat')
      assert.equal(rec.params.steps, 20)
      // 队列 jobs 也带上同一张图，三处共用同一数据源。
      const withImg = data.jobs.find((j) => Array.isArray(j.images) && j.images.length)
      if (withImg) assert.equal(withImg.images[0].filename, 'from-history.png')
    })
  } finally { await comfy.close() }
})

test('workflow 路由：按 prompt_id 反查历史里的完整工作流', async () => {
  const comfy = await startFakeComfy()
  try {
    await withTempRoot(async (root) => {
      const fake = createFakeCtx()
      plugin.apply(fake.ctx, { baseUrl: comfy.baseUrl, outputRoot: root })
      const route = routeOf(fake.routes, '/api/comfyui/workspace/workflow')
      const hit = await route.fetch(new Request('http://x/api/comfyui/workspace/workflow?promptId=hist-1'))
      const data = await hit.json()
      assert.equal(data.ok, true)
      assert.equal(data.source, 'history')
      assert.equal(data.params.prompt, 'a cat')
      assert.equal(data.params.steps, 20)

      const miss = await route.fetch(new Request('http://x/api/comfyui/workspace/workflow?promptId=nope'))
      const bad = await miss.json()
      assert.equal(bad.ok, false)
      assert.match(bad.reason, /nope/)

      const empty = await route.fetch(new Request('http://x/api/comfyui/workspace/workflow'))
      assert.equal(empty.status, 400)
    })
  } finally { await comfy.close() }
})

test('image 路由：代理 ComfyUI 产出图，拒绝路径穿越', async () => {
  const comfy = await startFakeComfy()
  try {
    await withTempRoot(async (root) => {
      const fake = createFakeCtx()
      plugin.apply(fake.ctx, { baseUrl: comfy.baseUrl, outputRoot: root })
      const route = routeOf(fake.routes, '/api/comfyui/workspace/image')
      const ok = await route.fetch(new Request('http://x/api/comfyui/workspace/image?filename=a.png'))
      assert.equal(ok.status, 200)
      assert.equal(ok.headers.get('content-type'), 'image/png')
      const bad = await route.fetch(new Request('http://x/api/comfyui/workspace/image?filename=..%2Fsecret.png'))
      assert.equal(bad.status, 400)
    })
  } finally { await comfy.close() }
})

test('submit 路由：图上改参后写回工作流再提交，并记入索引', async () => {  const comfy = await startFakeComfy()
  try {
    await withTempRoot(async (root) => {
      const fake = createFakeCtx()
      plugin.apply(fake.ctx, { baseUrl: comfy.baseUrl, outputRoot: root })
      const route = routeOf(fake.routes, '/api/comfyui/workspace/submit')
      const res = await route.fetch(new Request('http://x/api/comfyui/workspace/submit', {
        method: 'POST',
        body: JSON.stringify({
          graph: GRAPH,
          params: { prompt: 'edited prompt', width: 512, steps: 12, seed: 42 },
        }),
      }))
      const data = await res.json()
      assert.equal(data.ok, true)
      assert.equal(data.promptId, 'fake-1')
      assert.equal(comfy.promptIds.length, 1)
      // 提交上去的图里，提示词/尺寸/步数已改，连线仍在
      const submitted = comfy.promptIds[0]
      const nodes = submitted?.prompt ?? submitted
      assert.ok(JSON.stringify(nodes).includes('edited prompt'))

      const store = createWorkspaceStore({ root })
      const recorded = await store.findByPromptId('fake-1')
      assert.ok(recorded, '索引里应有这条记录')
      assert.equal(recorded.params.prompt, 'edited prompt')

      const bad = await route.fetch(new Request('http://x/api/comfyui/workspace/submit', {
        method: 'POST', body: '{}',
      }))
      assert.equal(bad.status, 400)
    })
  } finally { await comfy.close() }
})

test('delete 路由：删磁盘图 + 摘索引，快照刷新不再回显已删图', async () => {
  const comfy = await startFakeComfy({ historyWithImage: true })
  try {
    await withTempRoot(async (root) => {
      const fake = createFakeCtx()
      plugin.apply(fake.ctx, { baseUrl: comfy.baseUrl, outputRoot: root })
      // 先造一张已索引的图
      const store = createWorkspaceStore({ root })
      const sub = join(root, 'dsh')
      await mkdir(sub, { recursive: true })
      await writeFile(join(sub, 'gone.png'), 'X')
      await store.append({ promptId: 'del-1', graph: GRAPH, files: [{ filename: 'gone.png', type: 'output', subfolder: 'dsh' }] })

      const route = routeOf(fake.routes, '/api/comfyui/workspace/delete')
      const ok = await route.fetch(new Request('http://x/api/comfyui/workspace/delete', {
        method: 'POST',
        body: JSON.stringify({ filename: 'gone.png', subfolder: 'dsh', type: 'output' }),
      }))
      const data = await ok.json()
      assert.equal(data.ok, true)
      assert.equal(data.removedFile, true)

      // 索引里这条记录的 files 已空
      assert.equal((await store.findByPromptId('del-1')).files.length, 0)

      // 已删名单记下后，即使 history 里还有这张图，快照也不会把它补回来
      const snapRoute = routeOf(fake.routes, '/api/comfyui/workspace/snapshot')
      const snap = await (await snapRoute.fetch(new Request('http://x/api/comfyui/workspace/snapshot'))).json()
      const names = snap.generated.flatMap((r) => (r.files ?? []).map((f) => f.filename))
      assert.ok(!names.includes('gone.png'), '已删的图不应出现在快照里')

      // 非法文件名直接 400
      const bad = await route.fetch(new Request('http://x/api/comfyui/workspace/delete', {
        method: 'POST', body: JSON.stringify({ filename: '../secret.png' }),
      }))
      assert.equal(bad.status, 400)
    })
  } finally { await comfy.close() }
})

test('删除路由：索引里没有、只靠 history 合成的图也能删掉，刷新不再复活', async () => {
  // 回归：historyToRecord 合成的记录此前没过 filterDeleted，删掉后下次刷新又被合成回来。
  const comfy = await startFakeComfy({ historyWithImage: true })
  try {
    await withTempRoot(async (root) => {
      const fake = createFakeCtx()
      plugin.apply(fake.ctx, { baseUrl: comfy.baseUrl, outputRoot: root })

      // 前置：索引为空，快照靠 /history 合成出 from-history.png
      const snapRoute = routeOf(fake.routes, '/api/comfyui/workspace/snapshot')
      const before = await (await snapRoute.fetch(new Request('http://x/api/comfyui/workspace/snapshot'))).json()
      const beforeNames = before.generated.flatMap((r) => (r.files ?? []).map((f) => f.filename))
      assert.ok(beforeNames.includes('from-history.png'), '前置条件：合成记录应出现在快照里')

      // 删掉这张只存在于 history 的图（磁盘上没有也无所谓，删名单要记下）
      const route = routeOf(fake.routes, '/api/comfyui/workspace/delete')
      const res = await route.fetch(new Request('http://x/api/comfyui/workspace/delete', {
        method: 'POST',
        body: JSON.stringify({ filename: 'from-history.png', subfolder: 'dsh', type: 'output' }),
      }))
      assert.equal((await res.json()).ok, true)

      // 刷新：合成记录必须被过滤掉，不能复活
      const after = await (await snapRoute.fetch(new Request('http://x/api/comfyui/workspace/snapshot'))).json()
      const afterNames = after.generated.flatMap((r) => (r.files ?? []).map((f) => f.filename))
      assert.ok(!afterNames.includes('from-history.png'), '删掉后不应被 history 合成记录复活')
    })
  } finally { await comfy.close() }
})
