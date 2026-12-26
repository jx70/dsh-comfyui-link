/**
 * registration.test.mjs —— 把 apply() 跑在假 ctx 上，检查注册出来的东西
 * ============================================================================
 * 宿主对 tools.register 的入参有硬约束（字段白名单、output.schema、render 形状），
 * 违反了是运行时才炸。这里提前钉住：
 *   · 16 个工具都在，名字不重复
 *   · 每个工具的字段只用了宿主认的那几个
 *   · output.schema 是宿主能接受的最小 object schema
 *   · render 能吐 text 块，带图时吐 text + image
 *   · systemPrompt 段注册了，且文本里带服务地址
 *   · 只读路由挂在 /api/comfyui/vision-models，且能筛出「能看图」的模型
 *   · 功能开关默认全关（img2img / LoRA / upscale 会被拦）
 *   · LoRA 提示词目录：路由报「几篇候选 / 其中几篇像提示词」，comfy_lora_doc 给打分表
 * ============================================================================
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createExec, createFakeCtx } from './helpers/fake-ctx.mjs'

const plugin = await import('../index.js')

const EXPECTED_TOOLS = [
  'comfy_status', 'comfy_models', 'comfy_capabilities', 'comfy_node', 'comfy_run',
  'comfy_result', 'comfy_control', 'comfy_review', 'comfy_upscale', 'comfy_lora_doc',
  'comfy_inspect', 'comfy_learn', 'comfy_workflow_recommend', 'comfy_workflow_validate',
  'comfy_workflow_repair', 'comfy_prompt',
  // 内嵌 lora-download skill 的 6 个工具
  'comfy_lora_scan', 'comfy_lora_lookup', 'comfy_lora_classify',
  'comfy_lora_inventory', 'comfy_lora_download', 'comfy_lora_archive',
]

const ALLOWED_KEYS = [
  'name', 'description', 'parameters', 'output', 'execute', 'isConcurrencySafe',
  'timeoutMs', 'presentCall', 'presentResult', 'projectContent', 'finalizeContent', 'deferLoading',
]

function boot(config = {}, ctxOpts = {}, pluginOptions = {}) {
  const fake = createFakeCtx(ctxOpts)
  plugin.apply(fake.ctx, config, pluginOptions)
  return fake
}

/**
 * 起一个假的 ComfyUI HTTP 服务，把 /models/* 与 /prompt 接住。
 * 这样能把「挂 LoRA → 查文档 → 并入提示词 → 提交」跑到底，不用真的连本机 ComfyUI。
 * 返回 { baseUrl, promptIds, close }。
 */
function startFakeComfy(overrides = {}) {
  const promptIds = []
  const lists = {
    // 文件名带 sdxl 关键词，pickCompatible 才能从系列推断出配套；
    // strict 模式（绘图控件指定 unet 时自动开启）要求配套齐全，不能用裸 a.safetensors 触发兜底失败。
    diffusion_models: ['a-sdxl.safetensors'],
    text_encoders: ['clip_l.safetensors'],
    vae: ['sdxl_vae.safetensors'],
    checkpoints: [],
    loras: [],
    ...overrides,
  }
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/models/')) {
      const folder = decodeURIComponent(req.url.slice('/models/'.length))
      const list = lists[folder] ?? []
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(list))
      return
    }
    if (req.method === 'GET' && req.url === '/object_info/CLIPLoader') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        CLIPLoader: { input: { required: { type: [['stable_diffusion', 'sdxl', 'sd3', 'flux'], {}] } } },
      }))
      return
    }
    if (req.method === 'GET' && req.url.startsWith('/history/')) {
      // edit 模式要复用原工作流：按 prompt_id 反查。overrides.history 是 { promptId: {prompt: 图} }
      const pid = decodeURIComponent(req.url.slice('/history/'.length))
      const entry = (overrides.history ?? {})[pid]
      if (entry) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ [pid]: entry }))
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({}))
      }
      return
    }
    if (req.method === 'GET' && req.url === '/object_info') {
      // 全量节点表：够能力发现/关键词搜索用即可
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        TextEncodeQwenImage21: {
          name: 'TextEncodeQwenImage21', display_name: 'Qwen Image 2.1 编辑', category: 'conditioning',
          input: { required: { clip: ['CLIP', {}], prompt: ['STRING', {}], images: ['COMFY_AUTOGROW_V3', {}] } },
        },
        RMBG: {
          name: 'RMBG', display_name: '背景去除', category: 'image',
          input: { required: { image: ['IMAGE', {}] } },
        },
        KSampler: {
          name: 'KSampler', display_name: 'KSampler', category: 'sampling',
          input: { required: { model: ['MODEL', {}], steps: ['INT', {}] } },
        },
      }))
      return
    }
    if (req.method === 'POST' && req.url === '/prompt') {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        promptIds.push(body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ prompt_id: `fake-${promptIds.length}`, number: promptIds.length }))
      })
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        promptIds,
        close: () => new Promise((done) => server.close(done)),
      })
    })
  })
}

test('插件身份：name 固定是 comfyui，inject 声明 tools 与 systemPrompt', () => {
  assert.equal(plugin.name, 'comfyui')
  assert.deepEqual(plugin.inject, ['tools', 'systemPrompt'])
})

test('不能有 default 导出（cordis 的 unwrapExports 会丢掉 inject）', () => {
  assert.equal(plugin.default, undefined)
})

test('22 个工具全部注册，名字与文档一致', () => {
  const { tools } = boot()
  assert.deepEqual([...tools.keys()], EXPECTED_TOOLS)
})

test('每个工具只用宿主认的字段', () => {
  const { tools } = boot()
  for (const [name, definition] of tools) {
    for (const key of Object.keys(definition)) {
      assert.ok(ALLOWED_KEYS.includes(key), `${name} 用了不认识的字段 ${key}`)
    }
  }
})

test('每个工具都有非空 description、object 类型的 parameters、可调用的 execute', () => {
  const { tools } = boot()
  for (const [name, definition] of tools) {
    assert.equal(typeof definition.description, 'string', `${name} 缺 description`)
    assert.ok(definition.description.length > 0, `${name} 的 description 是空的`)
    assert.equal(definition.parameters?.type, 'object', `${name} 的 parameters 不是 object`)
    assert.equal(typeof definition.execute, 'function', `${name} 缺 execute`)
  }
})

test('工具名都带 comfy_ 前缀，避免和别的插件撞名', () => {
  const { tools } = boot()
  for (const name of tools.keys()) assert.match(name, /^comfy_/)
})

test('output.schema 是最小 object schema，render 吐合法 ContentBlock', () => {
  const { tools } = boot()
  for (const [name, definition] of tools) {
    assert.deepEqual(definition.output.schema, { type: 'object', additionalProperties: true }, `${name} 的 schema`)

    const plain = definition.output.render({}, { text: 'hello' })
    assert.ok(Array.isArray(plain), `${name} 的 render 没返回数组`)
    assert.equal(plain.length, 1, `${name} 无图时应该只有文本块`)
    assert.deepEqual(plain[0], { type: 'text', text: 'hello' })

    const ref = { attachmentId: 'att_1', mediaType: 'image/png', bytes: 1, width: 1, height: 1 }
    const withImage = definition.output.render({}, { text: 'x', images: [ref] })
    assert.equal(withImage.length, 2, `${name} 带图时应该有 2 块`)
    assert.equal(withImage[0].type, 'text')
    assert.deepEqual(withImage[1], { type: 'image', attachment: ref })

    // 没有 text 也要能渲染，且不能把 undefined 吐成字符串
    const empty = definition.output.render({}, {})
    assert.deepEqual(empty, [{ type: 'text', text: '' }])

    // images 里混入垃圾不该炸
    const dirty = definition.output.render({}, { text: 'y', images: [null, {}, 'str', ref] })
    assert.equal(dirty.length, 2)
  }
})

test('注册了 tool:comfyui 系统提示段，顺序取 TOOL_COMPUTER_USE，文本带服务地址', () => {
  const { sections } = boot({ baseUrl: 'http://comfy.example:9999' })
  assert.equal(sections.length, 1)
  const [section] = sections
  assert.equal(section.name, 'tool:comfyui')
  assert.equal(section.order, 3000)
  const text = section.text({ scope: undefined })
  assert.match(text, /ComfyUI/)
  assert.match(text, /comfy_run/)
  assert.match(text, /comfy_result/)
  assert.match(text, /comfy_inspect/)
  assert.match(text, /comfy_learn/)
})

