/**
 * lib/model-engine/evidence-invalidation.mjs —— 验证证据失效判定
 * ============================================================================
 * 职责（纯逻辑，零 I/O）：给定一条 VerificationEvidence 与「当前观测状态」，
 *   判断该证据在当下是否仍然有效、哪些 scope 仍被支撑、哪些需要重新验证。
 *
 * 背景（PHASE14）：
 *   验证证据不能永久有效。模型文件被替换、依赖文件变化、工作流改动、运行时
 *   版本变化、输出文件丢失等，都可能使证据失效。但失效是「按 scope 收窄」，
 *   不是无条件清空：一个不相关节点的变化不应清掉所有模型证据。
 *
 * 立场（任务书硬约束）：
 *   · 报告声明（report_only）永不自动支撑引擎可信度。
 *   · 模型文件路径不变 ≠ 文件内容不变，必须靠 fingerprint 判定。
 *   · 输出文件丢失/内容变化只使 generation 级证据失效。
 *   · 不同变化触发不同的「重新验证」要求，不一律推倒重来。
 * ============================================================================
 */
import {
  EVIDENCE_INTEGRITY,
  EVIDENCE_TYPE,
} from './verification-evidence.mjs'
import { LEVEL_RANK } from './validation-levels.mjs'

const SKIP = Symbol('skip')

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}

function clean(v) {
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint') return SKIP
  if (typeof v === 'number') return Number.isFinite(v) ? v : SKIP
  // 字符串 / null / 布尔 / 对象 / 数组：原样返回。
  // 这里构造的返回值（valid/scope/invalidatedBy/requires/note）本身已是 JSON 安全对象，
  // scope 为布尔、invalidatedBy 为字符串数组、requires 为布尔对象，无需递归清洗。
  return v
}

function jsonSafe(v) {
  const c = clean(v)
  return c === SKIP ? null : c
}

/** 归一化当前观测状态。 */
function normalizeCurrent(current) {
  const src = isPlainObject(current) ? current : {}
  const depFp = isPlainObject(src.dependencyFingerprints) ? src.dependencyFingerprints : {}
  return {
    modelFingerprint: typeof src.modelFingerprint === 'string' ? src.modelFingerprint : null,
    workflowFingerprint: typeof src.workflowFingerprint === 'string' ? src.workflowFingerprint : null,
    runtimeFingerprint: typeof src.runtimeFingerprint === 'string' ? src.runtimeFingerprint : null,
    comfyuiVersion: typeof src.comfyuiVersion === 'string' ? src.comfyuiVersion : null,
    outputFingerprint: typeof src.outputFingerprint === 'string' ? src.outputFingerprint : null,
    outputFileExists: typeof src.outputFileExists === 'boolean' ? src.outputFileExists : null,
    // PHASE15 4A：生图参数范围（尺寸 / 加载路径）。PH13 的 512×512 checkpoint
    // 证据不得被 1024×1024 三件套直接继承 —— 证据适用范围必须参与失效判定。
    dimensions: isPlainObject(src.dimensions) ? {
      width: typeof src.dimensions.width === 'number' && Number.isFinite(src.dimensions.width) ? src.dimensions.width : null,
      height: typeof src.dimensions.height === 'number' && Number.isFinite(src.dimensions.height) ? src.dimensions.height : null,
      batch: typeof src.dimensions.batch === 'number' && Number.isFinite(src.dimensions.batch) ? src.dimensions.batch : null,
    } : null,
    loadingPath: typeof src.loadingPath === 'string' ? src.loadingPath : null,
    dependencyFingerprints: {
      text_encoder: typeof depFp.text_encoder === 'string' ? depFp.text_encoder : null,
      vae: typeof depFp.vae === 'string' ? depFp.vae : null,
      controlnet: typeof depFp.controlnet === 'string' ? depFp.controlnet : null,
      clip_vision: typeof depFp.clip_vision === 'string' ? depFp.clip_vision : null,
    },
    // PHASE16 P0-4：节点定义级与依赖架构级变化检测。
    // nodesFingerprint 是 { 节点名: 定义指纹 } 映射，只比对两边都存在的节点，
    // 无关节点变化不误伤；dependencyArchitectures 按 role 精确比对。
    nodesFingerprint: isPlainObject(src.nodesFingerprint)
      ? Object.fromEntries(Object.entries(src.nodesFingerprint)
        .filter(([k, v]) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && typeof v === 'string')
        .slice(0, 200))
      : null,
    dependencyArchitectures: isPlainObject(src.dependencyArchitectures)
      ? Object.fromEntries(Object.entries(src.dependencyArchitectures)
        .filter(([k, v]) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && typeof v === 'string')
        .slice(0, 50))
      : {},
  }
}

