/**
 * draw-scope-store.test.mjs —— 会话级生图模型（k129）与 LoRA 开关（k142）
 * ============================================================================
 * 需求：绘图模式的生图模型与 LoRA 开关**都按会话独立** —— 每个会话自己一份，
 * 换会话不继承，也没有全局默认值。新会话的默认态是 { unet: '', lora: true }。
 *
 * 这个文件钉住这张表本身的行为：
 *   · 读写往返；'' = 清除模型选择（回到自动）
 *   · 没有记录的会话读回默认态（自动 + LoRA 开）
 *   · lora 与 unet 各自独立写入，互不覆盖
 *   · 文件缺失 / JSON 损坏一律当空表，绝不因此让插件加载失败
 *   · 非法 sessionId（含路径穿越）/ 超长或带 NUL 的模型名 / 非 boolean 的 lora 被拒，且不落盘
 *   · 条数上限按 updatedAt 裁最旧
 *   · 并发写串行，文件在任何时刻都是合法 JSON，且不留 .tmp 残渣
 *   · 进程重启（新实例读同一文件）能读回已存的值
 * ============================================================================
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  DEFAULT_SCOPE_LORA,
  MAX_UNET_CHARS,
  createDrawScopeStore,
  isValidSessionId,
  normalizeLora,
  normalizeUnet,
} from '../lib/draw-scope-store.mjs'

/** 默认态：自动挑模型 + LoRA 开 */
const DEFAULT_SCOPE = { ok: true, unet: '', lora: DEFAULT_SCOPE_LORA }

/** 每个用例一个独立 tmpdir，测完删掉 */
async function withStore(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-draw-scope-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const filePath = join(dir, 'draw-scope.json')
  return { dir, filePath, store: createDrawScopeStore({ filePath, ...options }) }
}

test('会话偏好：写入后能读回，换一个实例（模拟重启）也读得到', async (t) => {
  const { filePath, store } = await withStore(t)
  const saved = await store.set('sess-A', 'anima-base-v1.0.safetensors')
  assert.deepEqual(saved, { ok: true, unet: 'anima-base-v1.0.safetensors', lora: true })
  assert.deepEqual(await store.get('sess-A'), { ok: true, unet: 'anima-base-v1.0.safetensors', lora: true })
  // 另一个会话没记录过 —— 默认态
  assert.deepEqual(await store.get('sess-B'), DEFAULT_SCOPE)

  const reopened = createDrawScopeStore({ filePath })
  assert.deepEqual(await reopened.get('sess-A'), { ok: true, unet: 'anima-base-v1.0.safetensors', lora: true })
})

test('传空串 = 清除本会话的模型选择，回到自动（LoRA 开关不受影响）', async (t) => {
  const { store } = await withStore(t)
  await store.set('sess-A', 'x.safetensors')
  assert.deepEqual(await store.set('sess-A', ''), DEFAULT_SCOPE)
  assert.deepEqual(await store.get('sess-A'), DEFAULT_SCOPE)
  assert.deepEqual(await store.set('sess-A', ''), DEFAULT_SCOPE)
  assert.deepEqual(await store.clear('sess-A'), DEFAULT_SCOPE)
  assert.deepEqual(await store.snapshot(), { ok: true, sessions: {} })

  // 关着 LoRA 的会话清模型选择：条目要留着（LoRA 那半还在），不能整条删掉
  await store.set('sess-A', { lora: false })
  assert.deepEqual(await store.set('sess-A', ''), { ok: true, unet: '', lora: false })
  assert.deepEqual(await store.get('sess-A'), { ok: true, unet: '', lora: false })
  // 清除整条才回默认
  assert.deepEqual(await store.clear('sess-A'), DEFAULT_SCOPE)
  assert.deepEqual(await store.snapshot(), { ok: true, sessions: {} })
})