test('comfy_inspect 冒烟：API 图给出关键节点/连线/可改参数；UI 图不绑定 widget 值', async () => {
  const { tools } = boot()
  const inspect = tools.get('comfy_inspect')
  assert.ok(inspect, 'comfy_inspect 没注册')

  // 缺输入源时给友好文案，不抛
  const missing = await inspect.execute({}, createExec())
  assert.match(missing.text, /至少给一个输入源/)

  // API 图
  const apiGraph = {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'model.safetensors' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['1', 1] } },
    3: { class_type: 'KSampler', inputs: { seed: 7, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal' } },
  }
  const api = await inspect.execute({ graph: apiGraph }, createExec())
  assert.match(api.text, /输入源：graph/)
  assert.match(api.text, /关键节点/)
  assert.match(api.text, /连接关系/)
  assert.match(api.text, /可改参数/)
  assert.match(api.text, /CheckpointLoaderSimple/)
  assert.match(api.text, /confidence: exact/)
  assert.match(api.text, /输入格式：API/)

  // UI 图：widget 值只作为原始数组出现，不绑到参数名
  const uiGraph = {
    nodes: [{
      id: 1, type: 'CLIPLoader',
      inputs: [
        { name: 'clip_name', widget: { name: 'clip_name' }, link: null },
        { name: 'type', widget: { name: 'type' }, link: null },
      ],
      outputs: [], widgets_values: ['real_model.safetensors', 'stable_diffusion'],
    }],
    links: [],
  }
  const ui = await inspect.execute({ graph: uiGraph }, createExec())
  assert.match(ui.text, /输入格式：UI/)
  assert.match(ui.text, /未解析的 UI 参数/)
  assert.match(ui.text, /widgets_values/)
  assert.match(ui.text, /Save \(API Format\)/)
  assert.ok(!/clip_name = "real_model/.test(ui.text), '不该把 widgets_values 当成精确参数值')
})

test('只读路由挂上 /api/comfyui/vision-models，且只留能看图的模型', async () => {
  const { routes } = boot()
  const route = routes.find((r) => r.path === '/api/comfyui/vision-models')
  assert.ok(route, '路由没注册')
  assert.deepEqual(route.methods, ['GET'])
  assert.equal(route.requestBody, 'buffered')

  const response = await route.fetch(new Request('http://localhost/api/comfyui/vision-models'))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control') ?? '', /no-store/)
  const body = await response.json()
  assert.equal(body.ok, true)
  // fake ctx 的 llm 只给了一个 provider、两个模型，其中只有 vision 那个能看图
  assert.equal(body.providers.length, 1)
  assert.equal(body.providers[0].id, 'mock-provider')
  assert.deepEqual(body.providers[0].models.map((m) => m.id), ['mock-vision-model'])
})

test('只读路由挂上 /api/comfyui/draw-models，给对话栏的生图模型下拉供数据', async () => {
  // 死端口：既保证不会碰到真在跑的 ComfyUI（否则本机会返回 200），也保证快速失败
  const { routes } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 })
  const route = routes.find((r) => r.path === '/api/comfyui/draw-models')
  assert.ok(route, '生图模型清单路由没注册')
  assert.deepEqual(route.methods, ['GET'])
  assert.equal(route.requestBody, 'buffered')

  // ComfyUI 没跑时必须给一份「空清单 + 原因」，而不是抛出去变成 500 崩栈
  const response = await route.fetch(new Request('http://localhost/api/comfyui/draw-models'))
  assert.equal(response.status, 502)
  assert.match(response.headers.get('cache-control') ?? '', /no-store/)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(typeof body.error, 'string')
  assert.ok(body.error.length > 0)
  assert.deepEqual(body.folders, {})
})

/**
 * 把 DSH_HOME 挪到临时目录再跑 fn —— draw-scope 路由会真写盘，
 * 不能让它碰本机真实的那份偏好文件。跑完（无论成败）恢复原值。
 */
async function withTemporaryHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'comfyui-draw-scope-home-'))
  const before = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await fn(home)
  } finally {
    if (before === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = before
    await rm(home, { recursive: true, force: true })
  }
}

/** 从 routes 里捞出 draw-scope 路由，并包好 get / post 两个便捷调用 */
function drawScopeRoute(routes) {
  const route = routes.find((r) => r.path === '/api/comfyui/draw-scope')
  assert.ok(route, '会话生图偏好路由没注册')
  const get = async (sessionId) => {
    const query = sessionId === undefined ? '' : `?sessionId=${encodeURIComponent(sessionId)}`
    const response = await route.fetch(new Request(`http://localhost/api/comfyui/draw-scope${query}`))
    return { status: response.status, body: await response.json() }
  }
  const post = async (payload) => {
    const response = await route.fetch(new Request('http://localhost/api/comfyui/draw-scope', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    }))
    return { status: response.status, body: await response.json() }
  }
  return { route, get, post }
}

test('/api/comfyui/draw-scope：每个会话各存一份生图偏好，互不影响（k129 / k142）', async () => {
  await withTemporaryHome(async (home) => {
    const { routes } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000, draw: { unet: 'global.safetensors' } }, { useEnvHome: true })
    const { route, get, post } = drawScopeRoute(routes)
    assert.deepEqual(route.methods, ['GET', 'POST'])
    assert.equal(route.requestBody, 'buffered')

    // 没带 sessionId / 带了非法 id：400 说清楚，不写盘
    for (const query of ['', '?sessionId=', '?sessionId=..%2Fescape', '?sessionId=' + 'x'.repeat(80)]) {
      const response = await route.fetch(new Request(`http://localhost/api/comfyui/draw-scope${query}`))
      assert.equal(response.status, 400, `${query} 应该被挡`)
      const body = await response.json()
      assert.equal(body.ok, false)
      assert.ok(body.reason.length > 0)
    }
    // POST 也挡：缺 id、非 JSON、id 非法、lora 不是 boolean、什么都没给
    assert.equal((await post({ unet: 'a.safetensors' })).status, 400)
    assert.equal((await post('{not json')).status, 400)
    assert.equal((await post({ sessionId: '../x', unet: 'a.safetensors' })).status, 400)
    assert.equal((await post({ sessionId: 'sess-a', lora: 'true' })).status, 400)
    assert.equal((await post({ sessionId: 'sess-a', lora: 1 })).status, 400)
    assert.equal((await post({ sessionId: 'sess-a' })).status, 400)

    // 没选过的会话读回来是「自动 + LoRA 开」，不是报错（k142：新会话默认开）
    assert.deepEqual(await get('sess-a'), { status: 200, body: { ok: true, unet: '', lora: true } })

    // 会话 A 选一个 → 读得回来
    assert.deepEqual(await post({ sessionId: 'sess-a', unet: 'a-only.safetensors' }), {
      status: 200,
      body: { ok: true, unet: 'a-only.safetensors', lora: true },
    })
    assert.deepEqual((await get('sess-a')).body, { ok: true, unet: 'a-only.safetensors', lora: true })

    // 会话 B 不受 A 影响（默认还是自动 + 开）
    assert.deepEqual((await get('sess-b')).body, { ok: true, unet: '', lora: true })
    // B 自己换一个，也不回头改 A
    await post({ sessionId: 'sess-b', unet: 'b-only.safetensors' })
    assert.deepEqual((await get('sess-a')).body, { ok: true, unet: 'a-only.safetensors', lora: true })
    assert.deepEqual((await get('sess-b')).body, { ok: true, unet: 'b-only.safetensors', lora: true })

    // 空串 = 清除本会话的模型选择，回到自动；A 仍不受影响
    assert.deepEqual((await post({ sessionId: 'sess-b', unet: '' })).body, { ok: true, unet: '', lora: true })
    assert.deepEqual((await get('sess-b')).body, { ok: true, unet: '', lora: true })
    assert.deepEqual((await get('sess-a')).body, { ok: true, unet: 'a-only.safetensors', lora: true })

    // 落盘了：重启（新起一个 store / 新 boot）后 A 的选择还在
    const again = drawScopeRoute(boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000, draw: { unet: 'global.safetensors' } }, { useEnvHome: true }).routes)
    assert.deepEqual((await again.get('sess-a')).body, { ok: true, unet: 'a-only.safetensors', lora: true })
    // 路由从头到尾没碰全局默认：文件里只有会话覆盖，没有全局那一项
    const onDisk = JSON.parse(readFileSync(join(home, 'comfyui-link', 'draw-scope.json'), 'utf8'))
    assert.deepEqual(Object.keys(onDisk.sessions), ['sess-a'])
    assert.equal(onDisk.version, 1)
    assert.equal('lora' in onDisk, false, '不该有全局 lora')
    assert.equal('unet' in onDisk, false, '不该有全局 unet')
  })
})

