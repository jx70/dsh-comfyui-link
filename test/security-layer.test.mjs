/**
 * test/security.test.mjs —— 安全原语与原型污染回归
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertSafeFilename,
  assertSafeNodeId,
  assertSafeSubfolder,
  hasOwn,
  isSafeNodeId,
  redactLog,
  safeNodeTable,
  sanitizeGraph,
} from '../lib/security.mjs'
import { normalizeGraph, injectPrompt } from '../lib/comfy.mjs'

test('isSafeNodeId 拒绝原型链关键字与空值', () => {
  assert.equal(isSafeNodeId('__proto__'), false)
  assert.equal(isSafeNodeId('constructor'), false)
  assert.equal(isSafeNodeId('prototype'), false)
  assert.equal(isSafeNodeId(''), false)
  assert.equal(isSafeNodeId('  '), false)
  assert.equal(isSafeNodeId('3'), true)
  assert.equal(isSafeNodeId('node_1'), true)
})

test('assertSafeNodeId 非法时抛错', () => {
  assert.throws(() => assertSafeNodeId('__proto__'), /非法/)
  assert.throws(() => assertSafeNodeId(''), /非法/)
  assert.equal(assertSafeNodeId(' 5 '), '5')
})

test('sanitizeGraph 用 null-prototype 表重建，拒绝原型污染', () => {
  const graph = sanitizeGraph({
    1: { class_type: 'KSampler', inputs: { seed: 1 } },
  })
  assert.equal(Object.getPrototypeOf(graph), null)
  assert.equal(hasOwn(graph, '1'), true)
  const evil = JSON.parse('{"__proto__":{"class_type":"X","inputs":{}}}')
  assert.throws(() => sanitizeGraph(evil), /非法/)
})

test('normalizeGraph 拒绝 __proto__ 节点 id（不污染 Object.prototype）', () => {
  // 对象字面量的 __proto__ 会被当成设原型，得用 JSON.parse 造出「自有 __proto__ 键」。
  const evil = JSON.parse('{"__proto__":{"class_type":"X","inputs":{}},"1":{"class_type":"KSampler","inputs":{}}}')
  assert.throws(() => normalizeGraph(evil), /非法/)
  assert.equal('X' in Object.prototype, false)
})

test('injectPrompt 用 hasOwn 判定，__proto__ 不命中原型链', () => {
  const graph = normalizeGraph({ 1: { class_type: 'CLIPTextEncode', inputs: { text: '' } } })
  assert.throws(() => injectPrompt(graph, 'hi', '__proto__'), /不在这张图里/)
})

test('assertSafeFilename 拒绝 NTFS ADS 冒号', () => {
  assert.equal(assertSafeFilename('ok.png'), 'ok.png')
  assert.equal(assertSafeFilename('a.png:stream'), '')
  assert.equal(assertSafeFilename('../evil.png'), '')
  assert.equal(assertSafeFilename('C:\\evil.png'), '')
  assert.equal(assertSafeFilename('.hidden'), '')
})

test('assertSafeSubfolder 拒绝穿越/反斜杠/冒号', () => {
  assert.equal(assertSafeSubfolder(''), true)
  assert.equal(assertSafeSubfolder('sub/dir'), true)
  assert.equal(assertSafeSubfolder('../x'), false)
  assert.equal(assertSafeSubfolder('C:win'), false)
  assert.equal(assertSafeSubfolder('/abs'), false)
  assert.equal(assertSafeSubfolder('a\\b'), false)
})

test('redactLog 脱敏绝对路径 / UNC / token', () => {
  assert.equal(redactLog('path D:\\Users\\me\\a.png ok'), 'path [路径已脱敏] ok')
  assert.equal(redactLog('token sk-abcdefghijklmnop ok'), 'token [已脱敏] ok')
  assert.equal(redactLog('no sensitive here'), 'no sensitive here')
})