test('LoRA 开关：只关 LoRA 也能存住（模型那半仍是自动）', async (t) => {
  const { filePath, store } = await withStore(t)
  assert.deepEqual(await store.set('sess-A', { lora: false }), { ok: true, unet: '', lora: false })
  assert.deepEqual(await store.get('sess-A'), { ok: true, unet: '', lora: false })
  // 关着 LoRA 的条目必须真的落盘，不能被「unet 空就当默认」的规则吞掉
  const onDisk = JSON.parse(await readFile(filePath, 'utf8'))
  assert.deepEqual(onDisk.sessions['sess-A'].lora, false)

  // 再打开 = 回到默认，条目可以整条删掉
  assert.deepEqual(await store.set('sess-A', { lora: true }), DEFAULT_SCOPE)
  assert.deepEqual(await store.get('sess-A'), DEFAULT_SCOPE)
  assert.deepEqual((await store.snapshot()).sessions, {})
})

test('一个会话的写入不影响别的会话（会话隔离）', async (t) => {
  const { store } = await withStore(t)
  await store.set('sess-A', 'a.safetensors')
  await store.set('sess-B', 'b.safetensors')
  assert.deepEqual(await store.get('sess-A'), { ok: true, unet: 'a.safetensors', lora: true })
  assert.deepEqual(await store.get('sess-B'), { ok: true, unet: 'b.safetensors', lora: true })
  await store.set('sess-B', 'c.safetensors')
  assert.deepEqual(await store.get('sess-A'), { ok: true, unet: 'a.safetensors', lora: true })
  assert.deepEqual((await store.snapshot()).sessions, {
    'sess-A': { unet: 'a.safetensors', lora: true },
    'sess-B': { unet: 'c.safetensors', lora: true },
  })
})

test('LoRA 开关按会话隔离：关 A 不影响 B，在 B 开关不影响 A，切回 A 状态保持', async (t) => {
  const { store } = await withStore(t)
  // 新会话默认开
  assert.deepEqual(await store.get('sess-A'), DEFAULT_SCOPE)
  assert.deepEqual(await store.get('sess-B'), DEFAULT_SCOPE)

  // A 关掉 —— B 必须还是开
  await store.set('sess-A', { lora: false })
  assert.equal((await store.get('sess-A')).lora, false)
  assert.equal((await store.get('sess-B')).lora, true)

  // B 关掉再打开 —— A 一直是关
  await store.set('sess-B', { lora: false })
  assert.equal((await store.get('sess-A')).lora, false)
  await store.set('sess-B', { lora: true })
  assert.equal((await store.get('sess-B')).lora, true)
  assert.equal((await store.get('sess-A')).lora, false, 'B 的开关不该把 A 打开')

  // 切回 A：还是关
  assert.deepEqual(await store.get('sess-A'), { ok: true, unet: '', lora: false })
})

test('unet 与 lora 各自独立写入，互不覆盖', async (t) => {
  const { store } = await withStore(t)
  await store.set('sess-A', { unet: 'a.safetensors' })
  await store.set('sess-A', { lora: false })
  assert.deepEqual(await store.get('sess-A'), { ok: true, unet: 'a.safetensors', lora: false })
  // 只改模型不该把 LoRA 打开
  await store.set('sess-A', 'b.safetensors')
  assert.deepEqual(await store.get('sess-A'), { ok: true, unet: 'b.safetensors', lora: false })
  // 只改 LoRA 不该把模型清掉
  await store.set('sess-A', { lora: true })
  assert.deepEqual(await store.get('sess-A'), { ok: true, unet: 'b.safetensors', lora: true })
})

test('文件不存在时当空表，不抛错', async (t) => {
  const { store } = await withStore(t)
  assert.deepEqual(await store.get('sess-A'), DEFAULT_SCOPE)
  assert.deepEqual(await store.snapshot(), { ok: true, sessions: {} })
})

