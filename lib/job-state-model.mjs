/**
 * lib/job-state-model.mjs —— 统一任务/结果状态模型（PHASE17）
 * ============================================================================
 * 职责：把「任务已提交」到「生成证据有效」拆成可区分、可测试的状态阶梯，
 * 杜绝把任意一个中间状态直接当作最终成功。
 *
 * 与 lib/job-manager.mjs 的关系：
 *   - job-manager 管的是 ComfyUI 侧的执行状态（queued/running/succeeded/failed/cancelled）；
 *   - 本模块管的是「从提交到证据」的完整可信链路状态，是上一层的语义扩展；
 *   - 不修改 job-manager 的任何既有行为与测试。
 *
 * 核心原则：
 *   execution_succeeded ≠ output_verified ≠ evidence_created ≠ evidence 可支撑所有请求。
 */

export const JOB_STATE = Object.freeze({
  SUBMITTED: 'submitted',
  QUEUED: 'queued',
  RUNNING: 'running',
  EXECUTION_SUCCEEDED: 'execution_succeeded',
  EXECUTION_FAILED: 'execution_failed',
  OUTPUT_PENDING: 'output_pending',
  OUTPUT_VERIFIED: 'output_verified',
  EVIDENCE_CREATED: 'evidence_created',
  EVIDENCE_INVALID: 'evidence_invalid',
})

/** 阶梯顺序：只有前一级成立才能进下一级（失败/失效是旁路终态）。 */
export const STATE_RANK = Object.freeze({
  [JOB_STATE.SUBMITTED]: 0,
  [JOB_STATE.QUEUED]: 1,
  [JOB_STATE.RUNNING]: 2,
  [JOB_STATE.EXECUTION_SUCCEEDED]: 3,
  [JOB_STATE.OUTPUT_PENDING]: 4,
  [JOB_STATE.OUTPUT_VERIFIED]: 5,
  [JOB_STATE.EVIDENCE_CREATED]: 6,
})

const FAILURE_STATES = new Set([JOB_STATE.EXECUTION_FAILED, JOB_STATE.EVIDENCE_INVALID])

/** 把 ComfyUI /api/jobs 的归一状态映射成历史链路状态（不含输出与证据）。 */
export function stateFromJobStatus(status) {
  const s = String(status ?? '').toLowerCase()
  if (s === 'succeeded' || s === 'success' || s === 'completed') return JOB_STATE.EXECUTION_SUCCEEDED
  if (s === 'failed' || s === 'error' || s === 'execution_error' || s === 'failure') return JOB_STATE.EXECUTION_FAILED
  if (s === 'running' || s === 'in_progress') return JOB_STATE.RUNNING
  if (s === 'queued' || s === 'pending') return JOB_STATE.QUEUED
  return null
}

/**
 * 从 ComfyUI history entry 判断执行状态。
 * 生产代码原先「有 entry 即成功」，这里改为真正读 status.status_str。
 * @returns {{state:JOB_STATE|null, reason:string, errorMessage:string|null}}
 */
export function stateFromHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    return { state: null, reason: 'history 记录不存在', errorMessage: null }
  }
  const status = entry.status && typeof entry.status === 'object' ? entry.status : {}
  const statusStr = String(status.status_str ?? status.status ?? '').toLowerCase()
  if (statusStr === 'success' || statusStr === 'succeeded' || statusStr === 'completed') {
    return { state: JOB_STATE.EXECUTION_SUCCEEDED, reason: `history.status_str=${statusStr}`, errorMessage: null }
  }
  if (statusStr === 'error' || statusStr === 'execution_error' || statusStr === 'failed' || statusStr === 'failure') {
    const messages = Array.isArray(status.messages) ? status.messages : []
    const detail = messages.map((m) => {
      if (Array.isArray(m)) return m.slice(1).join(' ')
      return m?.message ?? m?.text ?? ''
    }).filter(Boolean).join('; ').slice(0, 500)
    return {
      state: JOB_STATE.EXECUTION_FAILED,
      reason: `history.status_str=${statusStr}`,
      errorMessage: detail || statusStr,
    }
  }
  // status_str 缺失：不能当成功，保守降为 output_pending，等待真实输出佐证。
  return { state: JOB_STATE.OUTPUT_PENDING, reason: 'history 未明确报告执行成功', errorMessage: null }
}

/**
 * 幂等状态转换：只允许沿阶梯前进；终态（失败/失效）不可回退；同级/低级不产生变更。
 * @returns {{ok:boolean, state:JOB_STATE, changed:boolean, reason:string}}
 */
export function transitionState(current, next, { source = '' } = {}) {
  const cur = Object.values(JOB_STATE).includes(current) ? current : JOB_STATE.SUBMITTED
  const to = Object.values(JOB_STATE).includes(next) ? next : null
  if (!to) return { ok: false, state: cur, changed: false, reason: '目标状态非法' }
  if (cur === to) return { ok: true, state: cur, changed: false, reason: `已是 ${cur}（幂等）` }
  if (FAILURE_STATES.has(cur)) {
    return { ok: false, state: cur, changed: false, reason: `任务已处于终态 ${cur}，不可迁移到 ${to}` }
  }
  if (FAILURE_STATES.has(to)) {
    return { ok: true, state: to, changed: true, reason: `由 ${source || '内部判定'} 标记为 ${to}` }
  }
  const curRank = STATE_RANK[cur] ?? -1
  const toRank = STATE_RANK[to] ?? -1
  if (toRank < curRank) {
    return { ok: false, state: cur, changed: false, reason: `不可从 ${cur} 回退到 ${to}` }
  }
  return { ok: true, state: to, changed: true, reason: `由 ${source || '内部判定'} 推进到 ${to}（${curRank}→${toRank}）` }
}

/** 判断一个状态是否已经代表「真实生成证据可支撑」。 */
export function hasGenerationEvidence(state) {
  return state === JOB_STATE.EVIDENCE_CREATED
}

/** 工具展示用的中文状态。 */
export function describeState(state) {
  const map = {
    [JOB_STATE.SUBMITTED]: '已提交（尚未进入队列）',
    [JOB_STATE.QUEUED]: '排队中',
    [JOB_STATE.RUNNING]: '执行中',
    [JOB_STATE.EXECUTION_SUCCEEDED]: 'ComfyUI 报告执行成功（输出未确认）',
    [JOB_STATE.EXECUTION_FAILED]: 'ComfyUI 报告执行失败',
    [JOB_STATE.OUTPUT_PENDING]: '执行完成但输出未确认',
    [JOB_STATE.OUTPUT_VERIFIED]: '输出文件已验证（证据未创建）',
    [JOB_STATE.EVIDENCE_CREATED]: '真实生成证据已创建',
    [JOB_STATE.EVIDENCE_INVALID]: '证据已失效，需重新验证',
  }
  return map[state] ?? '状态未知'
}