test('/api/comfyui/draw-scope：LoRA 开关按会话隔离（k142）', async () => {
  await withTemporaryHome(async (home) => {
    const { routes } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 }, { useEnvHome: true })
    const { get, post } = drawScopeRoute(routes)

    // 新会话默认开
    assert.deepEqual((await get('sess-a')).body, { ok: true, unet: '', lora: true })
    assert.deepEqual((await get('sess-b')).body, { ok: true, unet: '', lora: true })

    // A 关掉 —— B 必须还是开
    assert.deepEqual((await post({ sessionId: 'sess-a', lora: false })).body, { ok: true, unet: '', lora: false })
    assert.equal((await get('sess-a')).body.lora, false)
    assert.equal((await get('sess-b')).body.lora, true, 'A 关 LoRA 不该影响 B')

    // B 关掉再打开 —— A 一直是关
    await post({ sessionId: 'sess-b', lora: false })
    assert.equal((await get('sess-a')).body.lora, false)
    await post({ sessionId: 'sess-b', lora: true })
    assert.equal((await get('sess-b')).body.lora, true)
    assert.equal((await get('sess-a')).body.lora, false, 'B 打开 LoRA 不该把 A 也打开')

    // 切回 A：还是关
    assert.deepEqual((await get('sess-a')).body, { ok: true, unet: '', lora: false })

    // 关着 LoRA 的会话要真的落盘（不能被「默认态」规则吞掉）；
    // 而重新打开后回到默认态的会话，条目会被清掉 —— 这正是「新会话默认开」的存储语义。
    const onDisk = JSON.parse(readFileSync(join(home, 'comfyui-link', 'draw-scope.json'), 'utf8'))
    assert.equal(onDisk.sessions['sess-a'].lora, false)
    assert.equal(onDisk.sessions['sess-b'], undefined, 'B 重新打开后回到默认态，条目应被清掉')
    assert.equal('lora' in onDisk, false, '不该把 LoRA 开关写进全局')

    // 重启后仍然按会话：A 关、B 开
    const again = drawScopeRoute(boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 }, { useEnvHome: true }).routes)
    assert.equal((await again.get('sess-a')).body.lora, false)
    assert.equal((await again.get('sess-b')).body.lora, true)
    // 从没出现过的会话仍是默认开 —— 不从别的会话继承「关」
    assert.equal((await again.get('sess-c')).body.lora, true)
  })
})

test('profile 里残留的 draw.lora 不再被读：LoRA 闸门只看本会话（k142）', async () => {
  await withTemporaryHome(async () => {
    // 旧版本可能把 lora:false 写进过全局配置；现在它必须完全失效
    const { routes } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000, draw: { lora: false } }, { useEnvHome: true })
    const { get, post } = drawScopeRoute(routes)
    assert.equal((await get('sess-a')).body.lora, true, '全局残留的 draw.lora 不该影响新会话')

    // 在会话 A 关掉之后，全局残留仍然不影响 B
    await post({ sessionId: 'sess-a', lora: false })
    assert.equal((await get('sess-b')).body.lora, true)
  })
})

test('comfy_run 按「本会话选的 > unet 参数 > 文件夹第一个」挑模型，没有全局默认（k129）', async () => {
  const home = await mkdtemp(join(tmpdir(), 'comfyui-draw-scope-run-'))
  const before = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const server = await startFakeComfy({
    diffusion_models: ['a-sdxl.safetensors', 'b-sdxl.safetensors'],
  })
  try {
    // 即便 profile 里还残留旧的 draw.unet，也不该再被当成全局默认
    const config = {
      baseUrl: server.baseUrl,
      timeoutMs: 2000,
      draw: { unet: 'a-sdxl.safetensors', lora: false },
    }
    const { tools, routes } = boot(config)
    const scopeRoute = routes.find((r) => r.path === '/api/comfyui/draw-scope')
    // 会话 A 选 b
    const saved = await scopeRoute.fetch(new Request('http://localhost/api/comfyui/draw-scope', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-a', unet: 'b-sdxl.safetensors' }),
    }))
    assert.equal(saved.status, 200)

    /** 造一个带会话 id 的 exec —— 真实宿主里 exec.agent.session.id 就是它 */
    const withSession = (id) => {
      const exec = createExec()
      exec.agent.session.id = id
      return exec
    }
    const submittedModel = (n) => {
      const graph = JSON.parse(server.promptIds[n])
      const loader = Object.values(graph.prompt).find((node) => node.class_type === 'UNETLoader')
      return loader ? loader.inputs.unet_name : undefined
    }

    // 会话 A：用自己选的那个
    await tools.get('comfy_run').execute({ mode: 'template', prompt: 'a cat' }, withSession('sess-a'))
    assert.equal(submittedModel(0), 'b-sdxl.safetensors')
    // 会话 B（没选过）：不再跟旧的 draw.unet，落到文件夹第一个
    await tools.get('comfy_run').execute({ mode: 'template', prompt: 'a cat' }, withSession('sess-b'))
    assert.equal(submittedModel(1), 'a-sdxl.safetensors')
    // 拿不到会话 id（CLI / 极简 ctx）：同样落到文件夹第一个，不报错
    await tools.get('comfy_run').execute({ mode: 'template', prompt: 'a cat' }, createExec())
    assert.equal(submittedModel(2), 'a-sdxl.safetensors')

    // 本会话没选时，工具参数才是第一顺位
    await tools.get('comfy_run').execute({ mode: 'template', prompt: 'a cat', unet: 'b-sdxl.safetensors' }, withSession('sess-b'))
    assert.equal(submittedModel(3), 'b-sdxl.safetensors')
    // 会话 A 自己选过，工具参数压不过它
    await tools.get('comfy_run').execute({ mode: 'template', prompt: 'a cat', unet: 'a-sdxl.safetensors' }, withSession('sess-a'))
    assert.equal(submittedModel(4), 'b-sdxl.safetensors')

    // 清掉本会话的选择后又回到自动
    await scopeRoute.fetch(new Request('http://localhost/api/comfyui/draw-scope', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-a', unet: '' }),
    }))
    await tools.get('comfy_run').execute({ mode: 'template', prompt: 'a cat' }, withSession('sess-a'))
    assert.equal(submittedModel(5), 'a-sdxl.safetensors')
  } finally {
    await server.close()
    if (before === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = before
    await rm(home, { recursive: true, force: true })
  }
})

test('只读路由挂上 /api/comfyui/lora-docs，给设置页报「识别到几篇」', async () => {
  // 没配目录时必须立刻回 200 + 空清单：一个文件都不读，也不碰 ComfyUI
  const { routes } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 })
  const route = routes.find((r) => r.path === '/api/comfyui/lora-docs')
  assert.ok(route, 'LoRA 提示词目录路由没注册')
  assert.deepEqual(route.methods, ['GET'])
  assert.equal(route.requestBody, 'buffered')

  const response = await route.fetch(new Request('http://localhost/api/comfyui/lora-docs'))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control') ?? '', /no-store/)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.dir, '')
  assert.equal(body.maxChars, 10000)
  assert.equal(body.count, 0)
  assert.equal(body.promptish, 0)
  assert.deepEqual(body.docs, [])
})

test('配了不存在的 LoRA 提示词目录时，路由给 502 + 原因，不崩栈', async () => {
  const { routes } = boot({
    baseUrl: 'http://127.0.0.1:1',
    timeoutMs: 2000,
    loraDocs: { dir: 'no-such-dir-here' },
  })
  const route = routes.find((r) => r.path === '/api/comfyui/lora-docs')
  // 相对路径 + 认不出 ComfyUI 的 output → resolveConfiguredDir 抛错，这里必须接住
  const response = await route.fetch(new Request('http://localhost/api/comfyui/lora-docs'))
  assert.equal(response.status, 502)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(typeof body.error, 'string')
  assert.equal(body.count, 0)
  assert.equal(body.promptish, 0)
  assert.deepEqual(body.docs, [])
})

