/**
 * lib/model-engine/dependency-resolver.mjs —— 模型依赖解析引擎（统一入口）
 * ============================================================================
 * 职责：根据 ModelDescriptor + RuntimeInspector 快照 + 用户选项，解析模型依赖。
 *   只回答「需要什么、环境有什么、满足/缺失/多候选/无法判断」，不做架构推断、
 *   不自动选第一个、不接主流程、不发网络请求。
 *
 * 立场（本阶段最重要）：
 *   · 本阶段不定义 anima/flux/sdxl 等的「自动依赖规则」——没有可靠依据就不编造。
 *   · 因此：除非用户明确指定，或 ModelDescriptor.requirements/dependencies 已给出明确需求，
 *     否则 text_encoder / vae 都返回 unknown（而非 missing/ready）。
 *   · 用户指定保留用户选择，并检查与环境证据的冲突；候选多个返回 ambiguous。
 *   · 目录 failed/unsupported 不等于 empty，绝不当成「没有模型」。
 * ============================================================================
 */
import {
  DEPENDENCY_TYPE, DEPENDENCY_ROLE, DEPENDENCY_STATUS, RESOLUTION_STATUS,
  DEPENDENCY_EVIDENCE_SOURCE as ES, EVIDENCE_STRENGTH as STRENGTH,
  isDependencyStatus, isResolutionStatus,
} from './dependency-types.mjs'
import { createDependencyDescriptor, validateDependencyDescriptor, sanitize } from './dependency-normalizer.mjs'
import { listCandidates, snapshotUsable, filenameSuggestsArchitecture } from './dependency-candidates.mjs'

const SKIP = Symbol('skip')

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}
function jsonSafe(v) {
  const c = sanitize(v)
  return c === SKIP ? null : c
}

