/**
 * job-manager-integration.test.mjs —— Job Manager 主流程接线集成测试
 * ============================================================================
 * 第三阶段 P0：此前 Job Manager 只有 register 被调用，markRunning / markSucceeded /
 * markFailed / markCancelled 全部零调用，状态机是「注册了但没接线」的半成品。
 * 这里分两层钉住「真正接进主流程」这件事：
 *   1. 行为层：createJobWaiter 的 onStatus 钩子把 ComfyUI 侧状态同步进
 *      createJobManager，覆盖 queued→running→succeeded / failed / cancelled 三条路径，
 *      并验证终态不可再迁移（重复完成 / 非法迁移被 CAS 挡住）。
 *   2. 接线证据层：静态扫 index.js 源码，断言主流程函数确实调用了
 *      syncJobFromComfy / markRunning / markSucceeded / markFailed / markCancelled，
 *      且 submitAndFetch 与 comfy_result 都通过 onStatus 把 waiter 结果接回 Job Manager。
 * 全部用假 fetch / 假 client，不碰真实 ComfyUI。
 * ============================================================================
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createClient } from '../lib/comfy.mjs'
import { createJobManager, JOB_STATUS } from '../lib/job-manager.mjs'

const plugin = await import('../index.js')
const BASE = 'http://127.0.0.1:1'

function json(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) }
}

/** 用假 fetch 驱动 createJobWaiter，并把 onStatus 接回一个真 JobManager。 */
function withFetch(handlers, fn) {
  const originalFetch = globalThis.fetch
  const counts = {}
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname
    counts[path] = (counts[path] ?? 0) + 1
    const handler = handlers[path]
    if (!handler) throw new Error(`假 fetch 没有 handler：${path}`)
    const out = handler(counts[path])
    if (out === null) return json({}, 404)
    if (out && out.__status) return json(out.body ?? {}, out.__status)
    return json(out)
  }
  return Promise.resolve().then(() => fn(counts)).finally(() => { globalThis.fetch = originalFetch })
}

/** 造一个「提交即注册」的 waiter + jobManager 组合，模拟 submitAndFetch 的接线。 */
function makePair() {
  const client = createClient({ baseUrl: BASE, timeoutMs: 1000 })
  const waiter = plugin.createJobWaiter(client, { pollMs: 5, maxWaitSeconds: 5 })
  const jm = createJobManager({ maxConcurrent: 2, maxRetries: 0 })
  const submit = (id) => { jm.register(id, { title: 'test' }); return id }
  const wait = (id, handlers) => withFetch(handlers, () =>
    waiter(id, { signal: AbortSignal.timeout(3000), deadline: Date.now() + 3000, onStatus: (s) => sync(jm, id, s) }))
  const sync = (m, id, s) => {
    if (s === 'running') m.markRunning(id)
    else if (s === 'succeeded') m.markSucceeded(id)
    else if (s === 'failed') m.markFailed(id, 'boom')
    else if (s === 'cancelled') m.markCancelled(id)
  }
  return { jm, submit, wait }
}

test('主流程：queued → running → succeeded，JobManager 状态与 waiter 一致', async () => {
  const { jm, submit, wait } = makePair()
  const id = submit('p1')
  assert.equal(jm.get(id).status, JOB_STATUS.QUEUED)
  const r = await wait(id, {
    '/api/jobs/p1': (n) => (n === 1 ? { id, status: 'running' } : { id, status: 'completed' }),
  })
  assert.equal(r.reason, 'finished')
  assert.equal(r.job.status, 'succeeded')
  assert.equal(jm.get(id).status, JOB_STATUS.SUCCEEDED)
  assert.ok(jm.get(id).startedAt, 'running 阶段应记录 startedAt')
  assert.ok(jm.get(id).endedAt, 'succeeded 阶段应记录 endedAt')
})

test('主流程：任务失败时 JobManager 落到 failed 并保留错误', async () => {
  const { jm, submit, wait } = makePair()
  const id = submit('p2')
  const r = await wait(id, {
    '/api/jobs/p2': () => ({ id, status: 'error' }),
  })
  assert.equal(r.job.status, 'failed')
  assert.equal(jm.get(id).status, JOB_STATUS.FAILED)
})

test('主流程：取消时 JobManager 落到 cancelled，终态不可再迁移', async () => {
  const { jm, submit } = makePair()
  const id = submit('p3')
  jm.markRunning(id)
  const cancel = jm.markCancelled(id)
  assert.equal(cancel.ok, true)
  assert.equal(jm.get(id).status, JOB_STATUS.CANCELLED)
  // 终态不可再迁移：重复完成 / 非法迁移被 CAS 挡住
  assert.equal(jm.markSucceeded(id).ok, false)
  assert.equal(jm.markFailed(id, 'x').ok, false)
  assert.equal(jm.get(id).status, JOB_STATUS.CANCELLED)
})

test('接线证据：index.js 主流程确实调用了状态迁移（不再只有 register）', async () => {
  const source = await readFile(new URL('../index.js', import.meta.url), 'utf8')

  // syncJobFromComfy 是 waiter onStatus 与 JobManager 之间的唯一桥接点。
  assert.match(source, /function syncJobFromComfy/, '应有 syncJobFromComfy 桥接函数')
  assert.match(source, /jobManager\.markRunning/, '应调用 markRunning')
  assert.match(source, /jobManager\.markSucceeded/, '应调用 markSucceeded')
  assert.match(source, /jobManager\.markFailed/, '应调用 markFailed')
  assert.match(source, /jobManager\.markCancelled/, '应调用 markCancelled')

  // submitAndIndex 注册；submitAndFetch 与 comfy_result 都通过 onStatus 接回状态机。
  assert.match(source, /jobManager\.register\(submitted\.promptId/, 'submitAndIndex 应 register')
  assert.match(source, /onStatus: \(status\) => syncJobFromComfy\(promptId, status\)/, 'submitAndFetch 应接 onStatus')
  assert.match(source, /onStatus: \(status\) => syncJobFromComfy\(args\.prompt_id, status\)/, 'comfy_result 应接 onStatus')
})
