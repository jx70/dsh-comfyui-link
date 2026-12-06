/**
 * lib/model-engine/compatibility-analyzer.mjs —— 统一模型兼容性分析入口
 * ============================================================================
 * 职责：协调 ModelDescriptor / ModelDetector 证据 / Adapter Registry /
 *   RuntimeInspector 快照 / DependencyResolver / 可选工作流，输出统一、
 *   可解释、无猜测的兼容性判断。
 *
 * 统一入口：
 *   analyzeModelCompatibility(modelDescriptor, runtimeSnapshot, options)
 *
 * 状态（任务书 6.1）：ready / needs_selection / needs_confirmation / blocked / unknown
 * 立场（最重要）：
 *   · unknown 不自动转 ready，也不自动转 blocked。
 *   · adapter 不存在（unsupported_adapter）≠ 模型不支持。
 *   · 架构只由 ModelDescriptor 证据决定；节点存在、文件名弱证据不覆盖强证据。
 *   · 依赖调用 DependencyResolver，保留其状态/候选/证据，不自动选第一个。
 *   · 节点分析用 inspectNodeCompatibility；节点缺失不判模型架构不支持。
 *   · 能力（capabilities）与架构正交，只有证据支持的能力才标 available。
 *   · 输入不被修改，输出可无损 JSON 序列化。
 * ============================================================================
 */
import {
  COMPATIBILITY_STATUS as CS,
  ADAPTER_STATUS,
  ANALYZER_EVIDENCE_SOURCE as ES,
  ANALYSIS_EVIDENCE_STRENGTH as STRENGTH,
  isCompatibilityStatus,
} from './adapter-types.mjs'
import { ARCHITECTURE, isKnownArchitecture, CAPABILITY } from './model-types.mjs'
import { createModelDescriptor, sanitizeValue } from './model-descriptor.mjs'
import { detectModel } from './model-detector.mjs'
import { RUNTIME_STATUS, FETCH_STATUS, NODE_STATUS } from './runtime-types.mjs'
import { inspectNodeCompatibility } from './runtime-inspector.mjs'
import { RESOLUTION_STATUS, DEPENDENCY_STATUS } from './dependency-types.mjs'
import { resolveModelDependencies } from './dependency-resolver.mjs'
import { snapshotUsable } from './dependency-candidates.mjs'
import { createAdapterRegistry } from './adapter-registry.mjs'
import { createSD15Adapter } from './adapters/sd15-adapter.mjs'
import { createSDXLAdapter } from './adapters/sdxl-adapter.mjs'
import { jsonSafe } from './adapters/base-adapter.mjs'
import { computeValidationLevel, VALIDATION_LEVEL, RULE_VERSION, levelAtLeast } from './validation-levels.mjs'
import { inspectCheckpointComponents, COMPONENT_EVIDENCE_STATUS } from './checkpoint-evidence.mjs'
import { dependencyCapability } from './architecture-registry.mjs'
import { strongestValidEvidence } from './evidence-invalidation.mjs'
import { dependencyStage, dependencyStagesSummary } from './dependency-verification.mjs'

const SKIP = Symbol('skip')

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}
function safeStr(v, fallback = '') {
  return typeof v === 'string' && v.trim() ? v.slice(0, 2048) : fallback
}

/** 证据条目（Analyzer 用）。 */
function ev(source, strength, value, reason) {
  return jsonSafe({ source, strength, value: value ?? null, reason: safeStr(reason) })
}

/**
 * 由 VerificationEvidence 推导某 scope 是否「已验证」。
 *
 * 立场（任务书 6.2）：证据必须与「当前请求范围」一致才生效。因此：
 *   · 未提供验证证据 → 不推导（false）。
 *   · 提供了证据但未提供当前模型指纹 → 无法证明"当前模型"与证据一致，保守不提升。
 *   · 证据 integrity=report_only 会被 strongestValidEvidence 判为无效，天然不提升。
 *   · 只有 scope 匹配且 validationLevel 达标，才返回 verified=true。
 *
 * 这是 compatibilityVerified / generation.verified 的安全推导来源，
 * 绝不是「全局置 true」，也不看文件是否存在、架构是否识别成功。
 */
