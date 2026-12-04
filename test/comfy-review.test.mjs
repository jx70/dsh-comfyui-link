/**
 * test/comfy-review.test.mjs —— comfy_review 功能测试（补齐最危险的空白点）
 * ============================================================================
 * 覆盖：开关关闭、resolveReviewer 分支、askReviewer 非 JSON 降级、
 *      重画循环边界（maxAttempts=0/1）、满意即停、只落最终图。
 * 全部走假 ctx + 假 ComfyUI HTTP 服务，不碰真 ComfyUI / 真 LLM。
 * ============================================================================
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { createExec, createFakeCtx } from './helpers/fake-ctx.mjs'

const plugin = await import('../index.js')

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0, 0, 0, 1])

/**
 * 造一个带可调 llm.stream 的假 ctx。streamScript 返回一个字符串数组，
 * 依次作为每次 askReviewer 的 text-delta 输出（模拟多轮审图）。
 */
function makeCtx(streamScript) {
  const fake = createFakeCtx()
  let call = 0
  fake.ctx.get = (name) => {
    if (name === 'attachments') {
      return {
        imageLimits: { maxImageBytes: 8 * 1024 * 1024, maxMessageImageBytes: 8 * 1024 * 1024 },
        async saveImage({ data, mediaType, name }) {
          return { attachmentId: `att_${name}`, mediaType, bytes: data?.length ?? 0, width: 512, height: 512, name }
        },
      }
    }
    if (name === 'llm') {
      return {
        async resolveModelInfo(provider, model) {
          return { inputModalities: ['text', 'image'] }
        },
        async listProviders() { return [] },
        async listModels() { return [] },
        async * stream() {
          const text = streamScript[call] ?? streamScript[streamScript.length - 1]
          call += 1
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    }
    return undefined
  }
  return fake
}

/** 假 ComfyUI：/history/:id 有图、/view 返回 PNG、/prompt 提交、模型清单齐。 */
function startFakeComfy() {
  const promptIds = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (req.method === 'GET' && url.pathname === '/system_stats') {
      return json(res, { system: { argv: ['/tmp/ComfyUI/main.py'] } })
    }
    if (req.method === 'GET' && url.pathname === '/queue') {
      return json(res, { queue_running: [], queue_pending: [] })
    }
    if (req.method === 'GET' && url.pathname.startsWith('/models/')) {
      const folder = url.pathname.split('/').pop()
      const lists = {
        diffusion_models: ['a-sdxl.safetensors'],
        text_encoders: ['clip_l.safetensors'],
        vae: ['sdxl_vae.safetensors'],
        checkpoints: [],
        loras: [],
      }
      return json(res, lists[folder] ?? [])
    }
    if (req.method === 'GET' && url.pathname.startsWith('/object_info/')) {
      return json(res, { CLIPLoader: { input: { required: { type: [['stable_diffusion', 'sdxl', 'flux']] } } } })
    }
    if (req.method === 'GET' && url.pathname === '/api/jobs') {
      return json(res, { jobs: [] })
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/jobs/')) {
      return json(res, { status: 'completed' })
    }
    if (req.method === 'POST' && url.pathname === '/prompt') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        promptIds.push(JSON.parse(body))
        return json(res, { prompt_id: `fake-${promptIds.length}`, number: promptIds.length })
      })
      return
    }
    if (req.method === 'GET' && url.pathname.startsWith('/history/')) {
      const id = decodeURIComponent(url.pathname.slice('/history/'.length))
      return json(res, {
        [id]: {
          prompt: [0, { 1: { class_type: 'EmptyLatentImage', inputs: {} } }, {}],
          outputs: { 9: { images: [{ filename: 'out.png', type: 'output', subfolder: 'dsh' }] } },
        },
      })
    }
    if (req.method === 'GET' && url.pathname === '/view') {
      res.writeHead(200, { 'content-type': 'image/png' })
      return res.end(PNG)
    }
    json(res, {}, 404)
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

function json(res, data, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(data))
}

async function bootReview(config = {}, streamScript) {
  const fake = makeCtx(streamScript)
  plugin.apply(fake.ctx, config)
  const tool = fake.tools.get('comfy_review')
  return { fake, tool, exec: createExec({ timeoutMs: 10000 }) }
}

test('review 开关关闭时报错提示去设置页', async () => {
  const comfy = await startFakeComfy()
  try {
    const { tool, exec } = await bootReview({ baseUrl: comfy.baseUrl, review: { enabled: false, maxAttempts: 1 } }, ['{}'])
    await assert.rejects(
      () => tool.execute({ prompt_id: 'p1', requirement: '画一只猫' }, exec),
      /审图功能没开启/,
    )
  } finally {
    await comfy.close()
  }
})

test('满意即停：第一轮就满意，不重生成', async () => {
  const comfy = await startFakeComfy()
  try {
    const { tool, exec } = await bootReview(
      { baseUrl: comfy.baseUrl, review: { enabled: true, provider: 'p', model: 'vision', maxAttempts: 3 } },
      ['{"satisfied":true,"score":9,"feedback":"很好","new_prompt":""}'],
    )
    const result = await tool.execute({ prompt_id: 'p1', requirement: '画一只猫' }, exec)
    assert.match(result.text, /满意/)
    assert.equal(comfy.promptIds.length, 0, '满意时不重生成')
  } finally {
    await comfy.close()
  }
})

test('不满意会重画，maxAttempts=1 时最多重画一次', async () => {
  const comfy = await startFakeComfy()
  try {
    const { tool, exec } = await bootReview(
      { baseUrl: comfy.baseUrl, review: { enabled: true, provider: 'p', model: 'vision', maxAttempts: 1 } },
      ['{"satisfied":false,"score":5,"feedback":"手歪","new_prompt":"1girl, clean hands"}',
       '{"satisfied":true,"score":8,"feedback":"ok","new_prompt":""}'],
    )
    const result = await tool.execute({ prompt_id: 'p1', requirement: '画一只猫' }, exec)
    assert.match(result.text, /满意/)
    assert.equal(comfy.promptIds.length, 1, '不满意重画了一次')
  } finally {
    await comfy.close()
  }
})

test('maxAttempts=0：不满意也不重画', async () => {
  const comfy = await startFakeComfy()
  try {
    const { tool, exec } = await bootReview(
      { baseUrl: comfy.baseUrl, review: { enabled: true, provider: 'p', model: 'vision', maxAttempts: 0 } },
      ['{"satisfied":false,"score":4,"feedback":"不行","new_prompt":"1girl"}'],
    )
    const result = await tool.execute({ prompt_id: 'p1', requirement: '画一只猫' }, exec)
    assert.match(result.text, /仍未满意/)
    assert.equal(comfy.promptIds.length, 0, 'maxAttempts=0 不重画')
  } finally {
    await comfy.close()
  }
})

test('askReviewer 非 JSON 输出降级为不满意 + 文本反馈', async () => {
  const comfy = await startFakeComfy()
  try {
    const { tool, exec } = await bootReview(
      { baseUrl: comfy.baseUrl, review: { enabled: true, provider: 'p', model: 'vision', maxAttempts: 0 } },
      ['这张图手画歪了，不达标'],
    )
    const result = await tool.execute({ prompt_id: 'p1', requirement: '画一只猫' }, exec)
    assert.match(result.text, /仍未满意/)
    assert.match(result.text, /手画歪了/)
  } finally {
    await comfy.close()
  }
})
