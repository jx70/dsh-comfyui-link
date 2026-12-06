/**
 * lib/model-engine/dependency-matcher.mjs —— 依赖候选匹配的唯一事实来源（PHASE 10）
 * ============================================================================
 * 问题背景：旧执行链里「按文件名关键词挑依赖」的逻辑散落在两处：
 *   · lib/comfy.mjs 的 pickByTokens（pickCompatible 用，挑第一个命中）
 *   · lib/model-manager.mjs 的 checkDependencies（`encoders.some(...)` 判断是否存在命中）
 * 两处各写一遍 `f.toLowerCase().includes(token)`，一旦口径漂移，
 * 同一个模型在「能不能跑」和「缺什么」上会给出互相矛盾的答案。
 *
 * 本模块把「关键词匹配」收敛成唯一实现，全部是纯函数、零 I/O：
 *   · `dependencyTokens(architecture, role)` —— 取该架构该依赖角色的关键词
 *   · `matchCandidates(candidates, tokens)`    —— 挑第一个命中的候选（原 pickByTokens）
 *   · `hasCandidateMatch(candidates, tokens)`  —— 是否存在任一命中（原 checkDependencies 的 some）
 *
 * 立场（任务书 PHASE 9 目标三 / PHASE 10 目标二）：
 *   · 文件名关键词命中只是「候选发现」，绝不输出 verified / compatible 之类结论。
 *   · 没有 tokens（unprofiled / unknown 架构）→ 一律返回无匹配，绝不把文件夹第一个当命中。
 *   · 候选列表不要求有序；`matchCandidates` 按 token 优先级返回第一个命中，语义与旧 pickByTokens 一致。
 */
import { deploymentProfile } from './architecture-registry.mjs'

/** 依赖角色 → profile 字段的映射。 */
const ROLE_TOKEN_FIELD = Object.freeze({
  text_encoder: 'clipTokens',
  vae: 'vaeTokens',
})

/**
 * 取某架构在指定依赖角色下的文件名关键词（按优先级排序）。
 * @param {string} architecture 架构字面量（如 'sdxl'）
 * @param {'text_encoder'|'vae'} role 依赖角色
 * @returns {string[]} 关键词列表；架构无 profile 或角色不适用时返回空数组
 */
export function dependencyTokens(architecture, role) {
  const profile = deploymentProfile(architecture)
  if (!profile) return []
  const field = ROLE_TOKEN_FIELD[role]
  if (!field) return []
  const tokens = profile[field]
  return Array.isArray(tokens) ? tokens.slice() : []
}

/**
 * 按 token 优先级从候选列表挑第一个命中的；无命中返回 ''。
 * 与旧 lib/comfy.mjs 的 pickByTokens 语义一致：逐 token 找第一个 includes 命中的文件。
 * @param {Array<string>} candidates 候选文件名列表
 * @param {string[]} tokens 关键词列表（按优先级）
 * @returns {string} 命中的候选；无命中返回 ''
 */
export function matchCandidates(candidates, tokens) {
  const list = Array.isArray(candidates) ? candidates.map((f) => String(f)) : []
  const keys = Array.isArray(tokens) ? tokens : []
  for (const token of keys) {
    const hit = list.findIndex((f) => f.toLowerCase().includes(String(token).toLowerCase()))
    if (hit >= 0) return list[hit]
  }
  return ''
}

/**
 * 判断候选列表里是否存在任一命中（对应旧 checkDependencies 的 some）。
 * @param {Array<string>} candidates 候选文件名列表
 * @param {string[]} tokens 关键词列表
 * @returns {boolean}
 */
export function hasCandidateMatch(candidates, tokens) {
  return matchCandidates(candidates, tokens) !== ''
}