function deriveEvidenceVerified(verificationEvidence, evidenceCurrent, scopeKey, minLevel) {
  if (!Array.isArray(verificationEvidence) || verificationEvidence.length === 0) {
    return { verified: false, reason: '未提供验证证据（verificationEvidence 为空）', scopeKey, evidenceId: null, level: null }
  }
  const current = isPlainObject(evidenceCurrent) ? evidenceCurrent : {}
  if (typeof current.modelFingerprint !== 'string' || !current.modelFingerprint) {
    return { verified: false, reason: '证据当前状态缺少模型指纹，无法判定范围一致性，保守不提升', scopeKey, evidenceId: null, level: null }
  }
  const best = strongestValidEvidence(verificationEvidence, current, scopeKey)
  if (!best) {
    return { verified: false, reason: `没有在 ${scopeKey} 范围内仍然有效的证据`, scopeKey, evidenceId: null, level: null }
  }
  const ok = levelAtLeast(best.level ?? '', minLevel)
  return {
    verified: ok,
    reason: ok ? `存在有效 ${scopeKey} 级证据 ${best.evidence.evidenceId}（级别 ${best.level}）`
      : `有效证据级别 ${best.level} 未达 ${minLevel}`,
    scopeKey,
    evidenceId: best.evidence.evidenceId,
    level: best.level ?? null,
  }
}

/**
 * 架构分析（6.2）：已识别 / 候选 / 未知 / 冲突 / 用户声明 / 运行时证据分层。
 * 只信任 ModelDescriptor 的证据；节点存在不决定架构。
 */
function analyzeArchitecture(model, evidence) {
  const arch = typeof model.architecture === 'string' ? model.architecture : ARCHITECTURE.UNKNOWN
  const known = isKnownArchitecture(arch)
  const level = model.confidence?.level ?? 'low'
  const strongEvidence = (model.evidence ?? []).filter((e) => e.strength === 'strong')
  const strongArchs = [...new Set(strongEvidence.map((e) => e.architecture).filter((a) => a && a !== ARCHITECTURE.UNKNOWN))]
  const conflict = strongArchs.length > 1
  const userDeclared = strongEvidence.some((e) => e.source === 'user')
  const runtimeEvidence = (model.evidence ?? []).filter((e) => e.source === 'comfyui')

  if (conflict) {
    evidence.push(ev(ES.MODEL_DETECTOR, STRENGTH.STRONG, strongArchs, '强证据之间架构冲突，保留 unknown 待确认'))
  }
  const candidates = [...new Set((model.evidence ?? [])
    .map((e) => e.architecture)
    .filter((a) => a && a !== ARCHITECTURE.UNKNOWN))]

  let status = CS.UNKNOWN
  if (conflict) status = CS.NEEDS_CONFIRMATION
  else if (known && level !== 'low') status = CS.READY
  else if (known && level === 'low') status = CS.NEEDS_CONFIRMATION

  const deployment = dependencyCapability(arch)

  return jsonSafe({
    status,
    architecture: conflict ? ARCHITECTURE.UNKNOWN : arch,
    recognized: known && !conflict,
    unknown: arch === ARCHITECTURE.UNKNOWN || conflict,
    conflict,
    candidates,
    userDeclared,
    deployment,
    canInferDependencies: deployment === 'inferable',
    confidence: { level, score: typeof model.confidence?.score === 'number' ? model.confidence.score : null },
    runtimeEvidenceCount: runtimeEvidence.length,
    reason: conflict
      ? '强证据冲突，不静默选一个架构'
      : (known ? `架构 ${arch}（置信度 ${level}）` : '架构未知，不自动映射到任何具体架构'),
  })
}