test('配了真目录时，路由顺带报「几篇候选 / 其中几篇像提示词」', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comfyui-lora-route-'))
  try {
    await writeFile(join(root, '角色笔记.md'), [
      '# 银发角色',
      '',
      '这套是 Luna Anima v1 训的。',
      '',
      '## 提示词',
      'masterpiece, best quality, 1girl, silver long hair',
    ].join('\n'))
    await writeFile(join(root, 'notes.txt'), '这里记一点杂事。\n买牛奶，修图，回消息。')
    const { routes } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000, loraDocs: { dir: root, maxChars: 6000 } })
    const route = routes.find((r) => r.path === '/api/comfyui/lora-docs')
    const response = await route.fetch(new Request('http://localhost/api/comfyui/lora-docs'))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    // 设置页要能看出「判定用的是多少字的预算」，否则改了预算它也不会重算
    assert.equal(body.maxChars, 6000)
    assert.equal(body.count, 2)
    // 只有「角色笔记.md」里那串 tag 像提示词；notes.txt 是散文
    assert.equal(body.promptish, 1)
    assert.equal(body.docs.find((doc) => doc.name === '角色笔记.md').promptish, true)
    assert.equal(body.docs.find((doc) => doc.name === 'notes.txt').promptish, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('comfy_lora_doc：给了 lora 就返回打分表，名字不对齐也能挑中', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comfyui-lora-pick-'))
  try {
    await writeFile(join(root, '角色笔记.md'), [
      '# 银发角色',
      '',
      '这套是 Luna Anima v1 训的。',
      '',
      '## 提示词',
      'masterpiece, best quality, 1girl, silver long hair, red eyes',
    ].join('\n'))
    await writeFile(join(root, '画风随笔.txt'), '最近在试一种更冷的色调。\n画面的光比很大，阴影偏蓝。')
    const { tools } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000, loraDocs: { dir: root } })
    const result = await tools.get('comfy_lora_doc').execute({ lora: 'luna_anima_v1.safetensors' }, createExec())
    // 打分表 + 挑中的那篇 + 正文里那段提示词
    assert.match(result.text, /打分（前 5）：/)
    assert.match(result.text, /角色笔记\.md/)
    assert.match(result.text, /挑中：角色笔记\.md/)
    assert.match(result.text, /按内容匹配/)
    assert.match(result.text, /silver long hair/)
    // 散文那篇也出现在打分表里（透明），但 0 分、不会被挑中
    assert.match(result.text, /0\s+画风随笔\.txt/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('comfy_lora_doc：多段 tag 装不下时，rest:true 给出没并进去的那几段', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comfyui-lora-rest-'))
  try {
    // 真实文档的形态：每套服装一整段 tag，段间空行隔开；另有散文段要跳过
    const outfit = (name, n) =>
      [`luna_anima_v1, ${name}`, Array.from({ length: n }, (_, i) => `${name}_part_${i}`).join(', ')].join('\n')
    const docText = [
      '这套是 Luna Anima v1 训的。',
      '',
      '【一】模型信息',
      '作者：某人。训练集 200 张。',
      '',
      '## 提示词',
      outfit('school', 12),
      '',
      outfit('roomwear', 12),
      '',
      outfit('battle', 12),
      '',
      '【九】踩坑清单',
      '这一套要额外压短发回流。',
    ].join('\n')
    await writeFile(join(root, 'luna_anima_v1.txt'), docText)
    const { tools } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000, loraDocs: { dir: root, maxChars: 300 } })
    const doc = tools.get('comfy_lora_doc')
    const head = await doc.execute({ lora: 'luna_anima_v1.safetensors' }, createExec())
    // 说清「挑了几段 / 共多少字 / 预算多少 / 还有几段没并」
    assert.match(head.text, /段 tag、共 \d+ 字（预算 300/)
    assert.match(head.text, /另有 \d+ 段没并/)
    assert.match(head.text, /rest:true/)
    assert.match(head.text, /full:true/)
    // 散文段绝不进 prompt
    assert.doesNotMatch(head.text, /训练集 200 张/)
    assert.doesNotMatch(head.text, /压短发回流/)
    // 默认视图里「没并进来的那段」不在正文里
    const headBody = head.text.split('\n\n').slice(-1)[0]
    assert.ok(!/battle_part_11/.test(headBody), '没并的段不该出现在默认视图正文里')

    const rest = await doc.execute({ lora: 'luna_anima_v1.safetensors', rest: true }, createExec())
    assert.match(rest.text, /另有 \d+ 段没并/)
    // rest 给的正是没进默认视图的那段
    const missing = ['school', 'roomwear', 'battle'].filter((name) => !headBody.includes(`${name}_part_11`))
    assert.ok(missing.length > 0, 'fixture 没造出「装不下的段」')
    for (const name of missing) assert.match(rest.text, new RegExp(`${name}_part_11`))

    const full = await doc.execute({ lora: 'luna_anima_v1.safetensors', full: true }, createExec())
    assert.match(full.text, /训练集 200 张/)
    assert.match(full.text, /luna_anima_v1, battle/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('comfy_lora_doc：整篇只有一段超长 tag 时，按边界切到预算内（不整篇白读）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comfyui-lora-one-line-'))
  try {
    const tags = Array.from({ length: 100 }, (_, i) => `tag_${i}`)
    await writeFile(join(root, 'luna_anima_v1.txt'), [
      '这套是 Luna Anima v1 训的。',
      '',
      '## 提示词',
      `masterpiece, best quality, 1girl, ${tags.join(', ')}`,
    ].join('\n'))
    const { tools } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000, loraDocs: { dir: root, maxChars: 300 } })
    const head = await tools.get('comfy_lora_doc').execute({ lora: 'luna_anima_v1.safetensors' }, createExec())
    // 单段超长 tag 走「整段按边界收口」的 plain 口径：并进多少 / 原文多少 / 切在哪种边界
    assert.match(head.text, /并进 prompt \d+ \/ 原文 \d+ 字/)
    assert.match(head.text, /上限 300/)
    assert.match(head.text, /余下 \d+ 字没并/)
    // 正文里确实带了开头那几个 tag，而且没超预算
    assert.match(head.text, /masterpiece, best quality/)
    assert.doesNotMatch(head.text, /整篇都是空白/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('comfy_lora_doc：短文档 rest:true 说明「没有剩余内容」', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comfyui-lora-rest-short-'))
  try {
    await writeFile(join(root, 'luna_anima_v1.txt'), '## 提示词\nmasterpiece, 1girl')
    const { tools } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000, loraDocs: { dir: root } })
    const result = await tools.get('comfy_lora_doc').execute({ lora: 'luna_anima_v1.safetensors', rest: true }, createExec())
    assert.match(result.text, /没有剩余内容/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('comfy_lora_doc：传 prompt 就按贴题程度预演，跟 comfy_run 实际并进去的一致', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comfyui-lora-probe-'))
  try {
    // 两套服装，预算只装得下一套：谁入选完全取决于 prompt 里提到哪个词。
    // maxChars 的 schema 下限是 200，所以夹具把两段各写到 ~138 字（合计 271 > 200）。
    const docText = [
      '## 提示词',
      ['luna_anima_v1, school', 'school_uniform, yellow necktie, pleated skirt, white socks, loafers, cardigan, hair ribbon, brown hair, twin braids'].join('\n'),
      '',
      ['luna_anima_v1, battle', 'battle_uniform, combat boots, fingerless gloves, ammo belt, holster, shoulder pads, tactical vest, silver hair'].join('\n'),
    ].join('\n')
    await writeFile(join(root, 'luna_anima_v1.txt'), docText)
    const { tools } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000, loraDocs: { dir: root, maxChars: 200 } })
    const doc = tools.get('comfy_lora_doc')

    const school = await doc.execute({ lora: 'luna_anima_v1.safetensors', prompt: '1girl, school uniform' }, createExec())
    assert.match(school.text, /school_uniform/)
    assert.doesNotMatch(school.text.split('\n\n').slice(-1)[0], /battle_uniform/)

    const battle = await doc.execute({ lora: 'luna_anima_v1.safetensors', prompt: '1girl, battle uniform' }, createExec())
    assert.match(battle.text, /battle_uniform/)
    assert.doesNotMatch(battle.text.split('\n\n').slice(-1)[0], /school_uniform/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('comfy_lora_doc：没配目录只说明怎么配，不抛错也不读文件', async () => {
  const { tools } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 })
  const result = await tools.get('comfy_lora_doc').execute({}, createExec())
  assert.match(result.text, /还没指定 LoRA 提示词目录/)
  assert.match(result.text, /设置页/)
})

test('comfy_lora_doc：目录读不了也只回一句说明', async () => {
  const { tools } = boot({
    baseUrl: 'http://127.0.0.1:1',
    timeoutMs: 2000,
    loraDocs: { dir: 'no-such-dir-here' },
  })
  const result = await tools.get('comfy_lora_doc').execute({}, createExec())
  assert.match(result.text, /LoRA 提示词目录用不了/)
})

test('comfy_run / comfy_review 的 lora_doc 只认 auto 与 off', () => {
  const { tools } = boot()
  for (const name of ['comfy_run', 'comfy_review']) {
    const schema = tools.get(name).parameters.properties.lora_doc
    assert.ok(schema, `${name} 没有 lora_doc 参数`)
    assert.deepEqual(schema.enum, ['auto', 'off'])
  }
})

test('comfy_models：开头报「当前绘图配置」，LoRA 附角色别名，且不再点名某个模型', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comfyui-models-alias-'))
  const server = await startFakeComfy({ loras: ['fake-yume-anima.safetensors'], diffusion_models: ['fake-anima.safetensors'] })
  try {
    await writeFile(join(root, '星野梦梦_Anima_LoRA_提示词清单.txt'), [
      '========================================================================',
      '星野梦梦（星野 ゆめ / Hoshino Yume）Anima LoRA 提示词清单',
      '',
      '## 提示词',
      'hoshino yume, long light blue hair, yellow eyes, braid',
    ].join('\n'))
    await writeFile(join(root, 'fake-yume-anima.safetensors'), '')
    const { tools } = boot({
      baseUrl: server.baseUrl,
      timeoutMs: 2000,
      draw: { unet: 'fake-anima.safetensors', lora: true },
      loraDocs: { dir: root },
    })
    const result = await tools.get('comfy_models').execute({}, createExec())
    // 模型看不到对话栏选了什么，只能靠这一行知道「到底在用哪个模型」
    assert.match(result.text, /当前绘图配置/)
    // k129：没有全局默认了 —— 这个会话没选过就是「自动」，但要把会用哪个模型说出来
    assert.match(result.text, /生图模型：自动（会用 fake-anima\.safetensors/)
    assert.match(result.text, /本会话还没选过/)
    assert.match(result.text, /LoRA：允许挂/)
    // LoRA 后面要跟角色别名，否则模型没法把「星野梦梦」和 yume-anima 联系起来
    assert.match(result.text, /fake-yume-anima\.safetensors[^\n]*星野梦梦/)
    // 别再往模型脑子里灌「Illustrious / 光辉 更懂 danbooru tag」这类联想
    const description = tools.get('comfy_models').description
    assert.doesNotMatch(description, /光辉/)
    assert.doesNotMatch(description, /Illustrious/i)
    assert.match(description, /lora:"auto"/)
  } finally {
    await rm(root, { recursive: true, force: true })
    await server.close()
  }
})

test('comfy_run：没传 lora 但配了文档目录 —— 结果里说清「这次没读文档」，并指路 lora:"auto"', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comfyui-run-nolora-'))
  const server = await startFakeComfy()
  try {
    await writeFile(join(root, '露娜.txt'), '## 提示词\nlunaxyz, baseout, black shirt, long sleeves\n')
    const { tools } = boot({
      baseUrl: server.baseUrl,
      timeoutMs: 2000,
      draw: { unet: 'a-sdxl.safetensors', lora: true },
      loraDocs: { dir: root },
    })
    const result = await tools.get('comfy_run').execute({ mode: 'template', prompt: 'a cat' }, createExec())
    assert.match(result.text, /这次没传 lora，没读文档/)
    assert.match(result.text, /lora:"auto"/)
    // 没挂 LoRA 时结果里不该出现「LoRA：」那一行
    assert.doesNotMatch(result.text, /^LoRA：/m)
  } finally {
    await rm(root, { recursive: true, force: true })
    await server.close()
  }
})

