/**
 * test/vision-evaluator.test.mjs —— 多维视觉评估解析
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DIMENSIONS, parseReview, reviewSystemPrompt, formatReviewResult } from '../lib/vision-evaluator.mjs'

test('DIMENSIONS 含 8 个标准维度', () => {
  assert.equal(DIMENSIONS.length, 8)
  assert.deepEqual(DIMENSIONS.map((d) => d.name), [
    'requirement_fit', 'composition', 'subject_features', 'character_consistency',
    'outfit_accessories', 'color_lighting', 'sharpness', 'visual_artifacts',
  ])
})

test('parseReview 解析多维 JSON', () => {
  const raw = JSON.stringify({
    satisfied: false,
    score: 6,
    feedback: '手画歪了',
    new_prompt: '1girl, clean hands',
    dimensions: [
      { name: 'requirement_fit', score: 7, issue: '基本符合', suggestion: '', confidence: 0.9 },
      { name: 'visual_artifacts', score: 3, issue: '手画歪了', suggestion: '修手', confidence: 0.8 },
    ],
  })
  const r = parseReview(raw)
  assert.equal(r.satisfied, false)
  assert.equal(r.overall_score, 6)
  assert.equal(r.dimensions.length, 2)
  assert.equal(r.dimensions[0].name, 'requirement_fit')
  assert.equal(r.dimensions[1].label, '明显视觉异常')
  assert.equal(r.degraded, false)
})

test('parseReview 兼容旧格式（无 dimensions）', () => {
  const r = parseReview('{"satisfied": true, "score": 9, "feedback": "很好", "new_prompt": ""}')
  assert.equal(r.satisfied, true)
  assert.equal(r.overall_score, 9)
  assert.equal(r.dimensions.length, 0)
  assert.equal(r.degraded, false)
})

test('parseReview 非 JSON 降级且标 degraded', () => {
  const r = parseReview('这张图手画歪了，不达标')
  assert.equal(r.satisfied, false)
  assert.equal(r.degraded, true)
  assert.equal(r.feedback, '这张图手画歪了，不达标')
})

test('parseReview 空输出降级', () => {
  const r = parseReview('')
  assert.equal(r.degraded, true)
  assert.ok(r.feedback.includes('未给出'))
})

test('parseReview 维度名大小写/中文归一', () => {
  const r = parseReview('{"satisfied":false,"dimensions":[{"name":"角色一致性","score":8,"confidence":0.5}]}')
  assert.equal(r.dimensions[0].name, 'character_consistency')
})

test('parseReview 分数/置信度夹紧', () => {
  const r = parseReview('{"satisfied":false,"dimensions":[{"name":"sharpness","score":99,"confidence":5}]}')
  assert.equal(r.dimensions[0].score, 10)
  assert.equal(r.dimensions[0].confidence, 1)
})

test('reviewSystemPrompt 含 8 维度与旧字段', () => {
  const p = reviewSystemPrompt(true)
  for (const d of DIMENSIONS) assert.ok(p.includes(d.name))
  assert.ok(p.includes('satisfied'))
  assert.ok(p.includes('new_prompt'))
  assert.ok(p.includes('参考图'))
})

test('formatReviewResult 渲染维度与提醒', () => {
  const r = parseReview('{"satisfied":false,"score":5,"feedback":"手歪","new_prompt":"fix","dimensions":[{"name":"visual_artifacts","score":3,"issue":"手歪","suggestion":"修","confidence":0.8}]}')
  const out = formatReviewResult(r)
  assert.ok(out.includes('明显视觉异常'))
  assert.ok(out.includes('不是绝对客观指标'))
})