test('JSON 损坏 / 形状不对时当空表，随后写入自愈', async (t) => {
  const { filePath, store } = await withStore(t)
  await writeFile(filePath, '{ 这不是 JSON', 'utf8')
  assert.deepEqual(await store.get('sess-A'), DEFAULT_SCOPE)
  assert.deepEqual(await store.snapshot(), { ok: true, sessions: {} })
  await store.set('sess-A', 'healed.safetensors')
  assert.deepEqual(await store.get('sess-A'), { ok: true, unet: 'healed.safetensors', lora: true })

  // sessions 是数组 / 条目不是对象：一律丢掉，不当成合法记录
  await writeFile(filePath, JSON.stringify({ version: 1, sessions: ['nope'] }), 'utf8')
  assert.deepEqual(await store.snapshot(), { ok: true, sessions: {} })
  await writeFile(filePath, JSON.stringify({ version: 1, sessions: { 'sess-A': 'bare-string' } }), 'utf8')
  assert.deepEqual(await store.snapshot(), { ok: true, sessions: {} })
})

test('旧 k129 文件（只有 unet）读成 LoRA 默认开', async (t) => {
  const { filePath, store } = await withStore(t)
  await writeFile(filePath, JSON.stringify({
    version: 1,
    sessions: { 'sess-A': { unet: 'old.safetensors', updatedAt: 1 } },
  }), 'utf8')
  assert.deepEqual(await store.get('sess-A'), { ok: true, unet: 'old.safetensors', lora: true })
  // 旧文件里 lora 是坏值（字符串/数字）也按默认开读
  await writeFile(filePath, JSON.stringify({
    version: 1,
    sessions: { 'sess-A': { unet: 'old.safetensors', lora: 'no', updatedAt: 1 } },
  }), 'utf8')
  assert.deepEqual(await store.get('sess-A'), { ok: true, unet: 'old.safetensors', lora: true })
})

test('非法 sessionId 被拒，且不落盘', async (t) => {
  const { dir, store } = await withStore(t)
  for (const bad of ['', '../etc', 'a/b', 'a\\b', 'has space', 'x'.repeat(65), null, 42]) {
    const got = await store.get(bad)
    assert.equal(got.ok, false, `get(${String(bad)}) 应该被拒`)
    const put = await store.set(bad, 'a.safetensors')
    assert.equal(put.ok, false, `set(${String(bad)}) 应该被拒`)
    const putLora = await store.set(bad, { lora: false })
    assert.equal(putLora.ok, false, `set(${String(bad)}, {lora}) 应该被拒`)
  }
  assert.deepEqual(await readdir(dir), [], '被拒的写入不该创建任何文件')
})

test('模型名：去空白、挡 NUL 与超长', async (t) => {
  const { store } = await withStore(t)
  assert.equal(normalizeUnet('  a.safetensors  '), 'a.safetensors')
  assert.equal(normalizeUnet(''), '')
  assert.equal(normalizeUnet('   '), '')
  assert.equal(normalizeUnet('a\0b.safetensors'), '')
  assert.equal(normalizeUnet('x'.repeat(MAX_UNET_CHARS + 1)), '')
  assert.equal(normalizeUnet('x'.repeat(MAX_UNET_CHARS)).length, MAX_UNET_CHARS)

  assert.equal((await store.set('sess-A', 'a\0b.safetensors')).ok, false)
  assert.equal((await store.set('sess-A', 'x'.repeat(MAX_UNET_CHARS + 1))).ok, false)
  assert.equal((await store.set('sess-A', { unet: 'a\0b.safetensors' })).ok, false)
  // 带空白是合法的，存进去的是去掉空白之后的
  assert.deepEqual(await store.set('sess-A', '  padded.safetensors  '), { ok: true, unet: 'padded.safetensors', lora: true })
})