test('comfy_run：lora:"auto" 认得出角色就自动挂上，并读该角色的提示词文档', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comfyui-run-auto-'))
  const server = await startFakeComfy({ loras: ['fake-yume-anima.safetensors', 'luna_anima_v1.safetensors'] })
  try {
    await writeFile(join(root, '星野梦梦_Anima_LoRA_提示词清单.txt'), [
      '星野梦梦（星野 ゆめ / Hoshino Yume）Anima LoRA 提示词清单',
      '',
      '## 提示词',
      'hoshino yume, long light blue hair, yellow eyes, braid, serafuku',
    ].join('\n'))
    await writeFile(join(root, 'fake-yume-anima.safetensors'), '')
    const { tools } = boot({
      baseUrl: server.baseUrl,
      timeoutMs: 2000,
      draw: { unet: 'a-sdxl.safetensors', lora: true },
      loraDocs: { dir: root },
    }, {}, { fitContextFor: async () => ({ baseModel: 'Illustrious', family: 'sdxl', source: 'test', reason: '' }) })
    // 用户说的是中文，LoRA 文件名是罗马音 —— auto 要能把两者对上
    const result = await tools.get('comfy_run').execute(
      { mode: 'template', prompt: '画个星野梦梦，站姿，白背景', lora: 'auto' },
      createExec(),
    )
    assert.match(result.text, /LoRA：fake-yume-anima\.safetensors/)
    assert.match(result.text, /星野梦梦/)
    // 文档里的 tag 真的并进了提交的正面提示词
    const submitted = JSON.parse(server.promptIds[0])
    const positive = Object.values(submitted.prompt).find(
      (node) => node.class_type === 'CLIPTextEncode' && node.inputs.text.includes('画个星野梦梦'),
    )
    assert.ok(positive, '没找到正面 CLIPTextEncode 节点')
    assert.match(positive.inputs.text, /long light blue hair/)
    assert.ok(Object.values(submitted.prompt).some((node) => node.class_type === 'LoraLoader'))
  } finally {
    await rm(root, { recursive: true, force: true })
    await server.close()
  }
})

test('comfy_run：lora:"auto" 认不出角色就不挂，并说明「认不出 / 认出多个」', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comfyui-run-auto-miss-'))
  const server = await startFakeComfy({ loras: ['fake-yume-anima.safetensors', 'ruri_anima_base_v1.0.safetensors'] })
  try {
    for (const [doc, line] of [
      ['星野梦梦.txt', '星野梦梦（星野 ゆめ / Hoshino Yume）'],
      ['月见琉璃.txt', '月见琉璃（月見 るり / Tsukimi Ruri）'],
    ]) await writeFile(join(root, doc), `${line}\n\n## 提示词\n1girl, solo\n`)
    await writeFile(join(root, 'fake-yume-anima.safetensors'), '')
    await writeFile(join(root, 'ruri_anima_base_v1.0.safetensors'), '')
    const { tools } = boot({
      baseUrl: server.baseUrl,
      timeoutMs: 2000,
      draw: { unet: 'a-sdxl.safetensors', lora: true },
      loraDocs: { dir: root },
    }, {}, { fitContextFor: async () => ({ baseModel: 'Illustrious', family: 'sdxl', source: 'test', reason: '' }) })
    // 认不出：不挂，说明原因，不抛错
    const miss = await tools.get('comfy_run').execute(
      { mode: 'template', prompt: '画个美少女', lora: 'auto' },
      createExec(),
    )
    assert.match(miss.text, /没认出能对上 loras 名单的角色名/)
    // 「LoRA：<文件名>」那一行只在真挂上时才有；这里只该有解释
    assert.doesNotMatch(miss.text, /^LoRA：\S+\.safetensors$/m)
    // 认出多个：列候选，也不挂 —— 绝不替你猜
    const both = await tools.get('comfy_run').execute(
      { mode: 'template', prompt: '画个星野梦梦和月见琉璃', lora: 'auto' },
      createExec(),
    )
    assert.match(both.text, /认出了 2 个候选/)
    assert.match(both.text, /fake-yume-anima\.safetensors/)
    assert.match(both.text, /不替你猜/)
    // 两次都没挂 LoRA 节点
    for (const body of server.promptIds) {
      const graph = JSON.parse(body)
      assert.ok(!Object.values(graph.prompt).some((node) => node.class_type === 'LoraLoader'))
    }
  } finally {
    await rm(root, { recursive: true, force: true })
    await server.close()
  }
})

