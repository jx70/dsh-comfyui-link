/**
 * test/comfy-control.test.mjs —— comfy_control 四个 action + comfy_result 成功路径
 * ============================================================================
 * 补齐审计报告的 P0 空白：comfy_control（cancel/interrupt/clear_queue/free_vram）
 * 与 comfy_result 取图成功路径此前只有离线文案测试。
 * ============================================================================
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { createExec, createFakeCtx } from './helpers/fake-ctx.mjs'

const plugin = await import('../index.js')

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0, 0, 0, 1])

/** 记录各类控制请求的假 ComfyUI。 */
function startFakeComfy() {
  const calls = { cancel: [], interrupt: 0, clear: 0, free: 0, systemStats: 0 }
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const json = (data, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)) }
    if (req.method === 'GET' && url.pathname === '/system_stats') {
      calls.systemStats += 1
      return json({ devices: [{ name: 'Fake GPU', vram_free: 8 * 2 ** 30, vram_total: 8 * 2 ** 30 }], system: {} })
    }
    if (req.method === 'GET' && url.pathname === '/queue') {
      return json({ queue_running: [], queue_pending: [] })
    }
    if (req.method === 'GET' && url.pathname.startsWith('/models/')) {
      return json([])
    }
    if (req.method === 'GET' && url.pathname.startsWith('/object_info/')) {
      return json({})
    }
    if (req.method === 'GET' && url.pathname === '/api/jobs') {
      return json({ jobs: [] })
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/jobs/')) {
      return json({ status: 'completed' })
    }
    if (req.method === 'GET' && url.pathname.startsWith('/history/')) {
      const id = decodeURIComponent(url.pathname.slice('/history/'.length))
      return json({ [id]: { prompt: [0, { 1: { class_type: 'EmptyLatentImage', inputs: {} } }, {}], outputs: { 9: { images: [{ filename: 'out.png', type: 'output', subfolder: 'dsh' }] } } } })
    }
    if (req.method === 'GET' && url.pathname === '/view') {
      res.writeHead(200, { 'content-type': 'image/png' })
      return res.end(PNG)
    }
    // control 端点
    if (req.method === 'POST' && url.pathname.startsWith('/api/jobs/') && url.pathname.endsWith('/cancel')) {
      calls.cancel.push(decodeURIComponent(url.pathname.split('/')[3]))
      return json({ cancelled: true })
    }
    if (req.method === 'POST' && url.pathname === '/interrupt') {
      calls.interrupt += 1
      return json({})
    }
    if (req.method === 'POST' && url.pathname === '/queue') {
      calls.clear += 1
      return json({})
    }
    if (req.method === 'POST' && url.pathname === '/free') {
      calls.free += 1
      return json({})
    }
    json({}, 404)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        calls,
        close: () => new Promise((done) => server.close(done)),
      })
    })
  })
}

function boot(config) {
  const fake = createFakeCtx()
  plugin.apply(fake.ctx, config)
  return fake
}

test('comfy_control cancel 发取消请求', async () => {
  const comfy = await startFakeComfy()
  try {
    const fake = boot({ baseUrl: comfy.baseUrl })
    const tool = fake.tools.get('comfy_control')
    const r = await tool.execute({ action: 'cancel', prompt_id: 'p1' }, createExec())
    assert.match(r.text, /已取消/)
    assert.deepEqual(comfy.calls.cancel, ['p1'])
  } finally { await comfy.close() }
})

test('comfy_control cancel 缺 prompt_id 报错', async () => {
  const comfy = await startFakeComfy()
  try {
    const fake = boot({ baseUrl: comfy.baseUrl })
    const tool = fake.tools.get('comfy_control')
    await assert.rejects(() => tool.execute({ action: 'cancel' }, createExec()), /prompt_id/)
  } finally { await comfy.close() }
})

test('comfy_control interrupt / clear_queue / free_vram 都发请求', async () => {
  const comfy = await startFakeComfy()
  try {
    const fake = boot({ baseUrl: comfy.baseUrl })
    const tool = fake.tools.get('comfy_control')
    await tool.execute({ action: 'interrupt' }, createExec())
    await tool.execute({ action: 'clear_queue' }, createExec())
    await tool.execute({ action: 'free_vram' }, createExec())
    assert.equal(comfy.calls.interrupt, 1)
    assert.equal(comfy.calls.clear, 1)
    assert.equal(comfy.calls.free, 1)
  } finally { await comfy.close() }
})

test('comfy_control 未知 action 报错', async () => {
  const comfy = await startFakeComfy()
  try {
    const fake = boot({ baseUrl: comfy.baseUrl })
    const tool = fake.tools.get('comfy_control')
    await assert.rejects(() => tool.execute({ action: 'boom' }, createExec()), /不认识/)
  } finally { await comfy.close() }
})

test('comfy_result 成功取回图并报路径', async () => {
  const comfy = await startFakeComfy()
  try {
    const fake = boot({ baseUrl: comfy.baseUrl })
    const tool = fake.tools.get('comfy_result')
    const r = await tool.execute({ prompt_id: 'p1', wait_seconds: 0 }, createExec())
    assert.match(r.text, /out\.png/)
    assert.equal(r.images.length, 1)
    assert.equal(r.images[0].attachmentId, 'att_out.png')
  } finally { await comfy.close() }
})