test('lora 只认严格 boolean；形状不对的 patch 被拒且不落盘', async (t) => {
  const { dir, filePath, store } = await withStore(t)
  assert.equal(normalizeLora(true), true)
  assert.equal(normalizeLora(false), false)
  assert.equal(normalizeLora(undefined), undefined)
  assert.equal(normalizeLora('true'), undefined)
  assert.equal(normalizeLora(1), undefined)

  for (const bad of ['true', 1, 0, null, {}]) {
    const got = await store.set('sess-A', { lora: bad })
    assert.equal(got.ok, false, `lora=${JSON.stringify(bad)} 应该被拒`)
    assert.match(got.reason, /lora/)
  }
  assert.deepEqual(await readdir(dir), [], '被拒的写入不该创建任何文件')

  // 一个字段都没有 = 没东西可写
  assert.equal((await store.set('sess-A', {})).ok, false)
  assert.equal((await store.set('sess-A', null)).ok, false)
  assert.equal((await store.set('sess-A', 42)).ok, false)
  assert.deepEqual(await readdir(dir), [])
  // 文件压根没被创建，自然也没有全局键
  assert.equal(await readFile(filePath, 'utf8').then(() => true, () => false), false)
})

test('条数上限：超出按 updatedAt 裁最旧，最近用的留着', async (t) => {
  const { store } = await withStore(t, { maxScopes: 3 })
  await store.set('sess-1', 'one.safetensors')
  await new Promise((resolve) => setTimeout(resolve, 5))
  await store.set('sess-2', 'two.safetensors')
  await new Promise((resolve) => setTimeout(resolve, 5))
  await store.set('sess-3', 'three.safetensors')
  await new Promise((resolve) => setTimeout(resolve, 5))
  // 再摸一下 sess-1：它变成最近用的，应该把 sess-2 挤出去
  await store.set('sess-1', 'one.safetensors')
  await new Promise((resolve) => setTimeout(resolve, 5))
  await store.set('sess-4', 'four.safetensors')

  const sessions = (await store.snapshot()).sessions
  assert.equal(Object.keys(sessions).length, 3)
  assert.equal(sessions['sess-2'], undefined, '最久没动的 sess-2 应该被裁掉')
  assert.deepEqual(sessions['sess-4'], { unet: 'four.safetensors', lora: true })
  assert.deepEqual(sessions['sess-1'], { unet: 'one.safetensors', lora: true })
})

test('并发写串行落盘：文件始终是合法 JSON，且不留 .tmp', async (t) => {
  const { dir, filePath, store } = await withStore(t)
  const writes = []
  for (let i = 0; i < 20; i += 1) {
    writes.push(store.set(`sess-${i}`, `m${i}.safetensors`))
  }
  await Promise.all(writes)

  const text = await readFile(filePath, 'utf8')
  const parsed = JSON.parse(text) // 抛错就说明写坏了
  assert.equal(Object.keys(parsed.sessions).length, 20)
  const leftovers = (await readdir(dir)).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [], '不该留下临时文件')
})

test('同一个会话并发写 unet 与 lora：两个都留下，谁也不吞谁', async (t) => {
  const { store } = await withStore(t)
  await Promise.all([
    store.set('sess-A', 'a.safetensors'),
    store.set('sess-A', { lora: false }),
  ])
  assert.deepEqual(await store.get('sess-A'), { ok: true, unet: 'a.safetensors', lora: false })
})

test('落盘只有会话表，没有任何全局键', async (t) => {
  const { filePath, store } = await withStore(t)
  await store.set('sess-A', 'a.safetensors')
  await store.set('sess-B', { lora: false })
  const onDisk = JSON.parse(await readFile(filePath, 'utf8'))
  assert.deepEqual(Object.keys(onDisk).sort(), ['sessions', 'version'])
  assert.equal('lora' in onDisk, false, '不该有全局 lora')
  assert.equal('unet' in onDisk, false, '不该有全局 unet')
  assert.deepEqual(Object.keys(onDisk.sessions).sort(), ['sess-A', 'sess-B'])
})

test('isValidSessionId 只认字母数字与 _-', () => {
  assert.equal(isValidSessionId('abc-123_X'), true)
  assert.equal(isValidSessionId(''), false)
  assert.equal(isValidSessionId('a.b'), false)
  assert.equal(isValidSessionId('../x'), false)
  assert.equal(isValidSessionId(undefined), false)
})