test('挂了 LoRA 但没配提示词目录：结果里交代「没查文档」，不再静默', async () => {
  const server = await startFakeComfy()
  try {
    const { tools } = boot({ baseUrl: server.baseUrl, timeoutMs: 2000, draw: { unet: 'a-sdxl.safetensors', lora: true } })
    const result = await tools.get('comfy_run').execute(
      { mode: 'template', prompt: 'a cat', lora: 'luna.safetensors' },
      createExec(),
    )
    assert.match(result.text, /没配「LoRA 提示词」目录/)
    assert.match(result.text, /没查文档/)
  } finally {
    await server.close()
  }
})

test('挂了 LoRA 但传 lora_doc:"off"：结果里交代「跳过了文档」', async () => {
  const server = await startFakeComfy()
  try {
    const { tools } = boot({ baseUrl: server.baseUrl, timeoutMs: 2000, draw: { unet: 'a-sdxl.safetensors', lora: true } })
    const result = await tools.get('comfy_run').execute(
      { mode: 'template', prompt: 'a cat', lora: 'luna.safetensors', lora_doc: 'off' },
      createExec(),
    )
    assert.match(result.text, /lora_doc:"off"/)
    assert.match(result.text, /跳过了文档/)
  } finally {
    await server.close()
  }
})

test('graph 模式里有 LoraLoader：长文档按边界收口，结果里写明原文多少字 / 并了多少字', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comfyui-graph-doc-'))
  const server = await startFakeComfy()
  try {
    // 一篇真实规模的角色卡：正文里提到 LoRA 名，提示词段远超过 500 字的上限
    const tags = Array.from({ length: 200 }, (_, i) => `tag_${i}`)
    const docText = [
      '这套是 Luna Anima v1 训的。',
      '',
      '## 提示词',
      'masterpiece, best quality, 1girl, silver long hair,',
      tags.join(', '),
    ].join('\n')
    await writeFile(join(root, 'luna_anima_v1.txt'), docText)
    await writeFile(join(root, 'luna_anima_v1.safetensors'), '')
    const { tools } = boot({
      baseUrl: server.baseUrl,
      timeoutMs: 2000,
      draw: { unet: 'a-sdxl.safetensors', lora: true },
      loraDocs: { dir: root, maxChars: 500 },
    })
    const graph = {
      1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'ckpt.safetensors' } },
      2: { class_type: 'LoraLoader', inputs: { lora_name: 'luna_anima_v1.safetensors', model: ['1', 0], clip: ['1', 1], strength_model: 0.8, strength_clip: 0.8 } },
      3: { class_type: 'CLIPTextEncode', inputs: { text: 'a girl', clip: ['2', 1] } },
      4: { class_type: 'CLIPTextEncode', inputs: { text: 'lowres', clip: ['2', 1] } },
    }
    const result = await tools.get('comfy_run').execute({ mode: 'graph', graph }, createExec())
    // 结果里交代命中了哪篇，并且写明预算
    assert.match(result.text, /luna_anima_v1\.txt/)
    assert.match(result.text, /已并入/)
    assert.match(result.text, /上限 500/)
    assert.match(result.text, /没并/)
    assert.match(result.text, /rest:true/)
    // 提交给 ComfyUI 的正面 CLIPTextEncode 真的并进了文档里的提示词，且不超过预算
    const submitted = JSON.parse(server.promptIds[0])
    const positive = Object.values(submitted.prompt).find((n) => n.class_type === 'CLIPTextEncode' && n.inputs.text.includes('a girl'))
    assert.ok(positive, '没找到正面 CLIPTextEncode 节点')
    assert.match(positive.inputs.text, /silver long hair/)
    const docPart = positive.inputs.text.slice('a girl\n\n'.length)
    assert.ok(docPart.length <= 500, `并进 prompt 的文档段超了上限：${docPart.length}`)
    // 收口必须落在 tag 边界上：并进去的每一个 tag 都必须是原文里的完整 tag（没切半个）
    const sourceTags = new Set(docText.split('## 提示词\n')[1].split(/[,\n]/).map((t) => t.trim()).filter(Boolean))
    const sentTags = docPart.split(/[,\n]/).map((t) => t.trim()).filter(Boolean)
    assert.ok(sentTags.length > 0, '一个 tag 都没并进去')
    for (const tag of sentTags) assert.ok(sourceTags.has(tag), `并进去的「${tag}」不是原文里的完整 tag`)
  } finally {
    await rm(root, { recursive: true, force: true })
    await server.close()
  }
})

test('graph 模式里有 LoraLoader：短文档全篇并入，结果里说「全挑完了」', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comfyui-graph-doc-short-'))
  const server = await startFakeComfy()
  try {
    await writeFile(join(root, '露娜.txt'), [
      '这套是 Luna Anima v1 训的。',
      '',
      '## 提示词',
      'masterpiece, best quality, 1girl, silver long hair',
    ].join('\n'))
    await writeFile(join(root, 'luna_anima_v1.safetensors'), '')
    const { tools } = boot({
      baseUrl: server.baseUrl,
      timeoutMs: 2000,
      draw: { unet: 'a-sdxl.safetensors', lora: true },
      loraDocs: { dir: root },
    })
    const graph = {
      1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'ckpt.safetensors' } },
      2: { class_type: 'LoraLoader', inputs: { lora_name: 'luna_anima_v1.safetensors', model: ['1', 0], clip: ['1', 1], strength_model: 0.8, strength_clip: 0.8 } },
      3: { class_type: 'CLIPTextEncode', inputs: { text: 'a girl', clip: ['2', 1] } },
      4: { class_type: 'CLIPTextEncode', inputs: { text: 'lowres', clip: ['2', 1] } },
    }
    const result = await tools.get('comfy_run').execute({ mode: 'graph', graph }, createExec())
    assert.match(result.text, /露娜\.txt/)
    // 单段 tag 走 plain 口径：短文档「全篇并进去了」
    assert.match(result.text, /全篇并进去了/)
  } finally {
    await rm(root, { recursive: true, force: true })
    await server.close()
  }
})

test('没有 connection 服务时安静跳过路由，不影响工具注册', () => {
  const fake = createFakeCtx()
  delete fake.ctx.connection
  plugin.apply(fake.ctx, {})
  assert.equal(fake.routes.length, 0)
  assert.equal(fake.tools.size, 22)
})

test('默认配置下 img2img / upscale 两关会被拦；LoRA 默认开（k142）', async () => {
  // baseUrl 指到必然没人听的端口：这些校验必须发生在联网之前，
  // 否则开着 ComfyUI 的机器上测试会假通过，CI 上才炸。
  const { tools } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 })
  const exec = createExec()

  await assert.rejects(
    () => tools.get('comfy_run').execute({ mode: 'img2img', prompt: 'x', image_prompt_id: 'p1' }, exec),
    /没开启|开启/,
  )
  await assert.rejects(
    () => tools.get('comfy_upscale').execute({ image_prompt_id: 'p1', width: 1024, height: 1024 }, exec),
    /没开启|开启/,
  )
  // LoRA 默认是开的：传了 lora 不会再被「没开启」拦下，会走到网络那一步失败
  await tools.get('comfy_run').execute({ mode: 'template', prompt: 'x', lora: 'a.safetensors' }, exec).then(
    () => {},
    (error) => assert.doesNotMatch(String(error?.message ?? error), /没开启/),
  )
})

test('LoRA 按会话关掉后闸门生效，文案指向对话栏（不是设置页）', async () => {
  await withTemporaryHome(async () => {
    const { tools, routes } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 }, { useEnvHome: true })
    const { post } = drawScopeRoute(routes)
    // 建一个带会话 id 的 exec；默认（没记录）是开 —— 不该被拦
    const exec = createExec()
    exec.agent.session.id = 'sess-lora-off'
    await tools.get('comfy_run').execute({ mode: 'template', prompt: 'x', lora: 'a.safetensors' }, exec).then(
      () => {},
      (error) => assert.doesNotMatch(String(error?.message ?? error), /没开启/, '默认开时不该被闸门拦下'),
    )
    // 把这个会话的 LoRA 关掉 —— 闸门必须拦下
    await post({ sessionId: 'sess-lora-off', lora: false })
    await assert.rejects(
      () => tools.get('comfy_run').execute({ mode: 'template', prompt: 'x', lora: 'a.safetensors' }, exec),
      (error) => {
        const message = String(error?.message ?? error)
        assert.match(message, /LoRA/)
        assert.match(message, /输入框左侧/)
        assert.doesNotMatch(message, /设置页/)
        return true
      },
    )
    // 别的会话仍是开 —— 不受影响
    const other = createExec()
    other.agent.session.id = 'sess-other'
    await tools.get('comfy_run').execute({ mode: 'template', prompt: 'x', lora: 'a.safetensors' }, other).then(
      () => {},
      (error) => assert.doesNotMatch(String(error?.message ?? error), /没开启/, '别的会话不该被连坐'),
    )
  })
})