/** 运行时分析：区分不可用 / 部分 / 就绪，区分目录失败与空。 */
function analyzeRuntime(snapshot, evidence) {
  const usable = snapshotUsable(snapshot)
  const status = typeof snapshot?.status === 'string' ? snapshot.status : RUNTIME_STATUS.UNAVAILABLE
  const models = isPlainObject(snapshot?.models) ? snapshot.models : {}
  const failedFolders = Object.entries(models)
    .filter(([, v]) => v?.status === FETCH_STATUS.FAILED || v?.status === FETCH_STATUS.UNSUPPORTED)
    .map(([k]) => k)
  const connected = snapshot?.runtime?.connected === true
  if (!usable) {
    evidence.push(ev(ES.RUNTIME_INSPECTION, STRENGTH.WEAK, status, '运行时快照不可用或未连接；依赖无法核实'))
  }
  return jsonSafe({
    status,
    usable,
    connected,
    version: typeof snapshot?.runtime?.version === 'string' ? snapshot.runtime.version : null,
    failedFolders,
    note: failedFolders.length > 0
      ? `${failedFolders.length} 个模型目录请求失败/不支持，不等于目录为空`
      : (usable ? '运行环境可用' : '运行环境不可用'),
  })
}

/** 节点分析（6.4）：用 inspectNodeCompatibility；节点缺失不判架构不支持。 */
function analyzeNodes(workflow, snapshot, adapterNodeReq, evidence) {
  if (!isPlainObject(workflow) || Object.keys(workflow).length === 0) {
    return jsonSafe({ analyzed: false, summary: null, results: [], requiredFromAdapter: adapterNodeReq ?? [], note: '未提供工作流，跳过节点结构检查' })
  }
  let check
  try {
    check = inspectNodeCompatibility(workflow, snapshot)
  } catch (error) {
    evidence.push(ev(ES.NODE_COMPATIBILITY, STRENGTH.WEAK, null, `节点兼容性检查异常：${error?.message ?? String(error)}`))
    return jsonSafe({ analyzed: false, summary: null, results: [], requiredFromAdapter: adapterNodeReq ?? [], note: '节点检查异常，未据此下结论' })
  }
  const summary = check.summary ?? {}
  if ((summary.unknown ?? 0) > 0) {
    evidence.push(ev(ES.NODE_COMPATIBILITY, STRENGTH.WEAK, summary.unknown, '部分节点定义不可用，标 unknown，不判不兼容'))
  }
  return jsonSafe({
    analyzed: true,
    summary,
    results: check.results ?? [],
    requiredFromAdapter: adapterNodeReq ?? [],
    note: '节点存在不代表工作流可运行；节点缺失不判模型架构不支持',
  })
}

/** 能力分析（6.5）：与架构正交，只按证据标记 available。 */
function analyzeCapabilities(model, adapter, dependencies) {
  const declared = Array.isArray(model.capabilities) ? model.capabilities.filter((c) => typeof c === 'string') : []
  const adapterCaps = Array.isArray(adapter?.supportedCapabilities) ? adapter.supportedCapabilities : []
  const depsByRole = new Map((dependencies ?? []).map((d) => [d.role, d]))
  const available = []
  const unavailable = []
  for (const cap of declared) {
    // 有 Adapter 支持声明，且该能力依赖的必要条件不被明确阻断时才标 available。
    const supported = adapterCaps.includes(cap)
    const blocked = [...depsByRole.values()].some((d) => d.required === true && d.status === DEPENDENCY_STATUS.MISSING)
    if (supported && !blocked) available.push(cap)
    else unavailable.push(cap)
  }
  return jsonSafe({
    declared,
    adapterSupported: adapterCaps,
    available,
    unavailable,
    note: '能力只按声明+Adapter支持+依赖未阻断来标记；不因模型名关键词自动判定',
  })
}

/**
 * 汇总整体状态（6.1）：保守优先级，unknown 不伪装。
 * blocked > needs_selection > needs_confirmation > unknown > ready
 */
