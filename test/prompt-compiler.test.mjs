/**
 * test/prompt-compiler.test.mjs —— 提示词编译：结构化抽取 / 触发词 / 冲突 / 版本 / preserve
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  compile,
  compilePrompt,
  detectConflicts,
  mergeTriggers,
  parseRequirement,
  promptVersion,
} from '../lib/prompt-compiler.mjs'

test('parseRequirement 抽取画风/光照/构图/服装/负面', () => {
  const r = parseRequirement('画一个穿女仆装的女孩，暖色台灯，全身，动漫风，不要文字，不要水印')
  assert.equal(r.style, 'anime')
  assert.equal(r.lighting, 'warm light')
  assert.equal(r.composition, 'full body')
  assert.equal(r.outfit, '女仆装')
  assert.ok(r.negative.length >= 2)
  assert.equal(r.confidence.style, 'high')
})

test('parseRequirement preserve 提取引号内原文', () => {
  const r = parseRequirement('画「星野梦梦」，穿校服')
  assert.deepEqual(r.preserve, ['星野梦梦'])
})

test('compilePrompt 按顺序组织，preserve 最前', () => {
  const req = parseRequirement('画「星野梦梦」穿校服，动漫风')
  const { positive } = compilePrompt(req, 'sdxl')
  assert.ok(positive.startsWith('星野梦梦'))
  assert.ok(positive.includes('校服'))
  assert.ok(positive.includes('anime'))
})

test('mergeTriggers 去重合并', () => {
  assert.equal(mergeTriggers('anime, 1girl', ['anime', 'luna_anima']), 'anime, 1girl, luna_anima')
  assert.equal(mergeTriggers('anime', ['anime']), 'anime')
})

test('detectConflicts 正面负面同词 + 服装互斥', () => {
  const req = { outfit: '女仆装和旗袍' }
  const { conflicts, warnings } = detectConflicts(req, '1girl, watermark', 'watermark, text')
  assert.ok(conflicts.some((c) => c.includes('watermark')))
  assert.ok(warnings.some((w) => w.includes('女仆') && w.includes('旗袍')))
})

test('promptVersion 相同内容相同版本，不同内容不同', () => {
  assert.equal(promptVersion('a cat'), promptVersion('a cat'))
  assert.notEqual(promptVersion('a cat'), promptVersion('a dog'))
})

test('compile 一次性入口返回完整结构', () => {
  const r = compile('画一个穿校服的女孩，动漫风', { family: 'sdxl', triggers: ['school_style'] })
  assert.equal(r.requirement.style, 'anime')
  assert.ok(r.positive.includes('school_style'))
  assert.ok(r.version.startsWith('prompt_'))
  assert.ok(Array.isArray(r.conflicts))
})

test('空文本返回空需求不抛', () => {
  const r = parseRequirement('')
  assert.equal(r.subject, '')
  const c = compile('')
  assert.equal(c.positive, '')
  assert.equal(c.negative, '')
})
