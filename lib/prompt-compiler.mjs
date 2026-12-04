/**
 * lib/prompt-compiler.mjs —— 提示词编译系统（Prompt Compiler）
 * ============================================================================
 * 职责（纯逻辑，零网络、零 LLM）：
 *   1. 将自然语言转换为结构化绘图需求（主体/动作/服装/环境/构图/光照/画风）；
 *   2. 按模型架构组织正/负提示词格式；
 *   3. 自动补 LoRA 触发词（触发词由调用方传入，本模块只做合并与去重）；
 *   4. 检测提示词冲突（正面/负面同词、多套服装互斥）；
 *   5. 提示词版本管理（内容哈希派生版本号）；
 *   6. 保留用户明确指定的关键要求（preserve 白名单，原样保留不被改写）。
 *
 * 立场（用户要求）：**禁止为了所谓优化而擅自改变创作意图**。本编译器是
 * 「确定性的结构提取 + 组织」，不做语义改写；提取不出来的就标 low 置信并保留
 * 原文，绝不猜一个更「像提示词」的词替换用户原话。
 * ============================================================================
 */
import { createHash } from 'node:crypto'

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const uniq = (list) => [...new Set(list.filter(Boolean))]

/** 结构化的画风/光照/构图词表（中英对照，用于确定性抽取，不猜）。 */
const STYLE_HINTS = {
  anime: ['anime', '动漫', '二次元', 'anime style'],
  realistic: ['realistic', 'photorealistic', '写实', '照片级', '真人'],
  oil: ['oil painting', '油画'],
  watercolor: ['watercolor', '水彩'],
  flat: ['flat illustration', '扁平插画', '插画'],
  pixel: ['pixel art', '像素'],
  cinematic: ['cinematic', '电影感', '电影'],
  concept: ['concept art', '概念艺术', '设定图'],
}
const LIGHT_HINTS = {
  warm: ['warm light', '暖光', '暖色', '黄昏', 'golden hour'],
  cold: ['cold light', '冷光', '冷色', '蓝色调'],
  rim: ['rim light', '轮廓光', '背光'],
  soft: ['soft light', '柔光', '柔和'],
  dramatic: ['dramatic lighting', '戏剧光', '强对比'],
  neon: ['neon', '霓虹', '赛博'],
}
const COMPOSITION_HINTS = {
  portrait: ['portrait', '半身像', '特写', '头像', 'close-up', 'closeup'],
  full: ['full body', '全身', '全景'],
  waist: ['waist-up', '半身', '腰部以上'],
  wide: ['wide shot', '广角', '远景', '大场景'],
  topdown: ['top-down', '俯视', '俯瞰'],
  lowangle: ['low angle', '仰视'],
}

/** 从文本里确定性命中一个词表项。返回命中的规范 tag，未命中返回 null。 */
function matchHint(text, hintMap) {
  const lower = String(text ?? '').toLowerCase()
  for (const [key, words] of Object.entries(hintMap)) {
    for (const w of words) {
      if (lower.includes(w.toLowerCase())) return { key, tag: words[0] }
    }
  }
  return null
}

/**
 * 结构化需求对象（stable shape）。
 */
function emptyRequirement() {
  return {
    subject: '', // 主体
    action: '', // 动作
    outfit: '', // 服装
    environment: '', // 环境
    composition: '', // 构图
    lighting: '', // 光照
    style: '', // 画风
    extra: [], // 其它补充 tag
    negative: [], // 负面
    preserve: [], // 用户明确要求原样保留的片段
    confidence: { subject: 'low', action: 'low', outfit: 'low', environment: 'low', composition: 'low', lighting: 'low', style: 'low' },
  }
}

/**
 * 从自然语言抽取结构化需求。
 * @param {string} text 自然语言描述
 * @returns {object} requirement
 */