/** 取用户显式指定的某角色依赖名（options.userDependencies）。 */
function userSpecified(options, role) {
  const ud = options?.userDependencies
  if (!isPlainObject(ud)) return null
  const v = ud[role]
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/** 取 ModelDescriptor 里对某角色的明确声明（requirements 优先于 dependencies）。 */
function declaredRequirement(model, role) {
  if (!isPlainObject(model)) return null
  const req = isPlainObject(model.requirements) ? model.requirements : {}
  const dep = isPlainObject(model.dependencies) ? model.dependencies : {}
  let v = null
  if (role === DEPENDENCY_ROLE.TEXT_ENCODER) v = req.textEncoder ?? dep.textEncoder
  else if (role === DEPENDENCY_ROLE.VAE) v = req.vae ?? dep.vae
  else if (role === DEPENDENCY_ROLE.CONTROLNET) v = req.controlnet ?? dep.controlnet
  // 第六阶段 4.1：clipVision 升为标准字段，同时兼容旧 clip_vision 写法。
  else if (role === DEPENDENCY_ROLE.CLIP_VISION) v = req.clipVision ?? req.clip_vision ?? dep.clipVision ?? dep.clip_vision
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/** 通用解析一个「按文件目录查询」的依赖角色。 */
function resolveFileDependency({ role, type, model, snapshot, options }) {
  const evidence = []
  const warnings = []
  const errors = []
  const candidateInfo = listCandidates(snapshot, role)
  const userSpec = userSpecified(options, role)
  const declared = declaredRequirement(model, role)
  const candidates = candidateInfo.files

  // 证据：用户指定
  if (userSpec) {
    evidence.push({
      source: ES.USER, strength: STRENGTH.STRONG, value: userSpec,
      reason: '用户显式指定该依赖', detail: '用户选择优先保留',
    })
  }
  // 证据：ModelDescriptor 声明
  if (declared) {
    evidence.push({
      source: ES.MODEL_REQUIREMENTS, strength: STRENGTH.MEDIUM, value: declared,
      reason: 'ModelDescriptor.requirements/dependencies 声明了该依赖', detail: '',
    })
  }
  // 证据：环境目录
  evidence.push({
    source: ES.RUNTIME_MODEL, strength: STRENGTH.WEAK,
    value: { status: candidateInfo.status, count: candidates.length },
    reason: candidateInfo.note, detail: '',
  })
  // 用户指定与环境冲突（明确能在列表里、或列表非空但不含用户值）
  if (userSpec && candidateInfo.available && candidateInfo.status === 'ok' && candidates.length > 0 && !candidates.includes(userSpec)) {
    evidence.push({
      source: ES.RUNTIME_MODEL, strength: STRENGTH.WEAK, value: candidates.slice(0, 10),
      reason: `用户指定的 ${userSpec} 不在本机 ${role} 候选列表中`, detail: '保留用户指定，标记为需要确认',
    })
    warnings.push(`用户指定的 ${role}=${userSpec} 不在本机目录中`)
  }

  let status = DEPENDENCY_STATUS.UNKNOWN
  let selected = null
  let confidenceLevel = 'low'
  let reason = ''
  // 第六阶段 4.2：文件名精确匹配只证明「文件存在」，不证明「架构兼容」。
  // fileFound 在精确匹配时置 true；compatibilityVerified 本阶段恒 false
  // （没有架构兼容验证规则，不冒充已验证）。
  let fileFound = false
  const compatibilityVerified = false

  if (userSpec) {
    // 用户指定优先：保留选择，检查冲突
    selected = userSpec
    if (candidateInfo.status === 'ok' && candidates.includes(userSpec)) {
      status = DEPENDENCY_STATUS.SATISFIED
      confidenceLevel = 'high'
      fileFound = true
      reason = '用户指定且本机目录存在该依赖'
    } else if (candidateInfo.status === 'failed' || candidateInfo.status === 'unsupported') {
      status = DEPENDENCY_STATUS.NEEDS_CONFIRMATION
      confidenceLevel = 'medium'
      reason = '用户指定已保留，但本机目录状态不可用，无法核实'
    } else {
      status = DEPENDENCY_STATUS.NEEDS_CONFIRMATION
      confidenceLevel = 'medium'
      reason = '用户指定已保留，但本机目录未列出该文件'
    }
  } else if (declared) {
    // 模型声明了依赖名：查环境是否恰好有
    if (candidateInfo.status === 'ok' && candidates.includes(declared)) {
      selected = declared
      status = DEPENDENCY_STATUS.SATISFIED
      confidenceLevel = 'medium'
      fileFound = true
      reason = `ModelDescriptor 声明 ${declared}，且本机目录存在`
    } else if (candidateInfo.status === 'ok' && candidates.length === 1) {
      selected = candidates[0]
      status = DEPENDENCY_STATUS.NEEDS_CONFIRMATION
      confidenceLevel = 'low'
      reason = `ModelDescriptor 需要 ${declared}，本机只有一个候选 ${candidates[0]}，但未验证与声明一致`
    } else if (candidateInfo.status === 'ok' && candidates.length > 1) {
      status = DEPENDENCY_STATUS.AMBIGUOUS
      confidenceLevel = 'low'
      reason = `ModelDescriptor 需要 ${declared}，本机有多个候选，需要选择`
    } else if (candidateInfo.status === 'empty') {
      status = DEPENDENCY_STATUS.MISSING
      confidenceLevel = 'medium'
      reason = `ModelDescriptor 需要 ${declared}，但本机目录为空`
    } else {
      // failed / unsupported
      status = DEPENDENCY_STATUS.UNKNOWN
      confidenceLevel = 'low'
      reason = `ModelDescriptor 需要 ${declared}，但本机目录状态为 ${candidateInfo.status}，无法判断`
    }
  } else {
    // 无用户指定、无模型声明：本阶段不编造架构依赖规则 → unknown
    status = DEPENDENCY_STATUS.UNKNOWN
    confidenceLevel = 'low'
    reason = '没有用户指定、ModelDescriptor 声明或可靠架构适配规则，无法判断是否需要该依赖'
  }

  // 目录状态说明
  if (candidateInfo.status === 'failed' || candidateInfo.status === 'unsupported') {
    warnings.push(`${role} 目录 ${candidateInfo.status}：${candidateInfo.error ?? '接口不可用'}（不等于没有模型）`)
  }
  if (candidateInfo.status === 'empty') {
    warnings.push(`${role} 目录为空`)
  }
  // 4.2：精确匹配判 satisfied 时如实标注「存在 ≠ 架构兼容已验证」，不宣称完全兼容。
  if (fileFound && !compatibilityVerified) {
    warnings.push(`${role} 仅按文件名精确匹配确认文件存在，未验证其架构兼容性`)
  }

  return createDependencyDescriptor({
    id: `dep:${role}`,
    type,
    role,
    required: false, // 本阶段不擅自声明「必需」，除非用户/模型明确
    status,
    fileFound,
    compatibilityVerified,
    architecture: null,
    compatibleArchitectures: [],
    candidates: candidates.map((file) => ({
      name: file,
      source: ES.RUNTIME_MODEL,
      // 文件名含架构词只作弱信号，不据此判兼容
      suggestsArchitecture: filenameSuggestsArchitecture(file, model?.architecture),
      compatible: null,
    })),
    selected,
    evidence,
    confidence: { level: confidenceLevel, reason },
    warnings,
    errors,
    resolutionReason: reason,
  })
}

/**
 * 统一入口：解析模型依赖。
 *
 * @param {object} modelDescriptor ModelDescriptor（不修改）
 * @param {object} runtimeSnapshot RuntimeInspector 快照（不修改）
 * @param {object} options
 *   - userDependencies: {text_encoder?:string, vae?:string, lora?:string, ...}
 *   - workflowDependencies: 预留（本阶段不据此自动生成依赖）
 * @returns {object} 解析结果（稳定、可 JSON 序列化）
 */
export function resolveModelDependencies(modelDescriptor = {}, runtimeSnapshot = {}, options = {}) {
  const warnings = []
  const errors = []
  const evidence = []
  const model = isPlainObject(modelDescriptor) ? modelDescriptor : {}
  const snapshot = isPlainObject(runtimeSnapshot) ? runtimeSnapshot : {}
  const opts = isPlainObject(options) ? options : {}

  // 运行环境可用性
  const usable = snapshotUsable(snapshot)
  if (!usable) {
    warnings.push('RuntimeInspector 快照不可用或未连接；依赖候选无法核实')
    evidence.push({
      source: ES.RUNTIME_NODE, strength: STRENGTH.WEAK, value: snapshot?.status ?? 'missing',
      reason: '运行环境不可用，不把「无数据」当成「没有依赖」', detail: '',
    })
  }
  if (snapshot?.cache && snapshot.cache.ageMs > 0 && snapshot.cache.hit === true) {
    warnings.push(`运行时快照来自缓存（ageMs=${snapshot.cache.ageMs}），如需最新数据请调用方刷新`)
  }

  // 架构 unknown：明确说明，不自动映射、不判不支持
  if (!model.architecture || model.architecture === 'unknown') {
    warnings.push('模型架构未知：本阶段不自动推断依赖，也不因此判定模型不支持')
  }

  const dependencies = []
  // text_encoder
  dependencies.push(resolveFileDependency({
    role: DEPENDENCY_ROLE.TEXT_ENCODER, type: DEPENDENCY_TYPE.TEXT_ENCODER,
    model, snapshot, options: opts,
  }))
  // vae
  dependencies.push(resolveFileDependency({
    role: DEPENDENCY_ROLE.VAE, type: DEPENDENCY_TYPE.VAE,
    model, snapshot, options: opts,
  }))

  // LoRA：只在 ModelDescriptor.dependencies.loras 明确列出时生成依赖描述 + 候选查询
  const declaredLoras = Array.isArray(model.dependencies?.loras) ? model.dependencies.loras : []
  if (declaredLoras.length > 0) {
    const loraInfo = listCandidates(snapshot, DEPENDENCY_ROLE.LORA)
    const matched = declaredLoras.filter((name) => loraInfo.files.includes(name))
    const status = loraInfo.status === 'ok'
      ? (matched.length === declaredLoras.length ? DEPENDENCY_STATUS.SATISFIED : DEPENDENCY_STATUS.MISSING)
      : DEPENDENCY_STATUS.UNKNOWN
    dependencies.push(createDependencyDescriptor({
      id: 'dep:lora', type: DEPENDENCY_TYPE.LORA, role: DEPENDENCY_ROLE.LORA,
      required: true, status,
      architecture: null, compatibleArchitectures: [],
      candidates: declaredLoras.map((name) => ({ name, present: loraInfo.files.includes(name) })),
      selected: matched.length ? matched : null,
      evidence: [{
        source: ES.MODEL_DEPENDENCIES, strength: STRENGTH.MEDIUM, value: declaredLoras,
        reason: 'ModelDescriptor.dependencies.loras 明确列出', detail: loraInfo.note,
      }],
      confidence: { level: 'medium', reason: '基于模型声明与本机目录核对' },
      warnings: loraInfo.status === 'ok' ? [] : [loraInfo.note],
      errors: [],
      resolutionReason: status === DEPENDENCY_STATUS.SATISFIED ? '声明的 LoRA 全部存在'
        : status === DEPENDENCY_STATUS.MISSING ? '声明的 LoRA 部分或全部缺失' : 'LoRA 目录状态不可用',
    }))
  }
  // ControlNet / CLIP Vision：提供候选查询接口（仅在有明确声明时才生成依赖）
  for (const role of [DEPENDENCY_ROLE.CONTROLNET, DEPENDENCY_ROLE.CLIP_VISION]) {
    const declared = declaredRequirement(model, role)
    if (!declared) continue // 没有明确依赖证据就不自动生成必需依赖
    const info = listCandidates(snapshot, role)
    dependencies.push(createDependencyDescriptor({
      id: `dep:${role}`, type: role, role, required: true,
      status: info.status === 'ok' && info.files.includes(declared) ? DEPENDENCY_STATUS.SATISFIED
        : info.status === 'empty' ? DEPENDENCY_STATUS.MISSING : DEPENDENCY_STATUS.UNKNOWN,
      architecture: null, compatibleArchitectures: [],
      candidates: info.files.map((name) => ({ name })), selected: null,
      evidence: [{ source: ES.MODEL_REQUIREMENTS, strength: STRENGTH.MEDIUM, value: declared, reason: 'ModelDescriptor 声明', detail: info.note }],
      confidence: { level: 'low', reason: '基于声明与候选目录' },
      warnings: info.available ? [] : [info.note], errors: [],
      resolutionReason: info.note,
    }))
  }

  // 汇总：整体状态（保守）
  const statuses = dependencies.map((d) => d.status)
  const hasIncompatible = statuses.includes(DEPENDENCY_STATUS.INCOMPATIBLE)
  const hasMissing = statuses.includes(DEPENDENCY_STATUS.MISSING)
  const hasConfirm = statuses.includes(DEPENDENCY_STATUS.NEEDS_CONFIRMATION)
  const hasAmbiguous = statuses.includes(DEPENDENCY_STATUS.AMBIGUOUS)
  const hasUnknown = statuses.includes(DEPENDENCY_STATUS.UNKNOWN)
  let overall
  if (hasIncompatible) overall = RESOLUTION_STATUS.BLOCKED
  else if (hasMissing) overall = RESOLUTION_STATUS.BLOCKED
  else if (hasAmbiguous) overall = RESOLUTION_STATUS.NEEDS_SELECTION
  else if (hasConfirm) overall = RESOLUTION_STATUS.NEEDS_CONFIRMATION
  else if (hasUnknown) overall = RESOLUTION_STATUS.UNKNOWN
  else overall = RESOLUTION_STATUS.READY

  const summary = { total: dependencies.length, satisfied: 0, missing: 0, ambiguous: 0, unknown: 0, incompatible: 0, needs_confirmation: 0 }
  for (const d of dependencies) {
    const key = d.status === DEPENDENCY_STATUS.NEEDS_CONFIRMATION ? 'needs_confirmation' : d.status
    if (key in summary) summary[key] += 1
  }
  const needsConfirmation = overall === RESOLUTION_STATUS.NEEDS_CONFIRMATION
    || dependencies.some((d) => d.status === DEPENDENCY_STATUS.NEEDS_CONFIRMATION)

  const result = {
    status: overall,
    model: {
      filename: typeof model.filename === 'string' ? model.filename : '',
      architecture: model.architecture ?? 'unknown',
      modelType: model.modelType ?? 'unknown',
    },
    dependencies,
    summary,
    evidence,
    warnings,
    errors,
    needsConfirmation,
    resolutionMetadata: {
      resolvedAt: null, // 不写时间戳，保证重复调用结果稳定
      runtimeAvailable: usable,
      runtimeStatus: typeof snapshot.status === 'string' ? snapshot.status : 'unknown',
      rulesUsed: ['user', 'model_declaration', 'runtime_directory_status'],
      note: '本阶段未启用架构自动依赖规则；证据不足时返回 unknown',
    },
  }
  return jsonSafe(result)
}

/** 兼容导出：校验一条 DependencyDescriptor。 */
export function validateDependency(d) {
  const check = validateDependencyDescriptor(d)
  return { ok: check.ok && isDependencyStatus(d?.status), errors: check.errors }
}
