/**
 * lib/job-manager.mjs —— 统一任务管理系统（Job Manager）
 * ============================================================================
 * 职责（Host 侧，零 @deepseek-ai/* 依赖，纯内存 + 可序列化快照）：
 *   1. 统一登记/查询/更新 ComfyUI 生成任务的进程内状态；
 *   2. 状态机：queued → running → succeeded | failed | cancelled（内部归一），
 *      终态不可再迁移（CAS 式判定，杜绝「重复完成 / 重复写索引」）；
 *   3. 并发上限：提交前检查本地计数 + 可选外部队列探测，超限拒绝排队；
 *   4. 失败重试：仅对 failed 且允许重试的任务，且需调用方显式授权（retryToken）；
 *   5. 耗时 / 尝试次数统计；
 *   6. 会话重启后可从持久化索引 + ComfyUI history 恢复（restore）。
 *
 * 状态一致性约定：
 *   - 所有迁移在单进程内同步发生（Promise 微任务队列天然串行），终态用
 *     `finalized` 标志 + status 双重判定，任何进入终态的任务不可再被 transition。
 *   - 本模块不冒充跨进程锁；跨 DSH 进程共享同一 ComfyUI 时，并发上限是
 *     「尽力而为」的本地约束，最终以 ComfyUI 自身队列为准。
 * ============================================================================
 */

/** 统一任务状态枚举（对外口径，与 DSH 约定一致）。 */
export const JOB_STATUS = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
})

const FINAL = new Set([JOB_STATUS.SUCCEEDED, JOB_STATUS.FAILED, JOB_STATUS.CANCELLED])

/** 把 ComfyUI 各版本状态归一到统一状态；未知返回 null 让调用方决定。 */
export function normalizeJobStatus(status) {
  const s = String(status ?? '').toLowerCase()
  if (s === 'success' || s === 'completed' || s === 'succeeded') return JOB_STATUS.SUCCEEDED
  if (s === 'error' || s === 'execution_error' || s === 'failed' || s === 'failure') return JOB_STATUS.FAILED
  if (s === 'interrupted' || s === 'execution_interrupted' || s === 'cancelled' || s === 'canceled') return JOB_STATUS.CANCELLED
  if (s === 'running' || s === 'in_progress') return JOB_STATUS.RUNNING
  if (s === 'queued' || s === 'pending') return JOB_STATUS.QUEUED
  return null
}

/**
 * 造一个 Job Manager。
 * @param {{maxConcurrent?: number, probeQueue?: ()=>Promise<number>, maxRetries?: number}} options
 *   maxConcurrent  本地并发上限（默认 2）
 *   probeQueue     可选：探测 ComfyUI 外部队列积压量的函数，返回排队数
 *   maxRetries     单任务最多重试次数（默认 0 = 不自动重试；重试仍需授权）
 */
