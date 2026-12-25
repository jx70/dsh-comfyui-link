/**
 * root-resolution.test.mjs —— 输出根推导加固 + 知识库存储根解耦与迁移
 * ============================================================================
 * 钉住：
 *   · deriveOutputRoot 支持 --output-directory / --base-directory / 绝对路径 main.py，
 *     相对 main.py 认不出时返回空串（不猜 CWD）；
 *   · resolvedOutputRoot 失败不永久缓存，设置页 volatile outputRoot 热生效；
 *   · comfy_learn 默认落插件目录内 data/workflow-knowledge，
 *     首次启用时从旧 <DSH_HOME> 默认根或 <ComfyUI output>/_dsh_meta/workflow-knowledge 复制迁移且不删旧目录；
 *   · /internal/folder_paths 反推输出根与安装根，失败静默降级到设置页点选。
 * 全部用假 ctx / 假 HTTP 服务 / 临时目录，不碰真实 ComfyUI 或 ~/.dsh。
 * ============================================================================
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createExec, createFakeCtx } from './helpers/fake-ctx.mjs'
import { Config, DEFAULT_KNOWLEDGE_DIR, deriveOutputRoot, deriveRootsFromFolderPaths } from '../index.js'
import { migrateLegacyKnowledge } from '../lib/knowledge-migration.mjs'

const plugin = await import('../index.js')
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0, 0, 0, 1])

function unwrap(value) {
  return value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
}

function json(res, value) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

test('deriveOutputRoot：只认绝对路径，且 --output-directory 覆盖 --base-directory', () => {
  assert.equal(deriveOutputRoot({ system: { argv: ['main.py', '--disable-auto-launch'] } }), '')
  assert.equal(deriveOutputRoot({ system: { argv: ['python.exe', 'main.py'] } }), '')
  assert.equal(deriveOutputRoot({ system: { argv: ['/D/ComfyUI/main.py'] } }), join('/D/ComfyUI', 'output'))
  assert.equal(deriveOutputRoot({ system: { argv: ['D:\\Comfy\\ComfyUI\\main.py'] } }), join('D:\\Comfy\\ComfyUI', 'output'))
  assert.equal(
    deriveOutputRoot({ system: { argv: ['main.py', '--base-directory', '/D/Comfy'] } }),
    join('/D/Comfy', 'output'),
  )
  assert.equal(
    deriveOutputRoot({ system: { argv: ['main.py', '--output-directory=D:\\pics', '--base-directory', '/D/Comfy'] } }),
    'D:\\pics',
  )
  assert.equal(
    deriveOutputRoot({ system: { argv: ['main.py', '--output-directory', 'relative/pics'] } }),
    '',
    '相对 CLI 值不猜，避免落到进程 CWD',
  )
})

test('Config：outputRoot 是顶层 volatile 字段，knowledgeRoot 已删除', () => {
  const value = Config({})
  assert.equal(typeof value.outputRoot?.get, 'function', 'outputRoot 不是 volatile 引用对象')
  assert.equal(unwrap(value.outputRoot), '')
  assert.equal(value.knowledgeRoot, undefined, '知识库根固定落插件目录，不该提供设置项')
})

test('migrateLegacyKnowledge：首次复制、保留旧目录、重复调用不覆盖', async () => {
  const base = await mkdtemp(join(tmpdir(), 'kb-migrate-'))
  try {
    const legacyRoot = join(base, 'old-comfy-output')
    const targetDir = join(base, 'new-kb')
    const legacyDir = join(legacyRoot, '_dsh_meta', 'workflow-knowledge')
    await mkdir(join(legacyDir, 'records'), { recursive: true })
    await writeFile(join(legacyDir, 'index.json'), '{"entries":[]}')
    await writeFile(join(legacyDir, 'records', 'wf_alpha.json'), '{"workflow_id":"wf_alpha"}')

    const first = await migrateLegacyKnowledge({ targetDir, legacyRoot: ['/nonexistent', legacyRoot] })
    assert.equal(first.migrated, true)
    assert.equal(first.count, 2)
    assert.equal(await readdir(join(legacyDir, 'records')).then((n) => n.includes('wf_alpha.json')), true, '旧目录必须保留')
    assert.equal(await readdir(join(targetDir, 'records')).then((n) => n.includes('wf_alpha.json')), true)

    await writeFile(join(targetDir, 'records', 'wf_beta.json'), '{"workflow_id":"wf_beta"}')
    const second = await migrateLegacyKnowledge({ targetDir, legacyRoot })
    assert.equal(second.migrated, false, '新根已有数据，绝不覆盖')
    assert.equal(await readdir(join(targetDir, 'records')).then((n) => n.includes('wf_beta.json')), true)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('migrateLegacyKnowledge：也认「候选本身就是知识库目录」（上一版 DSH_HOME 默认根）', async () => {
  const base = await mkdtemp(join(tmpdir(), 'kb-migrate-direct-'))
  try {
    const oldDefault = join(base, 'comfyui-link', 'workflow-knowledge')
    const targetDir = join(base, 'plugin', 'data', 'workflow-knowledge')
    await mkdir(join(oldDefault, 'records'), { recursive: true })
    await writeFile(join(oldDefault, 'index.json'), '{"entries":[]}')
    await writeFile(join(oldDefault, 'records', 'wf_direct.json'), '{"workflow_id":"wf_direct"}')

    const first = await migrateLegacyKnowledge({ targetDir, legacyRoot: [oldDefault] })
    assert.equal(first.migrated, true)
    assert.equal(first.count, 2)
    assert.equal(await readdir(join(oldDefault, 'records')).then((n) => n.includes('wf_direct.json')), true, '旧目录保留')
    assert.equal(await readdir(join(targetDir, 'records')).then((n) => n.includes('wf_direct.json')), true)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('resolvedOutputRoot：空结果不缓存，volatile 热生效（经 comfy_result 观测）', async () => {
  let argv = ['main.py', '--disable-auto-launch']
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname === '/system_stats') return json(res, { system: { argv } })
    if (url.pathname.startsWith('/history/')) {
      const id = decodeURIComponent(url.pathname.slice('/history/'.length))
      return json(res, {
        [id]: {
          prompt: [0, { 1: { class_type: 'EmptyLatentImage', inputs: {} } }, {}],
          outputs: { 9: { images: [{ filename: 'out.png', type: 'output', subfolder: '' }] } },
        },
      })
    }
    if (url.pathname === '/view') {
      res.writeHead(200, { 'content-type': 'image/png' })
      return res.end(PNG)
    }
    return json(res, {})
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    const fake = createFakeCtx()
    const outputRoot = { get: () => '' } // 模拟 volatile 引用，之后热更新
    plugin.apply(fake.ctx, { baseUrl, outputRoot, timeoutMs: 2000 })
    const result = fake.tools.get('comfy_result')
    const run = () => result.execute({ prompt_id: 'p1', show_images: false }, createExec())

    const first = await run()
    assert.match(first.text, /ComfyUI 的 output 目录下/, '相对 main.py 时应退回只报文件名')

    argv = ['D:\\Comfy\\ComfyUI\\main.py', '--disable-auto-launch']
    const second = await run()
    assert.ok(
      second.text.includes(`路径 ${join('D:\\Comfy\\ComfyUI', 'output', 'out.png')}`),
      '恢复绝对路径后不该被之前的空结果永久缓存',
    )

    outputRoot.get = () => 'D:\\picked\\output'
    const third = await run()
    assert.ok(
      third.text.includes(`路径 ${join('D:\\picked\\output', 'out.png')}`),
      '设置页 volatile outputRoot 应热生效',
    )
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('comfy_learn：默认落插件目录内 data/workflow-knowledge，并自动迁移旧档案', async () => {
  const base = await mkdtemp(join(tmpdir(), 'kb-default-root-'))
  try {
    const legacyRoot = join(base, 'old-comfy-output')
    const legacyDir = join(legacyRoot, '_dsh_meta', 'workflow-knowledge')
    await mkdir(join(legacyDir, 'records'), { recursive: true })
    await writeFile(join(legacyDir, 'index.json'), '{"entries":[]}')
    await writeFile(join(legacyDir, 'records', 'wf_legacy.json'), JSON.stringify({
      workflow_id: 'wf_legacy', name: '旧档案', description: '迁移验证',
      learning_status: { analysis_status: 'analyzed', execution_status: 'never_executed', quality_status: 'unreviewed' },
    }))

    // 用临时目录替代 DEFAULT_KNOWLEDGE_DIR，避免测试污染真实插件目录内的知识库
    const defaultKb = join(base, 'plugin', 'data', 'workflow-knowledge')
    const fake = createFakeCtx()
    plugin.apply(fake.ctx, { outputRoot: legacyRoot, baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 }, { defaultKnowledgeDir: defaultKb })
    const listed = await fake.tools.get('comfy_learn').execute({ action: 'list' }, createExec())
    assert.match(listed.text, /旧档案|wf_legacy/, '应从旧 output 根自动迁移历史档案')

    assert.equal(await readdir(join(defaultKb, 'records')).then((n) => n.includes('wf_legacy.json')), true)
    assert.equal(await readdir(join(legacyDir, 'records')).then((n) => n.includes('wf_legacy.json')), true, '旧目录保留')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('comfy_learn：从上一版 <DSH_HOME> 默认根自动迁移到插件目录内默认根', async () => {
  const base = await mkdtemp(join(tmpdir(), 'kb-prev-home-'))
  try {
    const prevHome = join(base, 'home')
    const oldDefault = join(prevHome, 'comfyui-link', 'workflow-knowledge')
    await mkdir(join(oldDefault, 'records'), { recursive: true })
    await writeFile(join(oldDefault, 'index.json'), '{"entries":[]}')
    await writeFile(join(oldDefault, 'records', 'wf_prev.json'), JSON.stringify({
      workflow_id: 'wf_prev', name: '上一版默认根档案', description: '迁移验证',
      learning_status: { analysis_status: 'analyzed', execution_status: 'never_executed', quality_status: 'unreviewed' },
    }))

    const defaultKb = join(base, 'plugin', 'data', 'workflow-knowledge')
    const fake = createFakeCtx()
    fake.ctx.dshHomePath = (...segments) => join(prevHome, ...segments)
    plugin.apply(fake.ctx, { baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 }, { defaultKnowledgeDir: defaultKb })
    const listed = await fake.tools.get('comfy_learn').execute({ action: 'list' }, createExec())
    assert.match(listed.text, /上一版默认根档案|wf_prev/)
    assert.equal(await readdir(join(defaultKb, 'records')).then((n) => n.includes('wf_prev.json')), true)
    assert.equal(await readdir(join(oldDefault, 'records')).then((n) => n.includes('wf_prev.json')), true, '旧目录保留')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('deriveRootsFromFolderPaths：多键同父目录才反推输出根，安装根需 models 佐证', () => {
  const comfyRoot = join('D:\\Comfy', 'ComfyUI-aki-v3.2', 'ComfyUI')
  const outputRoot = join(comfyRoot, 'output')
  const body = {
    checkpoints: [join(comfyRoot, 'models', 'checkpoints'), join(outputRoot, 'checkpoints')],
    loras: [join(comfyRoot, 'models', 'loras'), join(outputRoot, 'loras')],
    vae: [join(comfyRoot, 'models', 'vae'), join(outputRoot, 'vae')],
    custom_nodes: [join(comfyRoot, 'custom_nodes')],
  }
  assert.deepEqual(deriveRootsFromFolderPaths(body), { outputRoot, comfyRoot })
  assert.deepEqual(deriveRootsFromFolderPaths({ folder_names_and_paths: body }), { outputRoot, comfyRoot })
  // 只有一个键命中 output 子目录 → 证据不足，不采信
  assert.deepEqual(deriveRootsFromFolderPaths({ checkpoints: body.checkpoints }), { outputRoot: '', comfyRoot: '' })
  // 相对路径 / 空值 / 非对象一律不采信
  assert.deepEqual(deriveRootsFromFolderPaths({ checkpoints: ['relative/checkpoints'], loras: ['output/loras'] }), { outputRoot: '', comfyRoot: '' })
  assert.deepEqual(deriveRootsFromFolderPaths(null), { outputRoot: '', comfyRoot: '' })
  // 没有 models/... 佐证时不给安装根，避免把盘符根当安装根
  const noModels = { checkpoints: [join(outputRoot, 'checkpoints')], loras: [join(outputRoot, 'loras')] }
  assert.deepEqual(deriveRootsFromFolderPaths(noModels), { outputRoot, comfyRoot: '' })
})

test('HTTP 反推：argv 相对 main.py 时自动找到输出根，失败静默退回点选，显式配置优先', async () => {
  const base = await mkdtemp(join(tmpdir(), 'kb-http-roots-'))
  const comfyRoot = join(base, 'ComfyUI')
  const outputRoot = join(comfyRoot, 'output')
  let folderPathsEnabled = true
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname === '/system_stats') return json(res, { system: { argv: ['main.py', '--disable-auto-launch'] } })
    if (url.pathname === '/internal/folder_paths') {
      if (!folderPathsEnabled) { res.writeHead(404); return res.end('not found') }
      return json(res, {
        checkpoints: [join(comfyRoot, 'models', 'checkpoints'), join(outputRoot, 'checkpoints')],
        loras: [join(comfyRoot, 'models', 'loras'), join(outputRoot, 'loras')],
        custom_nodes: [join(comfyRoot, 'custom_nodes')],
      })
    }
    if (url.pathname.startsWith('/history/')) {
      const id = decodeURIComponent(url.pathname.slice('/history/'.length))
      return json(res, {
        [id]: {
          prompt: [0, { 1: { class_type: 'EmptyLatentImage', inputs: {} } }, {}],
          outputs: { 9: { images: [{ filename: 'out.png', type: 'output', subfolder: '' }] } },
        },
      })
    }
    if (url.pathname === '/view') {
      res.writeHead(200, { 'content-type': 'image/png' })
      return res.end(PNG)
    }
    return json(res, {})
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    const fake = createFakeCtx()
    plugin.apply(fake.ctx, { baseUrl, timeoutMs: 2000 })
    const result = fake.tools.get('comfy_result')

    const auto = await result.execute({ prompt_id: 'p1', show_images: false }, createExec())
    assert.ok(auto.text.includes(`路径 ${join(outputRoot, 'out.png')}`), `HTTP 反推应给出绝对路径：${auto.text}`)

    // 显式配置优先于自动反推
    const fake2 = createFakeCtx()
    plugin.apply(fake2.ctx, { baseUrl, timeoutMs: 2000, outputRoot: join(base, 'picked') })
    const explicit = await fake2.tools.get('comfy_result').execute({ prompt_id: 'p1', show_images: false }, createExec())
    assert.ok(explicit.text.includes(`路径 ${join(base, 'picked', 'out.png')}`))

    // 内部端点 404 时静默退回空根，不报错
    folderPathsEnabled = false
    const fake3 = createFakeCtx()
    plugin.apply(fake3.ctx, { baseUrl, timeoutMs: 2000 })
    const degraded = await fake3.tools.get('comfy_result').execute({ prompt_id: 'p1', show_images: false }, createExec())
    assert.match(degraded.text, /ComfyUI 的 output 目录下/, 'HTTP 反推失败应静默降级，不报错')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    await rm(base, { recursive: true, force: true })
  }
})

test('HTTP 反推也能驱动旧知识库自动迁移（无需先手点 outputRoot）', async () => {
  const base = await mkdtemp(join(tmpdir(), 'kb-http-migrate-'))
  const comfyRoot = join(base, 'ComfyUI')
  const outputRoot = join(comfyRoot, 'output')
  const legacyDir = join(outputRoot, '_dsh_meta', 'workflow-knowledge')
  await mkdir(join(legacyDir, 'records'), { recursive: true })
  await writeFile(join(legacyDir, 'index.json'), '{"entries":[]}')
  await writeFile(join(legacyDir, 'records', 'wf_http.json'), JSON.stringify({
    workflow_id: 'wf_http', name: 'HTTP 反推迁移档案', description: '迁移验证',
    learning_status: { analysis_status: 'analyzed', execution_status: 'never_executed', quality_status: 'unreviewed' },
  }))
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname === '/system_stats') return json(res, { system: { argv: ['main.py'] } })
    if (url.pathname === '/internal/folder_paths') return json(res, {
      checkpoints: [join(comfyRoot, 'models', 'checkpoints'), join(outputRoot, 'checkpoints')],
      loras: [join(comfyRoot, 'models', 'loras'), join(outputRoot, 'loras')],
    })
    return json(res, {})
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    const defaultKb = join(base, 'plugin', 'data', 'workflow-knowledge')
    const fake = createFakeCtx()
    plugin.apply(fake.ctx, { baseUrl, timeoutMs: 2000 }, { defaultKnowledgeDir: defaultKb })
    const listed = await fake.tools.get('comfy_learn').execute({ action: 'list' }, createExec())
    assert.match(listed.text, /HTTP 反推迁移档案|wf_http/)
    assert.equal(await readdir(join(defaultKb, 'records')).then((n) => n.includes('wf_http.json')), true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    await rm(base, { recursive: true, force: true })
  }
})
