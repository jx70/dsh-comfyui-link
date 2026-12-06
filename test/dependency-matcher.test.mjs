/**
 * test/dependency-matcher.test.mjs —— PHASE 10 依赖匹配统一测试
 * ============================================================================
 * 覆盖目标二（统一依赖匹配）与目标一（统一置信度）的核心不变量：
 *   · dependencyTokens / matchCandidates / hasCandidateMatch 与旧 pickByTokens、some 语义一致
 *   · deploymentProfile 与 FAMILY_HINTS 同源（数据只存一份）
 *   · familyConfidence 已委托 registry，纯文件名绝不 high
 *   · 命中只是候选发现，绝不输出 verified / compatible 结论
 * ============================================================================
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  dependencyTokens,
  matchCandidates,
  hasCandidateMatch,
} from '../lib/model-engine/dependency-matcher.mjs'
import {
  DEPLOYMENT_PROFILES,
  deploymentProfile,
  dependencyCapability,
  resolveArchitecture,
} from '../lib/model-engine/architecture-registry.mjs'
import { FAMILY_HINTS, inferModelFamily, pickCompatible } from '../lib/comfy.mjs'
import { identifyModel } from '../lib/model-manager.mjs'

// ── 1. 数据同源：DEPLOYMENT_PROFILES 是唯一事实来源 ─────────────────────
test('DEPLOYMENT_PROFILES 与 FAMILY_HINTS 同源（同一份数据，不是两份）', () => {
  assert.equal(FAMILY_HINTS, DEPLOYMENT_PROFILES, 'FAMILY_HINTS 必须是 DEPLOYMENT_PROFILES 的 re-export')
  assert.deepEqual(
    Object.keys(DEPLOYMENT_PROFILES).sort(),
    ['cascade', 'flux', 'hunyuan', 'sd15', 'sd3', 'sdxl'],
  )
})

test('deploymentProfile：profiled 架构有 profile，unprofiled/unknown 返回 null', () => {
  for (const arch of ['flux', 'sd3', 'sdxl', 'sd15', 'hunyuan', 'cascade']) {
    assert.ok(deploymentProfile(arch), `${arch} 应有 profile`)
    assert.equal(typeof deploymentProfile(arch).clipType, 'string')
  }
  assert.equal(deploymentProfile('anima'), null)
  assert.equal(deploymentProfile('krea'), null)
  assert.equal(deploymentProfile('unknown'), null)
})

test('deploymentProfile 的 clipType 与 FAMILY_HINTS 完全一致', () => {
  for (const arch of ['flux', 'sd3', 'sdxl', 'sd15', 'hunyuan', 'cascade']) {
    assert.equal(deploymentProfile(arch).clipType, FAMILY_HINTS[arch].clipType)
  }
})

// ── 2. dependencyTokens ────────────────────────────────────────────────
test('dependencyTokens：text_encoder 取 clipTokens，vae 取 vaeTokens', () => {
  assert.deepEqual(dependencyTokens('sdxl', 'text_encoder'), ['clip_l', 'sdxl'])
  assert.deepEqual(dependencyTokens('sdxl', 'vae'), ['sdxl_vae', 'vae'])
  assert.deepEqual(dependencyTokens('sd15', 'text_encoder'), ['clip_l', 'vit_l'])
})

test('dependencyTokens：无 profile / 未知角色返回空数组，不抛错', () => {
  assert.deepEqual(dependencyTokens('anima', 'text_encoder'), [])
  assert.deepEqual(dependencyTokens('anima', 'vae'), [])
  assert.deepEqual(dependencyTokens('unknown', 'text_encoder'), [])
  assert.deepEqual(dependencyTokens('sdxl', 'bogus_role'), [])
  assert.deepEqual(dependencyTokens(null, 'text_encoder'), [])
})

test('dependencyTokens：返回的是副本，改返回值不影响源数据', () => {
  const tokens = dependencyTokens('sdxl', 'text_encoder')
  tokens.push('hacked')
  assert.deepEqual(DEPLOYMENT_PROFILES.sdxl.clipTokens, ['clip_l', 'sdxl'])
})

// ── 3. matchCandidates（对应旧 pickByTokens）────────────────────────────
test('matchCandidates：按 token 优先级挑第一个命中，与旧 pickByTokens 语义一致', () => {
  assert.equal(
    matchCandidates(['clip_l.safetensors', 't5xxl.safetensors'], ['t5xxl', 'clip_l']),
    't5xxl.safetensors',
    't5xxl 优先级更高，应命中 t5xxl',
  )
  assert.equal(
    matchCandidates(['clip_l.safetensors', 't5xxl.safetensors'], ['clip_l']),
    'clip_l.safetensors',
  )
})

test('matchCandidates：无命中返回空字符串', () => {
  assert.equal(matchCandidates(['foo.safetensors'], ['clip_l']), '')
  assert.equal(matchCandidates([], ['clip_l']), '')
  assert.equal(matchCandidates(['foo.safetensors'], []), '')
})

test('matchCandidates：大小写不敏感', () => {
  assert.equal(matchCandidates(['CLIP_L.safetensors'], ['clip_l']), 'CLIP_L.safetensors')
})

test('matchCandidates：非数组/异常输入安全降级为空串', () => {
  assert.equal(matchCandidates(null, ['clip_l']), '')
  assert.equal(matchCandidates(['a'], null), '')
  assert.equal(matchCandidates('not-array', ['a']), '')
})

// ── 4. hasCandidateMatch（对应旧 checkDependencies 的 some）─────────────
test('hasCandidateMatch：命中 true / 未命中 false', () => {
  assert.equal(hasCandidateMatch(['clip_l.safetensors'], ['clip_l']), true)
  assert.equal(hasCandidateMatch(['foo.safetensors'], ['clip_l']), false)
})

test('hasCandidateMatch：anima（无 profile）永不命中', () => {
  assert.equal(
    hasCandidateMatch(['qwen_image.safetensors'], dependencyTokens('anima', 'text_encoder')),
    false,
    'anima 没有 clipTokens，不应命中 qwen_image',
  )
})

// ── 5. 置信度统一（目标一）─────────────────────────────────────────────
test('familyConfidence 已委托 registry：纯文件名命中一律 medium，绝不 high', () => {
  for (const name of [
    'flux_dev.safetensors',
    'sd3.5_large.safetensors',
    'Illustrious-XL-v2.0.safetensors',
    'sd15-unet.safetensors',
    'hunyuan_video.safetensors',
    'stable_cascade.safetensors',
    'anima-base-v1.0.safetensors',
    'Krea2-Turbo-fp8_v10.safetensors',
  ]) {
    const confidence = identifyModel(name).confidence
    assert.equal(confidence, 'medium', `${name} 的 confidence 应为 medium，实际 ${confidence}`)
  }
})

test('familyConfidence：unknown / 弱特征 / 冲突 → low', () => {
  assert.equal(identifyModel('totally-unknown.safetensors').confidence, 'low')
  assert.equal(identifyModel('realistic-vision.safetensors').confidence, 'low', '无 xl 的 realistic-vision 是弱特征')
  assert.equal(identifyModel('anima-sdxl-hybrid.safetensors').confidence, 'low', '冲突 → low')
})

test('familyConfidence 与 registry 的 confidence 同值（单一来源）', () => {
  for (const name of ['anima-base-v1.0.safetensors', 'Krea2-Turbo-fp8_v10.safetensors', 'totally-unknown.safetensors']) {
    assert.equal(identifyModel(name).confidence, resolveArchitecture(name).confidence)
  }
})

test('纯文件名 evidence 永不 high：filenameEvidenceStrength 已封顶 medium', () => {
  // 用 architecture-registry 导出的函数验证（在 b16 已确认存在）
  // 这里通过 identifyModel 间接验证：文件名命中的 confidence 全是 medium
  assert.equal(identifyModel('flux_dev.safetensors').confidence, 'medium')
})

// ── 6. pickCompatible 用 matchCandidates 后行为不变（回归）──────────────
test('pickCompatible：sdxl 按关键词命中编码器/VAE，与旧行为一致', () => {
  const index = {
    text_encoders: ['clip_l.safetensors', 't5xxl_fp16.safetensors'],
    vae: ['sdxl_vae.safetensors', 'ae.safetensors'],
  }
  const got = pickCompatible(index, 'Illustrious-XL-v2.0.safetensors')
  assert.equal(got.clipType, 'sdxl')
  assert.equal(got.clip, 'clip_l.safetensors')
  assert.equal(got.vae, 'sdxl_vae.safetensors')
})

test('pickCompatible：flux 命中 t5xxl（token 优先级 t5xxl > t5 > clip_l）', () => {
  const index = {
    text_encoders: ['clip_l.safetensors', 't5xxl_fp16.safetensors'],
    vae: ['ae.safetensors'],
  }
  const got = pickCompatible(index, 'flux1-dev.safetensors')
  assert.equal(got.clipType, 'flux')
  assert.equal(got.clip, 't5xxl_fp16.safetensors')
  assert.equal(got.vae, 'ae.safetensors')
})

test('pickCompatible：anima 无 profile，依赖全留空不猜配套', () => {
  const index = {
    text_encoders: ['qwen_image.safetensors'],
    vae: ['ae.safetensors'],
  }
  const got = pickCompatible(index, 'anima-base-v1.0.safetensors')
  assert.equal(got.clip, '')
  assert.equal(got.vae, '')
  assert.equal(got.clipType, '')
  assert.notEqual(got.clipType, 'stable_diffusion')
})

// ── 7. 不变量：命中不产生 verified 结论 ────────────────────────────────
test('依赖匹配只给候选，不产生 verified/compatible 字段', () => {
  const selected = matchCandidates(['clip_l.safetensors'], ['clip_l'])
  assert.equal(selected, 'clip_l.safetensors')
  // matchCandidates 返回纯字符串，绝不含任何 "已验证" 语义
  assert.equal(typeof selected, 'string')
  const result = pickCompatible(
    { text_encoders: ['clip_l.safetensors'], vae: ['sdxl_vae.safetensors'] },
    'Illustrious-XL-v2.0.safetensors',
  )
  assert.equal('verified' in result, false, 'pickCompatible 结果里不许有 verified 字段')
  assert.equal('compatible' in result, false)
})

test('dependencyCapability：profiled→inferable，anima/krea→unprofiled，unknown→undeterminable', () => {
  assert.equal(dependencyCapability('sdxl'), 'inferable')
  assert.equal(dependencyCapability('anima'), 'unprofiled')
  assert.equal(dependencyCapability('krea'), 'unprofiled')
  assert.equal(dependencyCapability('unknown'), 'undeterminable')
})

// ── 8. 异常安全 ────────────────────────────────────────────────────────
test('dependency matcher 异常输入不抛错', () => {
  assert.equal(matchCandidates(undefined, undefined), '')
  assert.equal(hasCandidateMatch(null, null), false)
  assert.deepEqual(dependencyTokens(undefined, undefined), [])
})