function mismatch(reason) {
  return { reason, requires: {} }
}

/**
 * 判定一条证据在给定当前状态下是否仍有效。
 *
 * @param {object} evidence VerificationEvidence
 * @param {object} current 当前观测状态
 * @returns {object} {valid, scope:{model,dependency,workflow,generation}, invalidatedBy, requires:{...}}
 */
export function evaluateEvidenceValidity(evidence, current) {
  const ev = isPlainObject(evidence) ? evidence : {}
  const cur = normalizeCurrent(current)

  // scope 初始全 true（若证据声明了对应 scope 才有意义，这里只判「失效」）。
  const scope = { model: true, dependency: true, workflow: true, generation: true }
  const invalidatedBy = []
  const requires = {
    reanalyze: false,
    reverifyDependency: false,
    reverifyWorkflow: false,
    regenerate: false,
  }

  // 证据类型决定其初始 scope 覆盖范围（模型级证据只支撑 model）。
  if (ev.evidenceType === EVIDENCE_TYPE.MODEL) {
    scope.dependency = scope.workflow = scope.generation = false
  } else if (ev.evidenceType === EVIDENCE_TYPE.DEPENDENCY) {
    scope.workflow = scope.generation = false
  } else if (ev.evidenceType === EVIDENCE_TYPE.WORKFLOW) {
    scope.generation = false
  }

  // 报告声明：永不自动支撑引擎可信度（但保留为历史记录）。
  if (ev.integrity === EVIDENCE_INTEGRITY.REPORT_ONLY) {
    invalidatedBy.push('证据完整性为 report_only（仅报告声明，无底层可验证材料），不自动支撑可信度')
    return jsonSafe({
      valid: false,
      scope: { model: false, dependency: false, workflow: false, generation: false },
      invalidatedBy,
      requires: { reanalyze: true, reverifyDependency: true, reverifyWorkflow: true, regenerate: true },
      note: '报告声明可保留为历史记录，但不能提升引擎可信度',
    })
  }

  const evScope = isPlainObject(ev.evidenceScope) ? ev.evidenceScope : {}

  // 0. PHASE15 4A：生图参数范围比对 —— 证据声明的 dimensions / loadingPath
  //    与当前观测不一致时，generation 级证据失效（要求重新生成），
  //    model / dependency 级证据不受影响（模型本身没变）。
  //    仅当"证据声明了"且"当前也声明了"且两者不一致才判失效；
  //    任一方未声明则保持历史宽容（PH13 证据没写 dimensions 时不误杀）。
  const evDim = isPlainObject(evScope.dimensions) ? evScope.dimensions : null
  const curDim = cur.dimensions
  let dimMismatch = false
  if (evDim && curDim) {
    for (const key of ['width', 'height', 'batch']) {
      const a = evDim[key]
      const b = curDim[key]
      if (a !== null && a !== undefined && b !== null && b !== undefined && a !== b) {
        dimMismatch = true
        break
      }
    }
  }
  if (dimMismatch) {
    scope.generation = false
    invalidatedBy.push(`生图尺寸范围不匹配（证据 ${evDim.width}×${evDim.height} ≠ 当前 ${curDim.width}×${curDim.height}），该证据不能支撑当前尺寸的生成结论`)
    requires.regenerate = true
  }
  if (typeof evScope.loadingPath === 'string' && typeof cur.loadingPath === 'string'
      && evScope.loadingPath !== cur.loadingPath) {
    scope.generation = false
    invalidatedBy.push(`加载路径不匹配（证据 ${evScope.loadingPath} ≠ 当前 ${cur.loadingPath}），该证据不能支撑当前加载方式的生成结论`)
    requires.regenerate = true
  }

  // 1. 模型文件指纹变化 → 全部失效（最重）。
  if (typeof ev.modelFingerprint === 'string' && typeof cur.modelFingerprint === 'string'
      && ev.modelFingerprint !== cur.modelFingerprint) {
    scope.model = scope.dependency = scope.workflow = scope.generation = false
    invalidatedBy.push(`模型文件指纹变化（证据 ${ev.modelFingerprint.slice(0, 16)}… ≠ 当前 ${cur.modelFingerprint.slice(0, 16)}…）`)
    requires.reanalyze = requires.reverifyDependency = requires.reverifyWorkflow = requires.regenerate = true
    return jsonSafe({
      valid: false,
      scope,
      invalidatedBy,
      requires,
      note: '模型文件内容/身份变化使全部证据失效，需重新走静态分析→依赖→工作流→生成',
    })
  }

  // 2. 运行时指纹 / ComfyUI 版本变化 → 运行时证据失效（影响 dependency 及以上）。
  let runtimeChanged = false
  if (typeof ev.runtimeFingerprint === 'string' && typeof cur.runtimeFingerprint === 'string'
      && ev.runtimeFingerprint !== cur.runtimeFingerprint) {
    runtimeChanged = true
    invalidatedBy.push('运行环境指纹变化')
  }
  if (typeof ev.comfyuiVersion === 'string' && typeof cur.comfyuiVersion === 'string'
      && ev.comfyuiVersion !== cur.comfyuiVersion) {
    runtimeChanged = true
    invalidatedBy.push(`ComfyUI 版本变化（证据 ${ev.comfyuiVersion} ≠ 当前 ${cur.comfyuiVersion}）`)
  }
  if (runtimeChanged) {
    // 运行时变化需要重新采集运行时证据，但不推翻静态模型证据。
    scope.dependency = scope.workflow = scope.generation = false
    requires.reverifyDependency = requires.reverifyWorkflow = requires.regenerate = true
  }

  // 3. 依赖文件指纹变化 → dependency 及以上失效（model scope 仍有效）。
  const depEv = Array.isArray(ev.dependencyEvidence) ? ev.dependencyEvidence : []
  if (depEv.length > 0) {
    for (const dep of depEv) {
      if (!isPlainObject(dep)) continue
      const role = typeof dep.role === 'string' ? dep.role : null
      if (!role) continue
      const evFp = typeof dep.fingerprint === 'string' ? dep.fingerprint : null
      const curFp = cur.dependencyFingerprints[role] ?? null
      if (evFp && curFp && evFp !== curFp) {
        scope.dependency = scope.workflow = scope.generation = false
        invalidatedBy.push(`依赖 ${role} 文件指纹变化`)
        requires.reverifyDependency = requires.reverifyWorkflow = requires.regenerate = true
      }
    }
  }

  // 4. 工作流指纹变化 → workflow 及以上失效（model/dependency scope 仍有效）。
  if (typeof ev.workflowFingerprint === 'string' && typeof cur.workflowFingerprint === 'string'
      && ev.workflowFingerprint !== cur.workflowFingerprint) {
    scope.workflow = scope.generation = false
    invalidatedBy.push(`工作流指纹变化（证据 ${ev.workflowFingerprint.slice(0, 16)}… ≠ 当前 ${cur.workflowFingerprint.slice(0, 16)}…）`)
    requires.reverifyWorkflow = requires.regenerate = true
  }

  // 4b. PHASE16 P0-4：节点定义指纹变化 → workflow/generation 需重新评估。
  //     只比对证据与当前两边都存在的节点；新增或减少的无关节点不误伤其它证据。
  const evNodes = isPlainObject(ev.nodesFingerprint) ? ev.nodesFingerprint : null
  const curNodes = cur.nodesFingerprint
  if (evNodes && curNodes) {
    const changed = []
    for (const name of Object.keys(evNodes)) {
      if (Object.prototype.hasOwnProperty.call(curNodes, name) && evNodes[name] !== curNodes[name]) {
        changed.push(name)
      }
    }
    if (changed.length > 0) {
      scope.workflow = scope.generation = false
      invalidatedBy.push(`节点定义变化（${changed.slice(0, 5).join('、')}${changed.length > 5 ? ` 等 ${changed.length} 个` : ''}），相关工作流/运行证据需重新评估`)
      requires.reverifyWorkflow = requires.regenerate = true
    }
  }

  // 4c. PHASE16 P0-4：依赖架构变化 → dependency/generation 失效。
  //     按 role 精确比对，无关 role 变化不误伤。
  const evDepArch = isPlainObject(ev.dependencyArchitectures) ? ev.dependencyArchitectures : null
  const curDepArch = cur.dependencyArchitectures
  if (evDepArch && curDepArch) {
    const changed = []
    for (const role of Object.keys(evDepArch)) {
      if (Object.prototype.hasOwnProperty.call(curDepArch, role) && evDepArch[role] !== curDepArch[role]) {
        changed.push(role)
      }
    }
    if (changed.length > 0) {
      scope.dependency = scope.generation = false
      invalidatedBy.push(`依赖架构变化（${changed.join('、')}），对应兼容证据失效`)
      requires.reverifyDependency = requires.regenerate = true
    }
  }

  // 5. 输出文件丢失 → generation 失效。
  if (cur.outputFileExists === false) {
    scope.generation = false
    invalidatedBy.push('生成输出文件不存在（已丢失或不可读）')
    requires.regenerate = true
  }

  // 6. 输出文件内容变化 → generation 失效。
  if (typeof ev.result === 'object' && ev.result !== null
      && typeof ev.result.outputFingerprint === 'string'
      && typeof cur.outputFingerprint === 'string'
      && ev.result.outputFingerprint !== cur.outputFingerprint) {
    scope.generation = false
    invalidatedBy.push('生成输出文件内容变化')
    requires.regenerate = true
  }

  const valid = scope.model || scope.dependency || scope.workflow || scope.generation
  return jsonSafe({
    valid,
    scope,
    invalidatedBy,
    requires,
    note: valid
      ? '证据在已声明且未失效的 scope 内仍有效'
      : '证据已完全失效，需重新验证',
  })
}

