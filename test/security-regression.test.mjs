/**
 * security-regression.test.mjs —— 第三阶段验收要求的 5 项安全专项回归测试
 * ============================================================================
 * 逐项钉住「独立验收报告」里点名的、此前只有源码修复、没有专项回归测试的行为：
 *   1. workspace-store 原子写失败后，旧索引仍在且无错误残留（.tmp 清理）；
 *   2. 删除图片时 junction / 符号链接不能绕过 output 根目录限制；
 *   3. store_graph=false 时，提示词原文不会写入知识库（editable_parameters 哈希化）；
 *   4. HTTP 响应体超限时，正确中止读取并返回明确错误（TOO_LARGE）；
 *   5. remove 与 upsert / list 并发执行后，知识库索引仍然一致。
 * 全部用 mkdtemp 临时目录 + 假 fetch，不碰真实 ComfyUI / 真实知识库。
 * ============================================================================
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, symlink, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createWorkspaceStore } from '../lib/workspace-store.mjs'
import { createWorkflowKnowledgeStore } from '../lib/workflow-knowledge-store.mjs'
import { ComfyError, createClient } from '../lib/comfy.mjs'
import { createExec, createFakeCtx } from './helpers/fake-ctx.mjs'

const plugin = await import('../index.js')

async function withTemp(prefix, fn) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  try { await fn(root) } finally { await rm(root, { recursive: true, force: true }) }
}

const GRAPH = {
  1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'model.safetensors' } },
  2: { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['1', 1] } },
  3: { class_type: 'KSampler', inputs: { seed: 7, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal' } },
}

// ── 1. 原子写失败：旧索引仍在，且无 .tmp 残留 ─────────────────────────────

test('workspace-store：写入目标 root 失效时 append 返回 false，旧索引仍可读且无 .tmp 残留', async () => {
  await withTemp('atomic-fail-', async (root) => {
    // 先正常写一条，建立旧索引。
    const store = createWorkspaceStore({ root })
    await store.append({ promptId: 'p1', graph: GRAPH, files: [] })
    assert.equal((await store.findByPromptId('p1'))?.promptId, 'p1')

    // 模拟「ComfyUI output 根暂时解析不到」的失败场景：getRoot 之后返回空串。
    // writeAll 拿不到文件路径会返回 false（不 throw），旧索引文件原样保留。
    const failing = createWorkspaceStore({ getRoot: async () => '' })
    const wrote = await failing.append({ promptId: 'p2', graph: GRAPH, files: [] })
    assert.equal(wrote, false)

    // 旧索引没被破坏，p1 仍在。
    const after = await store.findByPromptId('p1')
    assert.equal(after?.promptId, 'p1')

    // _dsh_meta 里只有索引与删除名单，没有任何 .tmp 残留（原子写成功/失败都不留半截文件）。
    const metaDir = join(root, '_dsh_meta')
    const names = await readdir(metaDir)
    const tmpLeftover = names.filter((n) => n.endsWith('.tmp'))
    assert.deepEqual(tmpLeftover, [], `不应有 .tmp 残留：${tmpLeftover.join(', ')}`)
  })
})

// ── 2. junction / 符号链接不能绕过 output 根目录 ───────────────────────────

test('removeImage：subfolder 是 junction/符号链接指向 output 外时拒绝删除', async (t) => {
  await withTemp('rm-link-root-', async (root) => {
    // outside 与 root 平级，不是 root 的子目录；victim.png 是 root 外真实要保护的文件。
    const outside = root + '-outside'
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'victim.png'), 'PROTECTED')

    const link = join(root, 'sub')
    try {
      await symlink(outside, link, 'junction')
    } catch (error) {
      // 环境不支持 junction/符号链接时显式跳过（与现有 security.test 的符号链接测试一致）。
      t.skip(`本环境无法创建 junction/符号链接：${error?.code ?? error}`)
      return
    }

    const store = createWorkspaceStore({ root })
    const result = await store.removeImage({ filename: 'victim.png', subfolder: 'sub', type: 'output' })
    assert.equal(result.ok, false)
    assert.match(result.reason, /不在 output 目录内/)
    // 越界文件必须仍然存在。
    assert.equal(await readFile(join(outside, 'victim.png'), 'utf8'), 'PROTECTED')
  })
})

// ── 3. store_graph=false 时提示词原文不写知识库 ────────────────────────────

test('comfy_learn store_graph=false：提示词原文不落盘，editable_parameters 值被哈希化', async () => {
  await withTemp('privacy-storegraph-', async (root) => {
    const fake = createFakeCtx()
    plugin.apply(fake.ctx, { outputRoot: root, baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 }, { defaultKnowledgeDir: root })
    const tool = fake.tools.get('comfy_learn')
    const secretPrompt = '独门配方 SK-TOP-SECRET-1234567890 一个女孩'
    const g = {
      1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'model.safetensors' } },
      2: { class_type: 'CLIPTextEncode', inputs: { text: secretPrompt, clip: ['1', 1] } },
      3: { class_type: 'KSampler', inputs: { seed: 7, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal' } },
    }
    const learned = await tool.execute({
      action: 'learn', graph: g, name: '脱敏快照', store_graph: false,
    }, createExec())
    const id = learned.text.match(/workflow_id: (wf_[0-9a-f]+)/)[1]

    const store = createWorkflowKnowledgeStore({ getKbDir: async () => root })
    const record = await store.get(id)
    // store_graph=false 时不该有 graph 快照。
    assert.equal(record.graph_storage.mode, 'reference-only')
    assert.equal(record.graph_storage.graph, undefined)
    // 整个档案 JSON 里绝不能出现提示词原文。
    const flat = JSON.stringify(record)
    assert.ok(!flat.includes('SK-TOP-SECRET-1234567890'), '提示词原文泄露')
    assert.ok(!flat.includes('独门配方'), '提示词中文原文泄露')
    // editable_parameters 里那条 text 的值必须被哈希化脱敏，而不是原文。
    const textParam = (record.inspection?.editable_parameters ?? []).find((p) => p.param === 'text')
    assert.ok(textParam, '应有 text 可改参数')
    assert.match(textParam.value, /^\[提示词已脱敏:[0-9a-f]{8}\]$/)
  })
})

// ── 4. HTTP 响应体超限：正确中止并返回 TOO_LARGE ──────────────────────────

test('comfy.mjs：Content-Length 超限时立即抛 TOO_LARGE，不读 body', async () => {
  const original = globalThis.fetch
  try {
    let bodyRead = false
    const big = new Response(new Uint8Array(10), { headers: { 'content-length': '999999999' } })
    globalThis.fetch = async () => {
      // 用 proxy 观察 body 是否被读取：Content-Length 预检就该直接拒绝，不该碰 body。
      return new Proxy(big, {
        get(target, prop) {
          if (prop === 'body') { bodyRead = true }
          return target[prop]
        },
      })
    }
    const client = createClient({ baseUrl: 'http://x', maxResponseBytes: 1024 })
    await assert.rejects(
      () => client.systemStats(),
      (error) => error instanceof ComfyError && error.code === 'TOO_LARGE' && /过大/.test(error.message),
    )
    assert.equal(bodyRead, false, 'Content-Length 预检就该直接拒绝，不该展开 body')
  } finally {
    globalThis.fetch = original
  }
})

test('comfy.mjs：无 Content-Length 的流式超限在读取中中止并抛 TOO_LARGE', async () => {
  const original = globalThis.fetch
  try {
    // 不带 content-length 的大响应：只能靠流式读取时计数发现超限。
    globalThis.fetch = async () => new Response(new Uint8Array(4096))
    const client = createClient({ baseUrl: 'http://x', maxResponseBytes: 100 })
    await assert.rejects(
      () => client.systemStats(),
      (error) => error instanceof ComfyError && error.code === 'TOO_LARGE' && /过大/.test(error.message),
    )
  } finally {
    globalThis.fetch = original
  }
})

// ── 5. remove 与 upsert / list 并发后知识库索引一致 ────────────────────────

function makeRecord(id) {
  return {
    schema_version: 1,
    workflow_id: id,
    name: `工作流 ${id}`,
    description: '',
    tags: [],
    fingerprints: { source_hash: `h-${id}`, structure_hash: `s-${id}` },
    source: { type: 'graph', prompt_id: '', created_at: new Date().toISOString() },
    graph_storage: { mode: 'reference-only', available: false, snapshot: null },
    inspection: { format: 'api', keyNodes: [], edges: [], editable_parameters: [], diagnostics: [], subgraphs: [] },
    knowledge: { purpose: [], workflow_steps: [], use_cases: [], parameter_guidance: [], dependencies: [], limitations: [], troubleshooting: [] },
    experiences: [],
    learning_status: { analysis_status: 'analyzed', execution_status: 'never_executed', quality_status: 'unreviewed' },
    stats: { execution_completed: 0, execution_failed: 0, approved: 0, rejected: 0 },
    metadata: { revision: 1, created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
  }
}

test('知识库：remove 与 upsert / list 并发后 index 与 records 一致', async () => {
  await withTemp('kb-remove-race-', async (root) => {
    const store = createWorkflowKnowledgeStore({ getKbDir: async () => root })
    await store.init()
    // 预置 5 条。
    for (let i = 0; i < 5; i += 1) await store.upsert(makeRecord(`wf_pre${i}`))

    // 并发：一边删 wf_pre0，一边 upsert 新档案，一边 list。
    await Promise.all([
      store.remove('wf_pre0'),
      store.upsert(makeRecord('wf_new1')),
      store.upsert(makeRecord('wf_new2')),
      store.list(),
      store.list(),
    ])

    const listed = await store.list()
    const ids = listed.entries.map((e) => e.workflow_id).sort()
    assert.ok(!ids.includes('wf_pre0'), '删除的档案不应出现在 index')
    assert.deepEqual(ids, ['wf_new1', 'wf_new2', 'wf_pre1', 'wf_pre2', 'wf_pre3', 'wf_pre4'].sort())

    // records 目录与 index 一致：wf_pre0 的 .json 已删，其余 6 份都在。
    const recordsDir = await store.recordsDir()
    const files = (await readdir(recordsDir)).filter((n) => n.endsWith('.json')).sort()
    assert.deepEqual(files, ['wf_new1.json', 'wf_new2.json', 'wf_pre1.json', 'wf_pre2.json', 'wf_pre3.json', 'wf_pre4.json'])
    assert.equal(await store.get('wf_pre0'), null)
  })
})