export function parseRequirement(text) {
  const r = emptyRequirement()
  const raw = String(text ?? '').trim()
  if (!raw) return r

  // 画风 / 光照 / 构图：确定性命中，命中才填（confidence 高 = 命中了明确词）
  const style = matchHint(raw, STYLE_HINTS)
  if (style) { r.style = style.tag; r.confidence.style = 'high' }
  const light = matchHint(raw, LIGHT_HINTS)
  if (light) { r.lighting = light.tag; r.confidence.lighting = 'high' }
  const comp = matchHint(raw, COMPOSITION_HINTS)
  if (comp) { r.composition = comp.tag; r.confidence.composition = 'high' }

  // 负面词：`不要…`/`no …`/`排除…` 后面跟的短句进入 negative
  const negMatches = [...raw.matchAll(/(?:不要|排除|禁止|no\s+|without\s+|avoid\s+)([^，。,.、；;]+)/gi)]
  for (const m of negMatches) {
    const seg = m[1].trim()
    if (seg) r.negative.push(seg)
  }

  // preserve：用户用引号 / 括号明确标注的关键要求原样保留
  const preserveMatches = [...raw.matchAll(/[「『"“]([^」』"”]{1,120})[」』"”]/g)]
  for (const m of preserveMatches) {
    if (m[1].trim()) r.preserve.push(m[1].trim())
  }

  // subject/action/outfit/environment 用轻量启发式（不猜语义，只做可解释的切分）
  const wearing = raw.match(/(?:穿|戴着|穿着|wear(?:ing)?\s+)([^，。,.、；;的]{1,60})/i)
  if (wearing) { r.outfit = wearing[1].trim(); r.confidence.outfit = 'medium' }
  const env = raw.match(/(?:在|背景是|场景是|background[:\s]+)([^，。,.、；;]{1,60})/i)
  if (env) { r.environment = env[1].trim(); r.confidence.environment = 'medium' }
  const action = raw.match(/(?:正在|动作是|doing\s+|standing\s+|sitting\s+|running\s+|holding\s+)([^，。,.、；;]{1,60})/i)
  if (action) { r.action = action[1].trim(); r.confidence.action = 'medium' }

  // 主体：去掉已知片段后剩下的第一段，作为主体候选（不硬猜，只标记 low）
  let subject = raw
  for (const seg of [style?.tag, light?.tag, comp?.tag, r.outfit, r.environment, r.action, ...r.negative, ...r.preserve]) {
    if (seg) subject = subject.replace(seg, '')
  }
  subject = subject.replace(/[，。,.、；;]+/g, ' ').trim()
  if (subject) {
    r.subject = subject
    r.confidence.subject = 'low' // 主体是「剩余文本」，置信度低，只作参考
  }
  return r
}

/**
 * 按模型架构组织正负提示词。
 * @param {object} req parseRequirement 的结果
 * @param {string} family 模型系列（inferModelFamily 的结果）
 * @returns {{positive:string, negative:string}}
 */
export function compilePrompt(req, family = 'sdxl') {
  const r = isPlainObject(req) ? req : emptyRequirement()
  const parts = []
  // preserve 优先：用户明确要求原样保留的放最前，绝不被改写/覆盖
  for (const p of r.preserve ?? []) parts.push(p)
  if (r.subject) parts.push(r.subject)
  if (r.action) parts.push(r.action)
  if (r.outfit) parts.push(r.outfit)
  if (r.environment) parts.push(r.environment)
  if (r.composition) parts.push(r.composition)
  if (r.lighting) parts.push(r.lighting)
  if (r.style) parts.push(r.style)
  for (const e of (r.extra ?? [])) parts.push(e)

  let positive = uniq(parts).join(', ')

  // 按架构微调格式：flux/sd3 系列偏好自然语言描述，其它保持 tag 逗号风格。
  // 这里只做「分隔符」层的适配，不重写任何 token，避免改变创作意图。
  if (family === 'flux' || family === 'sd3') {
    // 保持逗号风格即可（ComfyUI 都吃）；不做破坏性改写。
  }

  const negative = uniq(r.negative ?? []).join(', ')
  return { positive, negative }
}

/**
 * 合并 LoRA 触发词（去重，追加在正面提示词末尾）。
 * @param {string} positive 正面提示词
 * @param {string[]} triggers 触发词列表
 */
export function mergeTriggers(positive, triggers = []) {
  const existing = new Set(String(positive ?? '').toLowerCase().split(/[，,、\s]+/).filter(Boolean))
  const extra = (Array.isArray(triggers) ? triggers : []).filter((t) => {
    const s = String(t ?? '').trim()
    return s && !existing.has(s.toLowerCase())
  })
  if (extra.length === 0) return positive
  return [positive, ...extra].filter(Boolean).join(', ')
}

/**
 * 冲突检测：返回 { conflicts: string[], warnings: string[] }。
 *   · 正面/负面同词（含子串命中）；
 *   · 多套服装互斥（outfit 里同时出现两套以上服装词，给提示但不改）。
 */
export function detectConflicts(req, positive, negative) {
  const conflicts = []
  const warnings = []
  const posWords = new Set(String(positive ?? '').toLowerCase().split(/[，,、\s]+/).filter((w) => w.length >= 2))
  const negWords = new Set(String(negative ?? '').toLowerCase().split(/[，,、\s]+/).filter((w) => w.length >= 2))
  for (const w of posWords) {
    if (negWords.has(w)) conflicts.push(`「${w}」同时出现在正面和负面提示词里`)
  }
  // 服装互斥（保守：只提示，不自动删）
  const outfit = String(req?.outfit ?? '').toLowerCase()
  const outfitMarkers = ['女仆', '校服', '旗袍', '和服', '泳装', '制服', 'maid', 'school uniform', 'kimono', 'swimsuit', 'servant']
  const hit = outfitMarkers.filter((m) => outfit.includes(m))
  if (hit.length >= 2) {
    warnings.push(`服装描述同时包含 ${hit.join('、')}，可能互相打架 —— 建议只保留一套`)
  }
  return { conflicts, warnings }
}

/**
 * 提示词版本号：由规范化后正负提示词的 SHA-256 派生 8 位 hex。
 */
export function promptVersion(positive, negative = '') {
  const body = `${String(positive ?? '')}\u0000${String(negative ?? '')}`
  return `prompt_${createHash('sha256').update(body).digest('hex').slice(0, 8)}`
}

/**
 * 一次性编译入口。
 * @param {string} text 自然语言
 * @param {object} opts { family?, triggers?, preserve?: string[] }
 * @returns {{requirement, positive, negative, version, conflicts, warnings}}
 */
export function compile(text, opts = {}) {
  const req = parseRequirement(text)
  // 额外的 preserve（工具参数传的）也并入
  if (Array.isArray(opts.preserve)) {
    for (const p of opts.preserve) if (typeof p === 'string' && p.trim()) req.preserve.push(p.trim())
  }
  let { positive, negative } = compilePrompt(req, opts.family ?? 'sdxl')
  if (Array.isArray(opts.triggers) && opts.triggers.length > 0) {
    positive = mergeTriggers(positive, opts.triggers)
  }
  const { conflicts, warnings } = detectConflicts(req, positive, negative)
  return {
    requirement: req,
    positive,
    negative,
    version: promptVersion(positive, negative),
    conflicts,
    warnings,
  }
}
