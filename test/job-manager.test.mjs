/**
 * test/job-manager.test.mjs —— 统一任务管理系统的状态机 / 并发 / 重试授权
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createJobManager, JOB_STATUS, normalizeJobStatus } from '../lib/job-manager.mjs'

test('normalizeJobStatus 归一各版本状态', () => {
  assert.equal(normalizeJobStatus('success'), JOB_STATUS.SUCCEEDED)
  assert.equal(normalizeJobStatus('COMPLETED'), JOB_STATUS.SUCCEEDED)
  assert.equal(normalizeJobStatus('error'), JOB_STATUS.FAILED)
  assert.equal(normalizeJobStatus('execution_error'), JOB_STATUS.FAILED)
  assert.equal(normalizeJobStatus('interrupted'), JOB_STATUS.CANCELLED)
  assert.equal(normalizeJobStatus('in_progress'), JOB_STATUS.RUNNING)
  assert.equal(normalizeJobStatus('queued'), JOB_STATUS.QUEUED)
  assert.equal(normalizeJobStatus('unknown_blob'), null)
})

test('register → running → succeeded 正常迁移', () => {
  const m = createJobManager()
  const reg = m.register('p1', { title: 't' })
  assert.equal(reg.ok, true)
  assert.equal(reg.job.status, JOB_STATUS.QUEUED)
  assert.equal(m.markRunning('p1').ok, true)
  assert.equal(m.get('p1').status, JOB_STATUS.RUNNING)
  assert.equal(m.markSucceeded('p1').ok, true)
  assert.equal(m.get('p1').status, JOB_STATUS.SUCCEEDED)
  assert.equal(m.active(), 0)
})

test('终态不可再迁移（防重复完成）', () => {
  const m = createJobManager()
  m.register('p1')
  m.markSucceeded('p1')
  const again = m.markFailed('p1')
  assert.equal(again.ok, false)
  assert.equal(again.changed, false)
  assert.match(again.reason, /终态/)
  assert.equal(m.get('p1').status, JOB_STATUS.SUCCEEDED)
})

test('重复 register 同一 promptId 被拒', () => {
  const m = createJobManager()
  assert.equal(m.register('p1').ok, true)
  const dup = m.register('p1')
  assert.equal(dup.ok, false)
  assert.match(dup.reason, /已在本地登记/)
})

test('并发上限：本地计数 + 外部队列探测', async () => {
  const m = createJobManager({ maxConcurrent: 2, probeQueue: async () => 0 })
  assert.equal((await m.canEnqueue()).ok, true)
  m.register('p1'); m.register('p2')
  const blocked = await m.canEnqueue()
  assert.equal(blocked.ok, false)
  assert.match(blocked.reason, /并发上限/)
  m.markSucceeded('p1')
  assert.equal((await m.canEnqueue()).ok, true)
})

test('并发上限：probeQueue 抛错不阻塞，按本地计数判', async () => {
  const m = createJobManager({ maxConcurrent: 1, probeQueue: async () => { throw new Error('boom') } })
  m.register('p1')
  const blocked = await m.canEnqueue()
  assert.equal(blocked.ok, false)
})

test('失败重试需授权 + 次数上限', () => {
  const m = createJobManager({ maxRetries: 2 })
  m.register('p1')
  m.markRunning('p1')
  m.markFailed('p1', 'oom')
  // 未授权拒绝
  assert.equal(m.retry('p1', false).ok, false)
  // 授权成功，回到 queued，attempts 递增
  assert.equal(m.retry('p1', true).ok, true)
  assert.equal(m.get('p1').attempts, 2)
  assert.equal(m.get('p1').status, JOB_STATUS.QUEUED)
  // 再次失败 → 再重试
  m.markRunning('p1'); m.markFailed('p1', 'oom2')
  assert.equal(m.retry('p1', true).ok, true)
  assert.equal(m.get('p1').attempts, 3)
  // 第三次失败已达上限
  m.markRunning('p1'); m.markFailed('p1', 'oom3')
  const over = m.retry('p1', true)
  assert.equal(over.ok, false)
  assert.match(over.reason, /上限/)
})

test('restore 从记录重建，终态标记 endedAt', () => {
  const m = createJobManager()
  m.restore([
    { promptId: 'a', status: 'success', submittedAt: '2026-01-01T00:00:00Z' },
    { promptId: 'b', status: 'running' },
    { promptId: 'c', status: 'weird' },
  ])
  assert.equal(m.get('a').status, JOB_STATUS.SUCCEEDED)
  assert.ok(m.get('a').endedAt)
  assert.equal(m.get('b').status, JOB_STATUS.RUNNING)
  assert.equal(m.get('c').status, JOB_STATUS.QUEUED) // 未知态归 queued
})

test('snapshot 序列化不含函数引用', () => {
  const m = createJobManager()
  m.register('p1')
  const snap = m.snapshot()
  assert.equal(snap.total, 1)
  assert.equal(snap.active, 1)
  assert.deepEqual(Object.keys(snap.jobs[0]).sort(), ['attempts', 'endedAt', 'error', 'graphHash', 'params', 'promptId', 'startedAt', 'status', 'submittedAt', 'title'].sort())
})