function aggregateStatus({ arch, adapterResolution, dependencyResult, nodes, runtime, checkpointNeedsConfirmation = false }) {
  if (arch.conflict) return { status: CS.NEEDS_CONFIRMATION, reason: '架构强证据冲突' }
  if (arch.unknown) return { status: CS.UNKNOWN, reason: '架构未知，不猜测兼容结论' }

  // 明确的阻断性问题优先：依赖缺失/不兼容、节点参数不兼容。
  // checkpoint 未验证不能覆盖这些真实阻断（否则会把 blocked 误降级为 needs_confirmation）。
  const blocked = dependencyResult?.status === RESOLUTION_STATUS.BLOCKED
    || (nodes?.summary?.incompatible ?? 0) > 0
  if (blocked) return { status: CS.BLOCKED, reason: '依赖缺失/不兼容或节点参数确认不兼容' }

  // checkpoint 内部组件未验证：不能判 ready/needs_selection，明确 needs_confirmation。
  if (checkpointNeedsConfirmation) {
    return { status: CS.NEEDS_CONFIRMATION, reason: 'checkpoint 内部组件结构未经 header 证据验证，不能宣称自带完整 TE/VAE' }
  }

  const needSelect = adapterResolution?.needsConfirmation === true
    || dependencyResult?.status === RESOLUTION_STATUS.NEEDS_SELECTION
  if (needSelect) return { status: CS.NEEDS_SELECTION, reason: '存在多个候选或适配器歧义，需要用户选择' }

  const needConfirm = dependencyResult?.status === RESOLUTION_STATUS.NEEDS_CONFIRMATION
    || (nodes?.summary?.needs_confirmation ?? 0) > 0
  if (needConfirm) return { status: CS.NEEDS_CONFIRMATION, reason: '依赖或节点存在需确认项' }

  // unsupported_adapter：没有可用适配器，明确说明，不等于模型不支持。
  if (adapterResolution?.status === ADAPTER_STATUS.UNSUPPORTED_ADAPTER) {
    return { status: CS.UNKNOWN, reason: '没有可用适配器（不代表模型不支持），无法给出兼容结论' }
  }

  // ready 需要：适配器就绪 + 依赖就绪 + 运行时可用 + 无节点冲突。
  const adapterReady = adapterResolution?.status === ADAPTER_STATUS.READY
  const depReady = dependencyResult?.status === RESOLUTION_STATUS.READY
  if (adapterReady && depReady && runtime.usable && !nodes?.summary?.incompatible) {
    return { status: CS.READY, reason: '适配器就绪、依赖就绪、运行时可用' }
  }
  return { status: CS.UNKNOWN, reason: '证据不足以判定 ready（适配器/依赖/运行时未全部就绪）' }
}

/**
 * 统一入口：分析模型在当前 ComfyUI 环境的兼容性。
 *
 * @param {string|object} modelDescriptor 文件名字符串或 ModelDescriptor 对象
 * @param {object} runtimeSnapshot inspectRuntime 的返回
 * @param {object} options
 *   - modelEnvironment: 传给 detectModel 的环境证据（可选）
 *   - workflow: 可选 API 格式工作流（做节点结构检查）
 *   - registry: 可选自定义 AdapterRegistry（默认内置 sd15/sdxl）
 *   - userDependencies: 传给 DependencyResolver 的用户指定
 * @returns {object} 统一分析结果（稳定、可无损 JSON 序列化）
 */