test('开关打开后不再被「没开启」拦下（会在网络那一步才失败）', async () => {
  // baseUrl 指到一个必然没人听的端口：既保证不会碰到真服务，也保证快速失败
  const { tools } = boot({
    baseUrl: 'http://127.0.0.1:1',
    timeoutMs: 2000,
    img2img: { enabled: true },
    upscale: { enabled: true },
  })
  const exec = createExec()

  // 走不到网络就该报别的错；这里只确认不再是「没开启」
  const cases = [
    () => tools.get('comfy_run').execute({ mode: 'img2img', prompt: 'x' }, exec),
    () => tools.get('comfy_upscale').execute({ image_prompt_id: 'p1', width: 1024, height: 1024 }, exec),
  ]
  for (const run of cases) {
    await run().then(
      () => {},
      (error) => assert.doesNotMatch(String(error?.message ?? error), /没开启/),
    )
  }
})

test('comfy_run 的 graph 模式：空图 / 界面版工作流被提前拦下', async () => {
  const { tools } = boot()
  const exec = createExec()
  const run = tools.get('comfy_run')

  await assert.rejects(() => run.execute({ mode: 'graph' }, exec), /必须给 graph/)
  await assert.rejects(() => run.execute({ mode: 'graph', graph: { nodes: [], links: [] } }, exec), /API/)
  await assert.rejects(() => run.execute({ mode: 'graph', graph: {} }, exec), /空/)
  await assert.rejects(
    () => run.execute({ mode: 'graph', graph: { 1: { class_type: 'VAELoader', inputs: {} } }, prompt: 'x' }, exec),
    /prompt_node/,
  )
})

test('comfy_run 拒绝不认识的 mode', async () => {
  const { tools } = boot()
  await assert.rejects(
    () => tools.get('comfy_run').execute({ mode: 'nope', prompt: 'x' }, createExec()),
    /不认识的 mode/,
  )
})

test('template / img2img 模式缺 prompt 会被拦', async () => {
  // 同上：参数校验不能排在联网之后，所以这里也把 baseUrl 指向死端口。
  const { tools } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000, img2img: { enabled: true } })
  const run = tools.get('comfy_run')
  await assert.rejects(() => run.execute({ mode: 'template' }, createExec()), /必须给 prompt/)
  await assert.rejects(() => run.execute({ mode: 'template', prompt: '   ' }, createExec()), /必须给 prompt/)
  await assert.rejects(() => run.execute({ mode: 'img2img', prompt: 'x' }, createExec()), /image_prompt_id/)
})

test('参数校验排在联网之前：ComfyUI 没跑也不影响报错内容', async () => {
  // 这条守的是「别把纯参数校验放到 await 网络请求后面」。
  // 本机开着 ComfyUI 时，顺序写反了也照样能过，只有 CI 那种干净环境才暴露。
  const dead = { baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 }
  const cases = [
    { config: dead, tool: 'comfy_run', args: { mode: 'img2img', prompt: 'x', image_prompt_id: 'p1' }, want: /没开启/ },
    // LoRA 默认是会话级开，不再算「没开启」的全局开关
    { config: dead, tool: 'comfy_upscale', args: { image_prompt_id: 'p1', width: 1024, height: 1024 }, want: /没开启/ },
    { config: { ...dead, img2img: { enabled: true } }, tool: 'comfy_run', args: { mode: 'img2img', prompt: 'x' }, want: /image_prompt_id/ },
    { config: dead, tool: 'comfy_run', args: { mode: 'template' }, want: /必须给 prompt/ },
  ]
  for (const { config, tool, args, want } of cases) {
    const { tools } = boot(config)
    await assert.rejects(() => tools.get(tool).execute(args, createExec()), want, `工具 ${tool} 的参数校验被网络错误盖住了`)
  }
})

test('ComfyUI 没跑且参数全对时，返回统一的「没在跑」说明而不是裸错误', async () => {
  const baseUrl = 'http://127.0.0.1:1'
  const { tools } = boot({ baseUrl, timeoutMs: 2000 })
  // 新行为：OFFLINE 不再 throw，而是返回可读文案（见 registerComfyTool / offlineResult）。
  const result = await tools.get('comfy_run').execute({ mode: 'template', prompt: '一只猫' }, createExec())
  assert.equal(typeof result.text, 'string')
  assert.match(result.text, /ComfyUI 没在跑/)
  assert.match(result.text, /127\.0\.0\.1:1/)
  assert.match(result.text, /先把 ComfyUI 启动起来再试/)
  assert.doesNotMatch(result.text, /没开启|必须给 prompt|image_prompt_id/)
})

test('comfy_upscale 的 method 只给五个算法，默认 lanczos 走 lib', () => {
  const { tools } = boot()
  const params = tools.get('comfy_upscale').parameters
  assert.deepEqual(params.required, ['image_prompt_id', 'width', 'height'])
  assert.deepEqual(params.properties.method.enum, ['nearest-exact', 'bilinear', 'area', 'bicubic', 'lanczos'])
})

test('三个取图入口都能收 save_to，且它不是必填项', () => {
  const { tools } = boot()
  for (const [name, required] of [
    ['comfy_result', ['prompt_id']],
    ['comfy_review', ['prompt_id', 'requirement']],
    ['comfy_upscale', ['image_prompt_id', 'width', 'height']],
  ]) {
    const params = tools.get(name).parameters
    assert.deepEqual(params.required, required, `${name} 的必填项变了`)
    assert.equal(params.properties.save_to?.type, 'string', `${name} 少了 save_to 参数`)
    assert.doesNotMatch(
      params.properties.save_to.description,
      /设置页把/,
      `${name} 的 save_to 说明要指向设置页的输出目录，不是开关`,
    )
  }
})

test('comfy_run 的 mode 是唯一必填项，其余都可选', () => {
  const { tools } = boot()
  const params = tools.get('comfy_run').parameters
  assert.deepEqual(params.required, ['mode'])
  assert.deepEqual(params.properties.mode.enum, ['template', 'img2img', 'graph', 'edit'])
})

test('comfy_run mode="edit"：复用原工作流、只改提示词重新生图（无蒙版节点）', async () => {
  // 造一张「原图」的文生图工作流（整合包 7 节点），塞进假 /history 里
  const ORIGINAL = {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'ckpt.safetensors' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['1', 1] } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['1', 1] } },
    4: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    5: { class_type: 'KSampler', inputs: { seed: 42, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0] } },
    6: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    7: { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'orig' } },
  }
  const server = await startFakeComfy({ history: { 'p-orig': { prompt: ORIGINAL } } })
  try {
    const { tools } = boot({ baseUrl: server.baseUrl, timeoutMs: 2000 })
    const result = await tools.get('comfy_run').execute(
      { mode: 'edit', image_prompt_id: 'p-orig', prompt: 'a dog', negative: 'clean' },
      createExec(),
    )
    // 摘要交代「复用原工作流 · 只改提示词 · 未用蒙版」
    assert.match(result.text, /复用原工作流/)
    assert.match(result.text, /只改提示词/)
    assert.match(result.text, /未用蒙版/)

    const submitted = JSON.parse(server.promptIds[0])
    const g = submitted.prompt
    // 1. 原结构保留：7 个节点，无 inpaint/mask 类节点
    assert.equal(Object.keys(g).length, 7)
    const classTypes = Object.values(g).map((n) => n.class_type)
    for (const banned of ['VAEEncodeForInpaint', 'InpaintModelConditioning', 'SetLatentNoiseMask', 'LoadImage', 'VAEEncode']) {
      assert.ok(!classTypes.includes(banned), `不该出现蒙版/重绘节点 ${banned}`)
    }
    // 2. 提示词已更新
    assert.equal(g['2'].inputs.text, 'a dog')
    assert.equal(g['3'].inputs.text, 'clean')
    // 3. 采样参数、模型、连线原样保留（seed/尺寸没被重设）
    assert.equal(g['5'].inputs.seed, 42)
    assert.equal(g['4'].inputs.width, 512)
    assert.deepEqual(g['5'].inputs.model, ['1', 0])
    assert.deepEqual(g['5'].inputs.positive, ['2', 0])
    assert.deepEqual(g['5'].inputs.negative, ['3', 0])
  } finally {
    await server.close()
  }
})