export function createJobManager({
  maxConcurrent = 2,
  probeQueue = null,
  maxRetries = 0,
} = {}) {
  const cap = Number.isInteger(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : 2
  const retries = Number.isInteger(maxRetries) && maxRetries >= 0 ? maxRetries : 0

  /** @type {Map<string, object>} */
  const jobs = new Map()

  /** 判定一个 job 是否处于终态。 */
  const isFinal = (job) => FINAL.has(job.status)

  /** 本地「活跃」（排队/运行中）任务数。 */
  const activeCount = () => [...jobs.values()].filter((j) => !isFinal(j)).length

  /**
   * 提交前检查：本地计数 + 外部队列探测（若有）是否已到上限。
   * @returns {{ok:boolean, reason?:string, active:number, external?:number}}
   */
  async function canEnqueue() {
    const active = activeCount()
    let external = 0
    if (typeof probeQueue === 'function') {
      try { external = Number(await probeQueue()) || 0 } catch { /* 探测失败不阻塞，按本地计数判 */ }
    }
    const total = active + external
    if (total >= cap) {
      return { ok: false, reason: `已达并发上限（本地 ${active} + 队列 ${external} ≥ ${cap}）`, active, external }
    }
    return { ok: true, active, external }
  }

  /**
   * 登记一个新任务（queued）。
   * @param {string} promptId
   * @param {{title?:string, graphHash?:string, params?:object}} meta
   * @returns {{ok:boolean, reason?:string, job?:object}}
   */
  function register(promptId, meta = {}) {
    const id = String(promptId ?? '').trim()
    if (!id) return { ok: false, reason: 'promptId 不能为空' }
    if (jobs.has(id)) return { ok: false, reason: '该 promptId 已在本地登记', job: jobs.get(id) }
    const now = Date.now()
    const job = {
      promptId: id,
      status: JOB_STATUS.QUEUED,
      submittedAt: now,
      startedAt: null,
      endedAt: null,
      attempts: 1,
      graphHash: typeof meta.graphHash === 'string' ? meta.graphHash : '',
      params: meta.params ?? null,
      title: typeof meta.title === 'string' ? meta.title : '',
      error: null,
    }
    jobs.set(id, job)
    return { ok: true, job }
  }

  /**
   * 状态迁移。终态不可再迁移（返回 ok:false）。
   * @returns {{ok:boolean, reason?:string, job?:object, changed?:boolean}}
   */
  function transition(promptId, status, extra = {}) {
    const id = String(promptId ?? '').trim()
    const job = jobs.get(id)
    if (!job) return { ok: false, reason: '任务未登记' }
    if (!FINAL.has(status)) return { ok: false, reason: `非法状态 ${status}` }
    if (isFinal(job)) {
      return { ok: false, reason: `任务已在终态 ${job.status}，不可迁移到 ${status}`, job, changed: false }
    }
    job.status = status
    const now = Date.now()
    if (status === JOB_STATUS.RUNNING) {
      job.startedAt = job.startedAt ?? now
    } else {
      job.endedAt = now
    }
    if (extra.error !== undefined) job.error = extra.error
    return { ok: true, job, changed: true }
  }

  /** 标记 running（幂等：已在 running 不再改 startedAt）。 */
  function markRunning(promptId) {
    const id = String(promptId ?? '').trim()
    const job = jobs.get(id)
    if (!job) return { ok: false, reason: '任务未登记' }
    if (isFinal(job)) return { ok: false, reason: '任务已在终态' }
    if (job.status !== JOB_STATUS.RUNNING) {
      job.status = JOB_STATUS.RUNNING
      job.startedAt = job.startedAt ?? Date.now()
      return { ok: true, job, changed: true }
    }
    return { ok: true, job, changed: false }
  }

  /** 成功。 */
  function markSucceeded(promptId) {
    return transition(promptId, JOB_STATUS.SUCCEEDED)
  }

  /** 失败。 */
  function markFailed(promptId, error) {
    return transition(promptId, JOB_STATUS.FAILED, { error: error ? String(error) : undefined })
  }

  /** 取消。 */
  function markCancelled(promptId) {
    return transition(promptId, JOB_STATUS.CANCELLED)
  }

  /**
   * 失败重试：仅对 failed 且 attempts 未超 maxRetries 的任务，且需授权。
   * @param {string} promptId
   * @param {boolean} authorized 是否经用户授权（false 直接拒绝）
   * @returns {{ok:boolean, reason?:string, job?:object}}
   */
  function retry(promptId, authorized = false) {
    const id = String(promptId ?? '').trim()
    const job = jobs.get(id)
    if (!job) return { ok: false, reason: '任务未登记' }
    if (!authorized) return { ok: false, reason: '失败重试需用户授权', job }
    if (job.status !== JOB_STATUS.FAILED) return { ok: false, reason: `任务处于 ${job.status}，不可重试`, job }
    if (job.attempts >= retries + 1) return { ok: false, reason: `已达重试上限 ${retries}`, job }
    job.status = JOB_STATUS.QUEUED
    job.attempts += 1
    job.startedAt = null
    job.endedAt = null
    job.error = null
    return { ok: true, job }
  }

  /** 查询单任务。 */
  function get(promptId) {
    return jobs.get(String(promptId ?? '').trim()) ?? null
  }

  /** 列出全部（可过滤状态）。 */
  function list(filter = null) {
    const all = [...jobs.values()]
    if (filter) return all.filter((j) => j.status === filter)
    return all
  }

  /** 活跃任务数。 */
  function active() {
    return activeCount()
  }

  /** 序列化快照（供诊断/落盘）。 */
  function snapshot() {
    return {
      active: activeCount(),
      total: jobs.size,
      jobs: [...jobs.values()].map((j) => ({ ...j })),
    }
  }

  /**
   * 从外部记录恢复（会话重启后重建内存态）。
   * @param {Array<{promptId:string, status?:string, submittedAt?:string, title?:string}>} records
   */
  function restore(records = []) {
    for (const r of records ?? []) {
      const id = String(r?.promptId ?? '').trim()
      if (!id || jobs.has(id)) continue
      const status = normalizeJobStatus(r?.status) ?? JOB_STATUS.QUEUED
      jobs.set(id, {
        promptId: id,
        status,
        submittedAt: r?.submittedAt ? Date.parse(r.submittedAt) || Date.now() : Date.now(),
        startedAt: null,
        endedAt: FINAL.has(status) ? (r?.submittedAt ? Date.parse(r.submittedAt) || Date.now() : Date.now()) : null,
        attempts: 1,
        graphHash: '',
        params: null,
        title: typeof r?.title === 'string' ? r.title : '',
        error: null,
      })
    }
    return jobs.size
  }

  return {
    JOB_STATUS,
    normalizeJobStatus,
    canEnqueue,
    register,
    transition,
    markRunning,
    markSucceeded,
    markFailed,
    markCancelled,
    retry,
    get,
    list,
    active,
    snapshot,
    restore,
  }
}
