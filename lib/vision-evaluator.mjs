/**
 * lib/vision-evaluator.mjs —— 视觉质量评估系统（Vision Evaluator）
 * ============================================================================
 * 职责（纯逻辑，零网络、零 LLM —— 只负责「审图模型吐出的文本」解析与归一）：
 *   1. 多维评估解析：把审图模型的输出解析成 8 个维度的结构化评分；
 *   2. 向后兼容旧格式（satisfied/score/feedback/new_prompt）；
 *   3. 非 JSON / 缺字段降级为「不满意 + 文本反馈」，显式标 degraded；
 *   4. 评分只作建议，不做绝对客观指标（在提示文案里反复强调）。
 *
 * 维度（与任务书一致）：
 *   requirement_fit       用户需求符合度
 *   composition           构图合理性
 *   subject_features      主体特征
 *   character_consistency 角色一致性
 *   outfit_accessories    服装和配饰
 *   color_lighting        色彩和光照
 *   sharpness             图像清晰度
 *   visual_artifacts      明显视觉异常
 * ============================================================================
 */

export const DIMENSIONS = Object.freeze([
  { name: 'requirement_fit', label: '用户需求符合度' },
  { name: 'composition', label: '构图合理性' },
  { name: 'subject_features', label: '主体特征' },
  { name: 'character_consistency', label: '角色一致性' },
  { name: 'outfit_accessories', label: '服装和配饰' },
  { name: 'color_lighting', label: '色彩和光照' },
  { name: 'sharpness', label: '图像清晰度' },
  { name: 'visual_artifacts', label: '明显视觉异常' },
])

const DIM_NAMES = new Set(DIMENSIONS.map((d) => d.name))
const DIM_LABELS = new Set(DIMENSIONS.map((d) => d.label))

/** 把模型吐的维度名（英文名 / 中文标签 / 大小写变体）归一成标准 name。 */
function normalizeDimName(raw) {
  const s = String(raw ?? '').trim().toLowerCase()
  const hit = DIMENSIONS.find((d) => d.name.toLowerCase() === s || d.label.toLowerCase() === s)
  if (hit) return hit.name
  // 宽松匹配：去掉下划线后包含
  const squished = s.replace(/[_\s-]/g, '')
  const hit2 = DIMENSIONS.find((d) => d.name.replace(/_/g, '').toLowerCase() === squished)
  return hit2 ? hit2.name : null
}

/** 夹到一个 [0,1] 的置信度；非法值返回 null 表示「未提供」。 */
function clampConfidence(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(1, n))
}

/** 夹分到 [0,10]；非法返回 null。 */
function clampScore(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(10, Math.round(n * 10) / 10))
}

/**
 * 解析审图模型的原始输出为多维评估结果。
 * @param {string} raw 审图模型流式输出的原始文本
 * @returns {{satisfied:boolean, overall_score:number, dimensions:object[], feedback:string, new_prompt:string, degraded:boolean, raw:string}}
 */
export function parseReview(raw) {
  const text = String(raw ?? '').trim()
  const empty = {
    satisfied: false,
    overall_score: 0,
    dimensions: [],
    feedback: '',
    new_prompt: '',
    degraded: true,
    raw: text,
  }
  if (!text) {
    empty.feedback = '（审图模型未给出任何输出）'
    return empty
  }

  const jsonText = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  let parsed = null
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    parsed = null
  }

  if (!parsed || typeof parsed !== 'object') {
    // 非 JSON：降级为「不满意 + 文本反馈」
    return {
      ...empty,
      feedback: text,
      degraded: true,
    }
  }

  // 多维维度数组：优先 parsed.dimensions，其次兼容 parsed.dimension
  const dimsRaw = Array.isArray(parsed.dimensions) ? parsed.dimensions
    : (Array.isArray(parsed.dimension) ? parsed.dimension : [])
  const dimensions = []
  const seen = new Set()
  for (const d of dimsRaw) {
    if (!d || typeof d !== 'object') continue
    const name = normalizeDimName(d.name) ?? normalizeDimName(d.dimension) ?? normalizeDimName(d.key)
    if (!name || seen.has(name)) continue
    seen.add(name)
    dimensions.push({
      name,
      label: DIMENSIONS.find((x) => x.name === name)?.label ?? name,
      score: clampScore(d.score),
      issue: typeof d.issue === 'string' ? d.issue : (typeof d.problem === 'string' ? d.problem : ''),
      suggestion: typeof d.suggestion === 'string' ? d.suggestion : (typeof d.improvement === 'string' ? d.improvement : ''),
      confidence: clampConfidence(d.confidence),
    })
  }

  // 旧格式兼容：没有 dimensions 数组时，若模型只吐了整体字段，也归一成一个整体
  const satisfied = parsed.satisfied === true
  const overallScore = clampScore(parsed.overall_score ?? parsed.score)
  const feedback = String(parsed.feedback ?? '')
  const newPrompt = String(parsed.new_prompt ?? parsed.newPrompt ?? '')
  const degraded = false

  return {
    satisfied,
    overall_score: overallScore ?? 0,
    dimensions,
    feedback,
    new_prompt: newPrompt,
    degraded,
    raw: text,
  }
}