test('comfy_run mode="edit"：原工作流挂了 LoRA 时，提示词文档必须并进提示词（k120）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comfyui-edit-doc-'))
  const ORIGINAL = {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'ckpt.safetensors' } },
    2: { class_type: 'LoraLoader', inputs: { lora_name: 'luna_anima_v1.safetensors', model: ['1', 0], clip: ['1', 1] } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['2', 1] } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['2', 1] } },
    5: { class_type: 'KSampler', inputs: { seed: 42, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['2', 0], positive: ['3', 0], negative: ['4', 0], latent_image: ['6', 0] } },
    6: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    7: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    8: { class_type: 'SaveImage', inputs: { images: ['7', 0], filename_prefix: 'orig' } },
  }
  const server = await startFakeComfy({ history: { 'p-orig': { prompt: ORIGINAL } } })
  try {
    await writeFile(join(root, 'luna_anima_v1.txt'), [
      '这套是 Luna Anima v1 训的。',
      '',
      '## 提示词',
      'masterpiece, best quality, silver long hair, green eyes',
      '',
      '负面：',
      'worst quality, bad anatomy, extra fingers',
    ].join('\n'))
    const { tools } = boot({
      baseUrl: server.baseUrl,
      timeoutMs: 2000,
      loraDocs: { dir: root, maxChars: 500 },
    })
    const result = await tools.get('comfy_run').execute(
      { mode: 'edit', image_prompt_id: 'p-orig', prompt: 'a dog' },
      createExec(),
    )
    assert.match(result.text, /luna_anima_v1\.txt/)
    assert.match(result.text, /已并入 prompt/)
    assert.match(result.text, /负面 \d+ 字并进了 negative prompt/)

    const submitted = JSON.parse(server.promptIds[0])
    assert.match(submitted.prompt['3'].inputs.text, /silver long hair/)
    assert.match(submitted.prompt['4'].inputs.text, /worst quality, bad anatomy, extra fingers/)
    assert.equal(submitted.prompt['5'].inputs.seed, 42)
  } finally {
    await rm(root, { recursive: true, force: true })
    await server.close()
  }
})

test('comfy_run mode="edit"：lora_doc:"off" 跳过文档并说明', async () => {
  const root = await mkdtemp(join(tmpdir(), 'comfyui-edit-off-'))
  const ORIGINAL = {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'ckpt.safetensors' } },
    2: { class_type: 'LoraLoader', inputs: { lora_name: 'luna_anima_v1.safetensors', model: ['1', 0], clip: ['1', 1] } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['2', 1] } },
    4: { class_type: 'KSampler', inputs: { seed: 42, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['2', 0], positive: ['3', 0], negative: ['3', 0], latent_image: ['5', 0] } },
    5: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    6: { class_type: 'VAEDecode', inputs: { samples: ['4', 0], vae: ['1', 2] } },
    7: { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'orig' } },
  }
  const server = await startFakeComfy({ history: { 'p-orig': { prompt: ORIGINAL } } })
  try {
    await writeFile(join(root, 'luna_anima_v1.txt'), '## 提示词\nsilver long hair, green eyes')
    const { tools } = boot({
      baseUrl: server.baseUrl,
      timeoutMs: 2000,
      loraDocs: { dir: root, maxChars: 500 },
    })
    const result = await tools.get('comfy_run').execute(
      { mode: 'edit', image_prompt_id: 'p-orig', prompt: 'a dog', lora_doc: 'off' },
      createExec(),
    )
    assert.match(result.text, /lora_doc:"off"/)
    assert.match(result.text, /跳过了文档/)
    const submitted = JSON.parse(server.promptIds[0])
    assert.equal(submitted.prompt['3'].inputs.text, 'a dog')
  } finally {
    await rm(root, { recursive: true, force: true })
    await server.close()
  }
})

test('comfy_run：graph 模式挂了 LoRA 但没有文档时，结果里说清没查文档', async () => {
  const server = await startFakeComfy()
  try {
    const { tools } = boot({ baseUrl: server.baseUrl, timeoutMs: 2000, loraDocs: { dir: '', maxChars: 500 } })
    const graph = {
      1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'ckpt.safetensors' } },
      2: { class_type: 'LoraLoader', inputs: { lora_name: 'luna_anima_v1.safetensors', model: ['1', 0], clip: ['1', 1] } },
      3: { class_type: 'CLIPTextEncode', inputs: { text: 'a girl', clip: ['2', 1] } },
    }
    const result = await tools.get('comfy_run').execute({ mode: 'graph', graph }, createExec())
    assert.match(result.text, /没配「LoRA 提示词」目录/)
    assert.match(result.text, /没查文档/)
  } finally {
    await server.close()
  }
})

test('comfy_run mode="edit"：缺 prompt / image_prompt_id 在联网前就被拦', async () => {
  // baseUrl 指向死端口：参数校验若排在联网后会被 ECONNREFUSED 盖掉
  const { tools } = boot({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 })
  const run = tools.get('comfy_run')
  await assert.rejects(() => run.execute({ mode: 'edit' }, createExec()), /必须给 prompt/)
  await assert.rejects(() => run.execute({ mode: 'edit', prompt: 'x' }, createExec()), /image_prompt_id/)
})

test('comfy_run mode="edit"：原工作流里没有可改的提示词节点 → 报错不瞎提交', async () => {
  const NO_PROMPT = {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'ckpt.safetensors' } },
    4: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    5: { class_type: 'KSampler', inputs: { seed: 1, model: ['1', 0], positive: ['1', 0], negative: ['1', 0], latent_image: ['4', 0] } },
    7: { class_type: 'SaveImage', inputs: { images: ['5', 0], filename_prefix: 'orig' } },
  }
  const server = await startFakeComfy({ history: { 'p-x': { prompt: NO_PROMPT } } })
  try {
    const { tools } = boot({ baseUrl: server.baseUrl, timeoutMs: 2000 })
    await assert.rejects(
      () => tools.get('comfy_run').execute({ mode: 'edit', image_prompt_id: 'p-x', prompt: 'a dog' }, createExec()),
      /没有可改的提示词节点/,
    )
    assert.equal(server.promptIds.length, 0, '不该提交')
  } finally {
    await server.close()
  }
})

test('comfy_run：三件套按模型系列自动搭配 CLIPLoader.type，并把搭配提醒写进结果', async () => {
  const server = await startFakeComfy({
    diffusion_models: ['flux1-dev.safetensors'],
    text_encoders: ['clip_l.safetensors', 't5xxl_fp16.safetensors'],
    vae: ['ae.safetensors'],
  })
  try {
    const { tools } = boot({ baseUrl: server.baseUrl, timeoutMs: 2000 })
    const result = await tools.get('comfy_run').execute({ mode: 'template', prompt: 'a cat' }, createExec())
    assert.match(result.text, /CLIPLoader\.type=flux/)
    assert.match(result.text, /t5xxl_fp16\.safetensors/)
    // Flux 的双编码器限制要有提醒
    assert.match(result.text, /搭配提醒/)
    const submitted = JSON.parse(server.promptIds[0])
    assert.equal(submitted.prompt['2'].inputs.type, 'flux')
    assert.equal(submitted.prompt['2'].inputs.clip_name, 't5xxl_fp16.safetensors')
  } finally {
    await server.close()
  }
})

test('comfy_run 暴露 clipType 覆盖参数，clip/vae 说明指向自动匹配', () => {
  const { tools } = boot()
  const params = tools.get('comfy_run').parameters.properties
  assert.ok(params.clipType, 'comfy_run 没有 clipType 参数')
  assert.equal(params.clipType.type, 'string')
  assert.match(params.clipType.description, /object_info|CLIPLoader/)
  assert.match(params.clip.description, /自动匹配/)
  assert.match(params.vae.description, /自动匹配/)
})

test('带 timeoutMs 的工具都给了正的毫秒数', () => {
  const { tools } = boot()
  for (const [name, definition] of tools) {
    if (definition.timeoutMs === undefined) continue
    assert.equal(typeof definition.timeoutMs, 'number', `${name} 的 timeoutMs 不是数字`)
    assert.ok(definition.timeoutMs > 0, `${name} 的 timeoutMs 不是正数`)
  }
})