export function analyzeModelCompatibility(modelDescriptor = {}, runtimeSnapshot = {}, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const warnings = []
  const errors = []
  const evidence = []

  // 输入规范化：字符串当文件名，对象走 detectModel 融合证据（不改原对象）。
  // 关键：detectModel 会把 requirements/dependencies 重置为 null/[]，
  // 因此当调用方传入的是完整 ModelDescriptor 时，必须保留其已声明的依赖字段，
  // 只借 detectModel 补架构/证据；否则 requirements.vae 等声明会丢失。
  const isObjectInput = isPlainObject(modelDescriptor)
  let model
  try {
    const input = typeof modelDescriptor === 'string' ? { filename: modelDescriptor } : modelDescriptor
    const modelEnv = isPlainObject(opts.modelEnvironment) ? opts.modelEnvironment : {}
    const detected = detectModel(input, modelEnv)
    if (isObjectInput) {
      model = {
        ...detected,
        requirements: isPlainObject(input.requirements) ? input.requirements : detected.requirements,
        dependencies: isPlainObject(input.dependencies) ? input.dependencies : detected.dependencies,
        capabilities: Array.isArray(input.capabilities) && input.capabilities.length > 0 ? input.capabilities : detected.capabilities,
      }
    } else {
      model = detected
    }
  } catch (error) {
    errors.push(`模型描述解析异常：${error?.message ?? String(error)}`)
    model = createModelDescriptor()
  }
  // 用规范化后的结构（sanitizeValue 结果）作为后续唯一真值。
  const cleaned = sanitizeValue(model)
  model = cleaned === SKIP ? createModelDescriptor() : cleaned

  // 1. 架构分析
  const architecture = analyzeArchitecture(model, evidence)

  // 2. 运行时分析
  const runtime = analyzeRuntime(runtimeSnapshot, evidence)
  if (!runtime.usable) warnings.push('运行时快照不可用；依赖与节点结论受限')

  // 3. Adapter 解析
  const registry = opts.registry && typeof opts.registry.resolve === 'function'
    ? opts.registry
    : createAdapterRegistry({ adapters: [createSD15Adapter(), createSDXLAdapter()] })
  let adapterResolution
  try {
    adapterResolution = registry.resolve(model)
  } catch (error) {
    adapterResolution = {
      status: ADAPTER_STATUS.UNKNOWN, adapterId: null, needsConfirmation: false,
      reason: `Adapter 解析异常：${error?.message ?? String(error)}`, evidence: [], errors: [],
    }
    errors.push(adapterResolution.reason)
  }
  if (adapterResolution.status === ADAPTER_STATUS.UNSUPPORTED_ADAPTER) {
    warnings.push(`架构 ${architecture.architecture} 没有可用适配器（不代表模型不支持）`)
  }
  if (Array.isArray(adapterResolution.errors)) errors.push(...adapterResolution.errors)

  // 4. 依赖分析（调用 DependencyResolver，保留其结论）
  let dependencyResult
  try {
    dependencyResult = resolveModelDependencies(model, runtimeSnapshot, { userDependencies: opts.userDependencies })
  } catch (error) {
    dependencyResult = {
      status: RESOLUTION_STATUS.UNKNOWN, dependencies: [], summary: null,
      evidence: [], warnings: [], errors: [`依赖解析异常：${error?.message ?? String(error)}`],
    }
    errors.push(...dependencyResult.errors)
  }
  if (Array.isArray(dependencyResult.warnings)) warnings.push(...dependencyResult.warnings)
  // 依赖条目级的 warning（如「目录 failed 不等于没有模型」）也汇总到顶层，
  // 让统一入口的使用者不必逐条翻依赖数组。
  for (const dep of (dependencyResult.dependencies ?? [])) {
    for (const w of (dep.warnings ?? [])) {
      if (!warnings.includes(w)) warnings.push(w)
    }
  }

  // 4b. checkpoint 信任边界（第七阶段修复）：
  // 第六阶段仅凭 modelType==='checkpoint' 就过滤 TE/VAE 并判 ready，是无证据前提。
  // 现在改为：只有注入了 safetensorsHeader 且组件结构证据齐全时，才按 Adapter
  // 声明过滤通用 TE/VAE 依赖；否则保留 Resolver 的 unknown 依赖并标记 checkpoint 未验证。
  const adapter = adapterResolution.adapter ?? null
  let checkpointEvidence = null
  let checkpointNeedsConfirmation = false
  if (model.modelType === 'checkpoint') {
    const header = opts.safetensorsHeader ?? null
    checkpointEvidence = inspectCheckpointComponents(header, model.architecture)
    const hasHeader = header && header.ok === true && Array.isArray(header.tensors) && header.tensors.length > 0
    if (!hasHeader) {
      // 没有任何 header 证据：不能证明 checkpoint 自带完整组件。
      checkpointNeedsConfirmation = true
      warnings.push('checkpoint 未提供 safetensors header：无法验证内部组件结构，不把外部 TE/VAE 当作已满足')
      evidence.push(ev(ES.MODEL_DESCRIPTOR, STRENGTH.WEAK, 'checkpoint',
        '仅有 modelType=checkpoint，无内部组件证据；第六阶段的无条件 ready 已废弃'))
    } else if (!checkpointEvidence.allStructurePresent) {
      checkpointNeedsConfirmation = true
      warnings.push('checkpoint 内部结构证据不完整：不据此宣称自带完整 TE/VAE')
    }

    // 只有组件结构证据齐全 + Adapter 声明空依赖，才过滤通用 TE/VAE。
    if (checkpointEvidence.allStructurePresent && adapter && typeof adapter.resolveRequirements === 'function'
        && (adapterResolution.status === ADAPTER_STATUS.READY || adapterResolution.status === ADAPTER_STATUS.NEEDS_CONFIRMATION)) {
      try {
        const req = adapter.resolveRequirements(model, opts)
        if (req && Array.isArray(req.dependencies) && req.dependencies.length === 0) {
          const before = dependencyResult.dependencies.length
          dependencyResult.dependencies = (dependencyResult.dependencies ?? []).filter((d) => (
            d.role !== 'text_encoder' && d.role !== 'vae'
          ))
          if ((dependencyResult.dependencies ?? []).length !== before) {
            warnings.push('checkpoint 有组件结构证据（非完整可用证明），已按适配器声明忽略通用 TE/VAE 依赖')
            evidence.push(ev(ES.ADAPTER_RULE, STRENGTH.MEDIUM, checkpointEvidence,
              'checkpoint 组件命名结构存在；仅证明结构存在，不证明完整可用'))
            const sum = { total: 0, satisfied: 0, missing: 0, ambiguous: 0, unknown: 0, incompatible: 0, needs_confirmation: 0 }
            for (const d of dependencyResult.dependencies) {
              const key = d.status === DEPENDENCY_STATUS.NEEDS_CONFIRMATION ? 'needs_confirmation' : d.status
              if (key in sum) sum[key] += 1
            }
            dependencyResult.summary = sum
            dependencyResult.status = RESOLUTION_STATUS.READY
          }
        }
      } catch { /* Adapter 依赖要求提取失败不阻断，保留 Resolver 原结论 */ }
    }
  }

  // 5. 节点分析（可选工作流）
  let adapterNodeReq = []
  if (adapter && typeof adapter.inspectWorkflowRequirements === 'function') {
    try {
      const req = adapter.inspectWorkflowRequirements(model, runtimeSnapshot)
      adapterNodeReq = Array.isArray(req?.nodes) ? req.nodes : []
    } catch { /* 节点要求提取失败不阻断 */ }
  }
  const nodes = analyzeNodes(opts.workflow, runtimeSnapshot, adapterNodeReq, evidence)

  // 6. 能力分析
  const capabilities = analyzeCapabilities(model, adapter, dependencyResult.dependencies)

  // 7. 汇总
  const aggregate = aggregateStatus({
    arch: architecture, adapterResolution, dependencyResult, nodes, runtime, checkpointNeedsConfirmation,
  })
  evidence.push(ev(ES.DEPENDENCY_RESOLVER, STRENGTH.MEDIUM, dependencyResult?.status, 'DependencyResolver 整体状态'))

  // 8. 可信度分级（第七阶段）：status 说"能不能用"，validationLevel 说"验证到什么程度"。
  //    dependencyVerified：关键依赖 compatibilityVerified=true（当前引擎下通常没有，保守）。
  const deps = dependencyResult.dependencies ?? []
  const criticalDeps = deps.filter((d) => d.required === true)

  // PHASE16 P0-2：五状态阶梯只作为「审计投影视图」输出，不取代 PHASE15 4C
  //   已建立的证据驱动路径。原因：当前引擎 compatibilityVerified 恒 false，
  //   若让阶梯的 compatible 门槛阻断，会误伤 4C 的合法证据升级路径。
  //   dependencyStage 内 verified 需兼容+有效证据，这里先以「无证据」投影基线。
  const stageOf = (d, verifiedByEvidence) => dependencyStage(d, { verifiedByEvidence })
  const criticalStages = criticalDeps.map((d) => stageOf(d, false))
  let dependencyVerified = criticalDeps.length > 0
    && criticalDeps.every((d) => d.compatibilityVerified === true)

  // PHASE14 任务四：验证证据可安全推导 dependencyVerified / generation.verified。
  //   · 引擎字段 compatibilityVerified 仍保持「无充分证据即 false」的保守默认；
  //   · 只有调用方显式注入 verificationEvidence + evidenceCurrent（当前模型指纹等），
  //     且证据在 scope 内仍有效、级别达标时，才推导 verified=true。
  //   · 无关键依赖（空依赖列表）绝不自动开放 dependency_verified。
  let evidenceDependencyVerified = { verified: false, reason: '未提供验证证据', scopeKey: 'dependency', evidenceId: null, level: null }
  let generationInjected = opts.generation?.verified === true
  const verificationEvidence = Array.isArray(opts.verificationEvidence) ? opts.verificationEvidence : []
  if (verificationEvidence.length > 0) {
    evidenceDependencyVerified = deriveEvidenceVerified(
      verificationEvidence, opts.evidenceCurrent, 'dependency', VALIDATION_LEVEL.DEPENDENCY_VERIFIED)
  }

  // PHASE15 4C：依赖级证据必须真正并入 dependencyVerified，否则整条升级链断在这里。
  //   computeValidationLevel 要求 level===runtime_verified && dependencyVerified===true
  //   才会升到 dependency_verified；旧实现只 push warning 就把证据推导丢掉了，
  //   导致即便注入完整、有效、达标的 dependency 级证据也只能停在 runtime_verified。
  //   本修正在两个条件下才开放，二者缺一不可：
  //     ① 有关键依赖（criticalDeps.length > 0）—— 空依赖列表绝不因证据而开放；
  //     ② 证据在 scope 内有效且级别达到 dependency_verified
  //        （deriveEvidenceVerified 已排除 report_only / 缺指纹 / 低级别证据）。
  if (evidenceDependencyVerified.verified === true) {
    if (criticalDeps.length > 0) {
      dependencyVerified = true
    } else {
      // 有有效依赖级证据，但本请求没有关键依赖 → 保持保守，不因空依赖列表开放。
      warnings.push('存在有效依赖级验证证据，但当前请求无关键依赖；dependency_verified 不因空依赖列表开放')
    }
  }

  const nodesAllCompatible = nodes.analyzed === true
    && (nodes.summary?.total ?? 0) > 0
    && (nodes.summary?.incompatible ?? 0) === 0
    && (nodes.summary?.unknown ?? 0) === 0
    && (nodes.summary?.needs_confirmation ?? 0) === 0

  // generation.verified 注入：优先取显式 opts.generation.verified；否则由 generation 级证据推导。
  let generationVerifiedReason = '未执行真实生成验证'
  if (generationInjected) {
    generationVerifiedReason = '由 opts.generation.verified=true 显式注入'
  } else if (verificationEvidence.length > 0) {
    const gen = deriveEvidenceVerified(verificationEvidence, opts.evidenceCurrent, 'generation', VALIDATION_LEVEL.GENERATION_VERIFIED)
    if (gen.verified === true) { generationInjected = true; generationVerifiedReason = gen.reason }
  }

  const validation = computeValidationLevel({
    architectureRecognized: architecture.recognized === true,
    runtime: { usable: runtime.usable, connected: runtime.connected },
    dependencyVerified,
    workflow: { analyzed: nodes.analyzed === true, allCompatible: nodesAllCompatible },
    generation: { verified: generationInjected },
    conflictingEvidence: architecture.conflict === true,
    hasStaticAnalysis: true,
  })
  const evidenceVerification = jsonSafe({
    dependency: evidenceDependencyVerified,
    generation: { verified: generationInjected, reason: generationVerifiedReason },
  })

  // PHASE16 P0-2：依赖五状态审计投影（candidate→selected→matched→compatible→verified）。
  //   这是只读视图，不参与 dependencyVerified 的判定（判定仍走 4C 证据路径），
  //   目的是让调用方能审计「每个依赖到底走到哪一步、被什么阻塞」。
  const dependencyStageProjection = jsonSafe({
    critical: criticalStages.map((s, i) => ({ id: criticalDeps[i]?.id ?? null, ...s })),
    summary: dependencyStagesSummary(deps, { verifiedByEvidence: evidenceDependencyVerified.verified === true }),
    note: '五状态是不可跳级阶梯；文件名相同≠matched，文件存在≠compatible，用户指定≠verified。空依赖列表不自动开放 verified。',
  })

  const result = {
    status: isCompatibilityStatus(aggregate.status) ? aggregate.status : CS.UNKNOWN,
    model: jsonSafe({
      id: model.id,
      name: model.name,
      filename: model.filename,
      modelType: model.modelType,
      model: model.modelType, // 兼容别名
    }),
    architecture,
    adapter: jsonSafe({
      status: adapterResolution.status,
      adapterId: adapterResolution.adapterId ?? null,
      summary: adapterResolution.adapterSummary ?? null,
      candidates: adapterResolution.candidates ?? [],
      needsConfirmation: adapterResolution.needsConfirmation === true,
      reason: adapterResolution.reason ?? '',
    }),
    runtime,
    dependencies: jsonSafe(dependencyResult.dependencies ?? []),
    dependencySummary: jsonSafe(dependencyResult.summary ?? null),
    nodes,
    capabilities,
    // 第七阶段：与 status 分离的验证级别与证据链
    validationLevel: validation.level,
    validationEvidence: validation.evidence,
    validationWarnings: validation.warnings,
    validationMetadata: jsonSafe({
      ...validation.metadata,
      checkpointEvidence,
      checkpointNeedsConfirmation,
      readyIsNotGeneration: true,
      evidenceVerification,
      dependencyStageProjection,
    }),
    evidence: jsonSafe(evidence),
    warnings: jsonSafe(warnings),
    errors: jsonSafe(errors),
    needsConfirmation: aggregate.status === CS.NEEDS_CONFIRMATION || adapterResolution.needsConfirmation === true,
    summary: jsonSafe({
      status: aggregate.status,
      reason: aggregate.reason,
      architecture: architecture.architecture,
      adapterId: adapterResolution.adapterId ?? null,
      dependencyStatus: dependencyResult?.status ?? 'unknown',
      runtimeStatus: runtime.status,
    }),
    analysisMetadata: jsonSafe({
      version: 2, // 第七阶段：新增 validationLevel/checkpointEvidence
      detectorsUsed: ['detectModel', 'adapterRegistry', 'inspectNodeCompatibility', 'resolveModelDependencies', 'checkpointEvidence', 'validationLevels'],
      note: 'unknown 不会被转成 ready/blocked；unsupported_adapter 不等于模型不支持；ready 不等于真实生成成功',
      workflowAnalyzed: nodes.analyzed === true,
      checkpointHeaderProvided: Boolean(opts.safetensorsHeader && opts.safetensorsHeader.ok === true),
      ruleVersions: { validation: RULE_VERSION.validation, checkpointComponents: RULE_VERSION.checkpointComponents },
    }),
  }
  return jsonSafe(result)
}

/** 兼容导出：默认适配器工厂，便于调用方自建 registry。 */
export function createDefaultRegistry() {
  return createAdapterRegistry({ adapters: [createSD15Adapter(), createSDXLAdapter()] })
}
