/**
 * lib/model-engine/dependency-verification.mjs —— 依赖验证五状态模型
 * ============================================================================
 * 职责（纯逻辑，零 I/O）：把 DependencyDescriptor 现有的 status/confidence/
 *   candidates/selected/fileFound/compatibilityVerified 字段，投影成一条
 *   不可跳级的阶段阶梯：
 *
 *     candidate → selected → matched → compatible → verified
 *
 * 立场（PHASE16 任务书 P0-2，硬约束）：
 *   · candidate：发现了可能符合要求的候选（文件名/目录扫描）。
 *   · selected：系统或用户选中了某个依赖（selected 非空或 fileFound）。
 *   · matched：被选中的依赖与目标架构的 Deployment Profile token 完成匹配。
 *   · compatible：有明确信息证明该依赖满足当前兼容性要求（compatibilityVerified）。
 *   · verified：另有符合要求的有效验证证据（由调用方推导后注入，本模块不自行造证据）。
 *
 * 绝不允许跳级：
 *   · 文件名相同 ≠ matched（必须目标架构有 profile 且 token 命中）。
 *   · 文件存在（fileFound） ≠ compatible。
 *   · 用户显式指定 ≠ compatible / verified。
 *   · unknown / unprofiled 架构没有 profile → 永不 matched，从而后续全 false。
 *   · compatibilityVerified 当前引擎恒 false（PHASE15 起），故 compatible/verified
 *     在缺乏真实证据时必然为 false —— 这是保守默认值，不是缺陷。
 *
 * 本模块不修改 descriptor，不新增重复字段，输出只读投影视图。
 * ============================================================================
 */
import { dependencyTokens, matchCandidates } from './dependency-matcher.mjs'

export const DEPENDENCY_STAGE = Object.freeze({
  CANDIDATE: 'candidate',
  SELECTED: 'selected',
  MATCHED: 'matched',
  COMPATIBLE: 'compatible',
  VERIFIED: 'verified',
})

/** 阶梯顺序（唯一来源）。 */
export const STAGE_ORDER = Object.freeze([
  DEPENDENCY_STAGE.CANDIDATE,
  DEPENDENCY_STAGE.SELECTED,
  DEPENDENCY_STAGE.MATCHED,
  DEPENDENCY_STAGE.COMPATIBLE,
  DEPENDENCY_STAGE.VERIFIED,
])

export function stageRank(stage) {
  const i = STAGE_ORDER.indexOf(stage)
  return i === -1 ? -1 : i
}

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}

/**
 * 计算单条依赖的阶段投影。
 *
 * @param {object} dependency DependencyDescriptor（或其原始对象）
 * @param {object} options
 *   options.verifiedByEvidence {boolean} 由 analyzer 用真实证据推导后传入；本模块不自行判定证据真伪。
 *   options.selectedOverride   {string|null} 可选：调用方已知的实际选择（不绕过 matched）。
 * @returns {object} {stage, stages:{...}, reasons:[], blocker:string|null}
 */
export function dependencyStage(dependency, options = {}) {
  const dep = isPlainObject(dependency) ? dependency : {}
  const opts = isPlainObject(options) ? options : {}
  const candidates = Array.isArray(dep.candidates) ? dep.candidates : []

  const explicitSelected = typeof opts.selectedOverride === 'string' && opts.selectedOverride
    ? opts.selectedOverride
    : (typeof dep.selected === 'string' && dep.selected ? dep.selected : null)
  const fileFound = dep.fileFound === true

  // matched 的目标：优先用被选中的文件名；否则看候选里是否命中 profile token。
  // 注意：unknown/unprofiled 架构 dependencyTokens 返回 []，这里自然落到 false。
  const architecture = typeof dep.architecture === 'string' ? dep.architecture : null
  const role = typeof dep.role === 'string' ? dep.role : null
  const tokens = architecture && role ? dependencyTokens(architecture, role) : []
  let matchedFile = ''
  if (tokens.length > 0 && explicitSelected) {
    const s = explicitSelected.toLowerCase()
    if (tokens.some((t) => s.includes(String(t).toLowerCase()))) matchedFile = explicitSelected
  }
  if (!matchedFile && tokens.length > 0) {
    const names = candidates.map((c) => (isPlainObject(c) && typeof c.filename === 'string')
      ? c.filename : (typeof c === 'string' ? c : ''))
    matchedFile = matchCandidates(names, tokens)
  }

  const reasons = []
  const blocker = null

  const candidate = candidates.length > 0
  const selected = Boolean(explicitSelected) || fileFound
  const matched = Boolean(matchedFile) && selected
  const compatible = matched && dep.compatibilityVerified === true
  const verified = compatible && opts.verifiedByEvidence === true

  if (!candidate) reasons.push('未发现候选依赖')
  if (candidate && !selected) reasons.push('有候选但尚未选择（不自动取目录第一个）')
  if (selected && !matched) {
    reasons.push(tokens.length === 0
      ? '目标架构无可用 Deployment Profile token，无法判定依赖匹配（unknown/unprofiled 保守保留）'
      : '被选中的依赖未命中目标架构要求（文件名相同不等于匹配）')
  }
  if (matched && !compatible) reasons.push('已匹配但无兼容性证据（compatibilityVerified=false）')
  if (compatible && !verified) reasons.push('已兼容但无有效验证证据')

  // 取最高连续达成的阶段（阶梯不可跳级）。
  let stage = DEPENDENCY_STAGE.CANDIDATE
  if (verified) stage = DEPENDENCY_STAGE.VERIFIED
  else if (compatible) stage = DEPENDENCY_STAGE.COMPATIBLE
  else if (matched) stage = DEPENDENCY_STAGE.MATCHED
  else if (selected) stage = DEPENDENCY_STAGE.SELECTED
  else if (!candidate) stage = null

  return {
    stage,
    stages: {
      candidate,
      selected,
      matched,
      compatible,
      verified,
    },
    reasons,
    blocker,
  }
}

/** 汇总一组依赖的阶段计数与阻塞项。 */
export function dependencyStagesSummary(dependencies, options = {}) {
  const list = Array.isArray(dependencies) ? dependencies : []
  const counts = { candidate: 0, selected: 0, matched: 0, compatible: 0, verified: 0, none: 0 }
  const blockers = []
  for (const d of list) {
    const proj = dependencyStage(d, options)
    if (!proj.stage) counts.none += 1
    else counts[proj.stage] += 1
    if (proj.blocker) blockers.push({ id: isPlainObject(d) ? d.id ?? null : null, reason: proj.blocker })
  }
  return { counts, blockers }
}