/**
 * 从一组证据中，按优先级筛选出仍支撑某 scope 的最高级别证据。
 * 返回 {level, evidence}，无有效证据时 level 为 null。
 * 用于 compatibilityVerified / validationLevel 推导。
 */
export function strongestValidEvidence(evidenceList, current, scopeKey) {
  const list = Array.isArray(evidenceList) ? evidenceList : []
  let best = null
  let bestRank = -1
  for (const ev of list) {
    if (!isPlainObject(ev)) continue
    const verdict = evaluateEvidenceValidity(ev, current)
    if (!verdict.valid || verdict.scope[scopeKey] !== true) continue
    // PHASE15 4B：按级别取最高，不再"后者覆盖前者"。
    // 旧实现依赖调用方把最强证据放第一个，但函数名却是 strongest —— 一旦
    // 调用顺序颠倒，weak/static_analyzed 会覆盖 generation_verified，
    // 导致可信度被错误降级。级别来自 LEVEL_RANK（唯一等级顺序来源）。
    const rank = Number.isFinite(LEVEL_RANK[ev.validationLevel]) ? LEVEL_RANK[ev.validationLevel] : -1
    // 同级别保留后者（与历史"后者覆盖"行为一致，避免正常单条/同级多条的语义漂移）。
    if (!best || rank >= bestRank) {
      best = { evidence: ev, level: ev.validationLevel }
      bestRank = rank
    }
  }
  return best
}
