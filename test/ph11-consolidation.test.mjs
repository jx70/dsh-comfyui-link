/**
 * test/ph11-consolidation.test.mjs —— PHASE 11 专项测试
 * ============================================================================
 * 覆盖：
 *   目标二：DEPLOYMENT_PROFILES 深度冻结（顶层/嵌套对象/嵌套数组）
 *   目标四：evidenceCount 语义（0/1，不是布尔伪装）
 *   目标五：snapshotFingerprint 不再截断（超大数组完整哈希）
 * ============================================================================
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEPLOYMENT_PROFILES,
  deploymentProfile,
} from '../lib/model-engine/architecture-registry.mjs'
import { FAMILY_HINTS } from '../lib/comfy.mjs'
import { detectArchitectureForDisplay } from '../lib/model-engine/pilot.mjs'
import { snapshotFingerprint } from '../lib/model-engine/runtime-cache.mjs'

// ── 目标二：DEPLOYMENT_PROFILES 深冻结 ─────────────────────────────────
test('DEPLOYMENT_PROFILES 顶层不可修改（非严格模式赋值静默失败）', () => {
  assert.ok(Object.isFrozen(DEPLOYMENT_PROFILES), '顶层应冻结')
  // 直接赋值在 ESM 下会 throw（read-only binding），这里只验证数据层：
  // 尝试给现有键替换值会 throw（因为对象被 freeze）
  assert.throws(() => {
    'use strict'
    DEPLOYMENT_PROFILES.flux = { clipType: 'hacked', clipTokens: [], vaeTokens: [] }
  }, TypeError)
})

test('DEPLOYMENT_PROFILES 嵌套对象不可修改', () => {
  const profile = deploymentProfile('sdxl')
  assert.ok(Object.isFrozen(profile), '嵌套 profile 对象应冻结')
  assert.throws(() => {
    'use strict'
    profile.clipType = 'hacked'
  }, TypeError)
})

test('DEPLOYMENT_PROFILES 嵌套数组不可修改', () => {
  const tokens = deploymentProfile('sdxl').clipTokens
  assert.ok(Object.isFrozen(tokens), '嵌套数组应冻结')
  assert.throws(() => {
    'use strict'
    tokens.push('hacked')
  }, TypeError)
  assert.throws(() => {
    'use strict'
    tokens[0] = 'hacked'
  }, TypeError)
  assert.throws(() => {
    'use strict'
    tokens.sort()
  }, TypeError)
  assert.throws(() => {
    'use strict'
    tokens.reverse()
  }, TypeError)
})

test('FAMILY_HINTS 与 DEPLOYMENT_PROFILES 引用相等（同源，非拷贝）', () => {
  assert.equal(FAMILY_HINTS, DEPLOYMENT_PROFILES)
  assert.ok(Object.isFrozen(FAMILY_HINTS))
  assert.ok(Object.isFrozen(FAMILY_HINTS.sdxl.clipTokens))
})

test('所有 6 个 profile 的嵌套对象与数组都深冻结', () => {
  for (const [arch, profile] of Object.entries(DEPLOYMENT_PROFILES)) {
    assert.ok(Object.isFrozen(profile), `${arch} 的 profile 对象应冻结`)
    assert.ok(Object.isFrozen(profile.clipTokens), `${arch}.clipTokens 应冻结`)
    assert.ok(Object.isFrozen(profile.vaeTokens), `${arch}.vaeTokens 应冻结`)
  }
})

test('深冻结后匹配规则仍正常（读不坏）', () => {
  // sdxl 的 clipTokens 仍能正常读取并用于匹配
  assert.deepEqual(DEPLOYMENT_PROFILES.sdxl.clipTokens, ['clip_l', 'sdxl'])
  assert.equal(deploymentProfile('flux').clipType, 'flux')
})

// ── 目标四：evidenceCount 语义 ─────────────────────────────────────────
test('evidenceCount：命中单一架构 = 1（不是布尔）', () => {
  const d = detectArchitectureForDisplay('fake-illustrious-sdxl.safetensors')
  assert.equal(d.evidenceCount, 1)
  assert.equal(d.unknown, false)
})

test('evidenceCount：未命中 = 0', () => {
  const d = detectArchitectureForDisplay('totally-unknown.safetensors')
  assert.equal(d.evidenceCount, 0)
  assert.equal(d.unknown, true)
})

test('evidenceCount：多架构冲突 = 0（架构保留 unknown）', () => {
  const d = detectArchitectureForDisplay('anima-sdxl-hybrid.safetensors')
  assert.equal(d.evidenceCount, 0)
  assert.equal(d.unknown, true)
  assert.equal(d.conflict, true)
})

test('evidenceCount 是数量语义：可用 >0 判断有无证据，不与布尔混用', () => {
  const known = detectArchitectureForDisplay('flux1-dev.safetensors')
  const unknown = detectArchitectureForDisplay('nope.safetensors')
  assert.equal(known.evidenceCount > 0, true)
  assert.equal(unknown.evidenceCount > 0, false)
  // 字段类型恒为 number
  assert.equal(typeof known.evidenceCount, 'number')
})

// ── 目标五：snapshotFingerprint 不截断 ─────────────────────────────────
test('snapshotFingerprint：>2000 项数组变化仍被检出（不再 slice 截断）', () => {
  const mkNodes = (n, tag) => {
    const available = []
    for (let i = 0; i < n; i += 1) {
      available.push({ name: `node_${i}`, display_name: `${tag}_${i}` })
    }
    return { status: 'ready', nodes: { available } }
  }
  const a = mkNodes(2500, 'v1')
  const b = mkNodes(2500, 'v1')
  // 只改第 2500 个（索引 2499，远超旧 slice(0,2000) 范围）
  b.nodes.available[2499].display_name = 'v2_CHANGED'
  const fpA = snapshotFingerprint(a)
  const fpB = snapshotFingerprint(b)
  assert.notEqual(fpA, fpB, '第 2499 项变化必须导致指纹变化（旧实现会漏）')
})

test('snapshotFingerprint：前 2000 项内变化也能检出（不回归）', () => {
  const mk = (tag) => ({
    status: 'ready',
    nodes: { available: Array.from({ length: 2100 }, (_, i) => ({ name: `n${i}`, v: tag })) },
  })
  const a = mk('x')
  const b = mk('x')
  b.nodes.available[5].v = 'y'
  assert.notEqual(snapshotFingerprint(a), snapshotFingerprint(b))
})

test('snapshotFingerprint：稳定排序，键顺序不影响结果', () => {
  const a = { status: 'ready', nodes: { available: [{ name: 'a' }, { name: 'b' }] } }
  const b = { nodes: { available: [{ name: 'a' }, { name: 'b' }] }, status: 'ready' }
  assert.equal(snapshotFingerprint(a), snapshotFingerprint(b))
})