/**
 * 生成给审图模型的多维评估系统提示词（供 askReviewer 使用）。
 * 保留旧字段 satisfied/score/feedback/new_prompt 以便旧解析路径也兼容。
 * @param {boolean} withReference 是否带参考图
 */
export function reviewSystemPrompt(withReference = false) {
  return '你是一个严格的图像审阅员。看图，对照用户的要求，从多个维度判断这张图是否达标。'
    + (withReference
      ? '消息里有多张图：第一张是这次生成的结果，后面的图是角色参考图（若给了）。请重点比对生成图是否还原了参考图里的角色（发型、发色、瞳色、服饰、配色、气质等）。参考图里多余的东西不算要求。'
      : '')
    + '只输出一个 JSON 对象，不要输出任何别的文字，字段如下：'
    + '{"satisfied": true 或 false, "score": 0 到 10 的整数（整体评分）, '
    + '"feedback": "一句话说清楚哪里不行（满意就给简短好评）", '
    + '"new_prompt": "不满意时给出用于重画的、更具体完整的英文正向提示词；满意时给空字符串", '
    + '"dimensions": ['
    + '  {"name": "requirement_fit", "score": 0到10, "issue": "问题描述或空", "suggestion": "改进建议或空", "confidence": 0到1},'
    + '  {"name": "composition", "score": 0到10, "issue": "", "suggestion": "", "confidence": 0到1},'
    + '  {"name": "subject_features", "score": 0到10, "issue": "", "suggestion": "", "confidence": 0到1},'
    + '  {"name": "character_consistency", "score": 0到10, "issue": "", "suggestion": "", "confidence": 0到1},'
    + '  {"name": "outfit_accessories", "score": 0到10, "issue": "", "suggestion": "", "confidence": 0到1},'
    + '  {"name": "color_lighting", "score": 0到10, "issue": "", "suggestion": "", "confidence": 0到1},'
    + '  {"name": "sharpness", "score": 0到10, "issue": "", "suggestion": "", "confidence": 0到1},'
    + '  {"name": "visual_artifacts", "score": 0到10, "issue": "", "suggestion": "", "confidence": 0到1}'
    + ']}'
}

/**
 * 把多维评估结果渲染成给人/模型看的文本（附「评分非客观」的提醒）。
 */
export function formatReviewResult(parsed) {
  const lines = [
    `结论：${parsed.satisfied ? '满意' : '不满意'} · 整体 ${parsed.overall_score ?? '?'}/10${parsed.degraded ? '（审图模型未输出结构化 JSON，已降级）' : ''}`,
  ]
  if (parsed.feedback) lines.push(`反馈：${parsed.feedback}`)
  if (parsed.new_prompt) lines.push(`重画提示词：${parsed.new_prompt}`)
  if (parsed.dimensions.length > 0) {
    lines.push('', '维度评分（仅供参考，不是绝对客观指标）：')
    for (const d of parsed.dimensions) {
      const conf = d.confidence !== null ? ` · 置信 ${d.confidence.toFixed(2)}` : ''
      lines.push(`  ${d.label}：${d.score ?? '?'}/10${conf}`)
      if (d.issue) lines.push(`    问题：${d.issue}`)
      if (d.suggestion) lines.push(`    建议：${d.suggestion}`)
    }
  }
  return lines.join('\n')
}
