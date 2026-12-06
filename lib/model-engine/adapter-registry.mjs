/**
 * lib/model-engine/adapter-registry.mjs —— Model Adapter 注册与查询
 * ============================================================================
 * 职责：管理 Adapter 集合，按架构解析可用适配器。
 *
 * 关键约束（任务书 5.2）：
 *   · 重复注册 / 无效 Adapter / 架构冲突 → 明确拒绝或记录，不覆盖、不猜。
 *   · 多 Adapter 同时匹配 → 返回歧义信息，绝不随意选第一个。
 *   · 未知架构 / Adapter 运行异常 → 安全降级，不崩溃、不伪造。
 *   · 所有输出可 JSON 序列化。
 * ============================================================================
 */
import { ADAPTER_STATUS, ANALYZER_EVIDENCE_SOURCE as ES, ANALYSIS_EVIDENCE_STRENGTH as STRENGTH } from './adapter-types.mjs'
import { jsonSafe, strArray } from './adapters/base-adapter.mjs'

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}

const REQUIRED_METHODS = ['detectApplicability', 'resolveRequirements', 'inspectDependencies', 'inspectWorkflowRequirements']

/** 校验一个对象是否为合法 Adapter（结构 + 必需方法）。 */
export function isValidAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') return { ok: false, errors: ['Adapter 必须是对象'] }
  const errors = []
  if (typeof adapter.id !== 'string' || !adapter.id.trim()) errors.push('id 必须是非空字符串')
  if (typeof adapter.architecture !== 'string' || !adapter.architecture.trim()) errors.push('architecture 必须是非空字符串')
  for (const m of REQUIRED_METHODS) {
    if (typeof adapter[m] !== 'function') errors.push(`缺少方法 ${m}`)
  }
  return { ok: errors.length === 0, errors }
}

/**
 * 创建 Adapter Registry。
 * @param {object} opts {adapters?:Array} 初始适配器（可选）
 */
export function createAdapterRegistry(opts = {}) {
  /** @type {Map<string, object>} */
  const byId = new Map()
  const registrationWarnings = []

  function register(adapter) {
    const check = isValidAdapter(adapter)
    if (!check.ok) {
      return jsonSafe({ ok: false, reason: `无效 Adapter：${check.errors.join('；')}` })
    }
    if (byId.has(adapter.id)) {
      return jsonSafe({ ok: false, reason: `Adapter id 重复：${adapter.id}（未覆盖既有注册）` })
    }
    byId.set(adapter.id, adapter)
    return jsonSafe({ ok: true, id: adapter.id, architecture: adapter.architecture })
  }

  function unregister(adapterId) {
    const id = typeof adapterId === 'string' ? adapterId : ''
    const removed = byId.delete(id)
    return jsonSafe({ ok: removed, id, reason: removed ? '已注销' : '未找到该 Adapter' })
  }

  function get(adapterId) {
    const id = typeof adapterId === 'string' ? adapterId : ''
    return byId.get(id) ?? null
  }

  /** 按架构找适配器列表（同架构多个会全部返回，交给调用方处理歧义）。 */
  function findByArchitecture(architecture) {
    const arch = typeof architecture === 'string' ? architecture : ''
    const out = []
    for (const adapter of byId.values()) {
      if (adapter.architecture === arch) out.push(adapter)
    }
    return out
  }

  /** 列出所有适配器的安全摘要（不含函数）。 */
  function list() {
    const out = []
    for (const a of byId.values()) {
      out.push(jsonSafe({
        id: a.id,
        name: a.name ?? a.id,
        architecture: a.architecture,
        architectureVersions: a.architectureVersions,
        supportedCapabilities: a.supportedCapabilities,
        supportedDependencyRoles: a.supportedDependencyRoles,
      }))
    }
    return out
  }

  /**
   * 解析：按 ModelDescriptor 找出适用适配器。
   * 多 Adapter 同时适用 → needs_confirmation + 歧义信息，不选第一个。
   * 单个适用 → 返回该 Adapter 与适用性判定。
   * 无适用 → unsupported_adapter（≠ 模型不支持）。
   */
  function resolve(modelDescriptor = {}) {
    const model = isPlainObject(modelDescriptor) ? modelDescriptor : {}
    const arch = typeof model.architecture === 'string' ? model.architecture : 'unknown'
    const matched = []
    const errors = []

    for (const adapter of byId.values()) {
      try {
        const applicability = adapter.detectApplicability(model)
        if (applicability && applicability.applicable === true) {
          matched.push({ adapter, applicability: jsonSafe(applicability) })
        }
      } catch (error) {
        errors.push(jsonSafe({
          adapterId: adapter.id,
          message: `Adapter ${adapter.id} 适用性判定异常：${error?.message ?? String(error)}`,
        }))
      }
    }

    if (matched.length === 0) {
      return jsonSafe({
        status: ADAPTER_STATUS.UNSUPPORTED_ADAPTER,
        architecture: arch,
        adapter: null,
        adapterId: null,
        candidates: [],
        needsConfirmation: false,
        reason: `没有适用于架构 ${arch} 的适配器（不代表模型本身不支持）`,
        evidence: [{ source: ES.MODEL_DESCRIPTOR, strength: STRENGTH.WEAK, value: arch, reason: '无适用适配器' }],
        warnings: [...registrationWarnings],
        errors,
      })
    }

    if (matched.length > 1) {
      const candidates = matched.map((m) => jsonSafe({
        adapterId: m.adapter.id,
        architecture: m.adapter.architecture,
        status: m.applicability.status,
        reason: m.applicability.reason,
      }))
      return jsonSafe({
        status: ADAPTER_STATUS.NEEDS_CONFIRMATION,
        architecture: arch,
        adapter: null,
        adapterId: null,
        candidates,
        needsConfirmation: true,
        reason: `${matched.length} 个适配器同时匹配架构 ${arch}，需要用户选择，不自动选第一个`,
        evidence: [],
        warnings: [...registrationWarnings],
        errors,
      })
    }

    const one = matched[0]
    const confirm = one.applicability.status === ADAPTER_STATUS.NEEDS_CONFIRMATION
    // 注意：adapter 是带方法的实例，供 Analyzer 直接调用，必须原样挂在内存结果上；
    // 只清洗其余可序列化字段。Analyzer 对外输出时只取 adapterSummary/adapterId。
    const serializable = jsonSafe({
      status: one.applicability.status,
      architecture: arch,
      adapterId: one.adapter.id,
      adapterSummary: {
        id: one.adapter.id,
        name: one.adapter.name ?? one.adapter.id,
        architecture: one.adapter.architecture,
      },
      candidates: [],
      needsConfirmation: confirm,
      reason: one.applicability.reason,
      evidence: one.applicability.evidence ?? [],
      warnings: [...registrationWarnings],
      errors,
    })
    return {
      ...serializable,
      adapter: one.adapter, // 带方法的实例引用，仅内存使用，不进入对外 JSON 输出
    }
  }

  // 初始适配器批量注册（重复的记 warning，不抛错）。
  const initial = Array.isArray(opts.adapters) ? opts.adapters : []
  for (const a of initial) {
    const r = register(a)
    if (!r.ok) registrationWarnings.push(r.reason)
  }

  return { register, unregister, get, findByArchitecture, list, resolve }
}
