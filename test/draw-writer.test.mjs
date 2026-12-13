/**
 * draw-writer.test.mjs —— 绘图控件的乐观写入队列（k134）
 * ============================================================================
 * 症状：绘图模式里点 LoRA 开关 / 切生图模型下拉，要等一个后端往返才变色，
 * 快速连点还会基于同一份旧快照反复 set，最后状态跟手点的对不上。
 *
 * 这里**直接跑 client.js 里的源码**（把 #region draw-writer 那段抠出来求值），
 * 不复制一份实现，免得测试和实现各走各的。钉住的是行为：
 *   · set() 返回时视图已经是新值（点击到视觉反馈不等后端）
 *   · 同一个 key 连点只留最后一个目标值，写入串行、不堆积
 *   · 写失败（抛错 / resolve(false)）回滚到服务端真值并给错误文案，队列不卡死
 *   · 失败后用户再点一次，以新目标为准继续写
 *   · 确认写成的覆盖在下一次快照到达时收口（UI 交回真值，不闪）
 *   · detach 之后不再通知 UI，但已排队的写入照发
 * ============================================================================
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const CLIENT = readFileSync(join(ROOT, 'client.js'), 'utf8')

/** 从 client.js 里抠出 createDrawWriter（region 标记之间），在测试里求值 */
function loadCreateDrawWriter() {
  const begin = CLIENT.indexOf('/* #region draw-writer')
  const end = CLIENT.indexOf('/* #endregion draw-writer */')
  assert.ok(begin > 0 && end > begin, 'client.js 里找不到 draw-writer region 标记')
  const body = CLIENT.slice(begin, end)
  // eslint-disable-next-line no-new-func
  const factory = new Function(`${body}\nreturn createDrawWriter`)
  return factory()
}

const createDrawWriter = loadCreateDrawWriter()

/**
 * 假的 draw 段：模拟 configForms 的 mutate 语义 ——
 * 先 acceptView（服务端值变了）再 resolve；失败时 resolve(false) 或抛错。
 */
function makeForm(initial, options = {}) {
  const server = { unet: initial.unet ?? '', lora: initial.lora === true }
  const calls = []
  let release = null
  const form = {
    server,
    calls,
    /** 让当前在途的写入停下，直到调用返回的函数（模拟慢后端 / 断网） */
    hold() {
      let resume
      const gate = new Promise((resolve) => { resume = resolve })
      release = resume
      form.gate = gate
      return () => { release(); form.gate = null }
    },
    mutate(ops) {
      const op = ops[0]
      const key = op.path[1]
      const value = op.value
      calls.push({ key, value })
      const run = () => {
        if (options.fail) return Promise.resolve(false)
        if (options.throwError) return Promise.reject(new Error(options.throwError))
        server[key] = value
        return Promise.resolve(true)
      }
      if (form.gate) return form.gate.then(run)
      return run()
    },
  }
  return form
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve))

test('set() 立刻回显：返回时视图已是新值，不等后端往返', async () => {
  const form = makeForm({ unet: 'a.safetensors', lora: false })
  const release = form.hold()
  const writer = createDrawWriter({ readServer: () => form.server, write: (k, v) => form.mutate([{ op: 'set', path: ['draw', k], value: v }]) })

  assert.equal(writer.view().lora, false)
  const next = writer.set('lora', true)
  // 后端还卡着，UI 必须已经是新值
  assert.equal(next.lora, true, 'set 返回的视图应是新值')
  assert.equal(writer.view().lora, true, 'writer.view() 应立刻是新值')
  assert.equal(form.server.lora, false, '此时后端还没写')
  assert.equal(form.calls.length, 1, '写入已发出')

  release()
  await flushMicrotasks()
  assert.equal(form.server.lora, true, '后端最终写成')
  assert.equal(writer.view().lora, true)
})

test('快速连点开→关→开：写入串行、不堆积，最终状态与 UI 一致', async () => {
  const form = makeForm({ unet: '', lora: false })
  const release = form.hold()
  const writer = createDrawWriter({ readServer: () => form.server, write: (k, v) => form.mutate([{ op: 'set', path: ['draw', k], value: v }]) })

  // 手速很快：三次点击，每次都基于当前 UI 值取反（跟组件里一样）
  const click = () => writer.set('lora', !writer.view().lora)
  click() // → true
  click() // → false
  click() // → true
  assert.equal(writer.view().lora, true, 'UI 立刻停在最后一次点击的结果')
  assert.equal(form.calls.length, 1, '只发出一个在途请求，其余合并')
  assert.deepEqual(writer.stats().pending, ['lora'], '排队的只剩一个 lora 目标')

  release()
  await flushMicrotasks()
  assert.equal(form.server.lora, true, '后端最终值 = UI 最终值')
  assert.equal(writer.view().lora, true)
  // 合并后的第二次写入带的是最后一次的目标值
  assert.deepEqual(form.calls.map((c) => c.value), [true, true])
  assert.deepEqual(writer.stats().pending, [])
})

test('生图模型连续切换：回显跟手，只有最后一次落盘', async () => {
  const form = makeForm({ unet: '', lora: false })
  const release = form.hold()
  const writer = createDrawWriter({ readServer: () => form.server, write: (k, v) => form.mutate([{ op: 'set', path: ['draw', k], value: v }]) })

  writer.set('unet', 'a.safetensors')
  writer.set('unet', 'b.safetensors')
  writer.set('unet', 'c.safetensors')
  assert.equal(writer.view().unet, 'c.safetensors', '下拉立刻显示最后选的那个')
  assert.equal(form.calls.length, 1)

  release()
  await flushMicrotasks()
  assert.equal(form.server.unet, 'c.safetensors')
  assert.equal(writer.view().unet, 'c.safetensors')
  assert.deepEqual(form.calls.map((c) => c.value), ['a.safetensors', 'c.safetensors'])
})

test('写失败（resolve(false)）回滚到服务端真值，并给错误文案，队列不卡死', async () => {
  const form = makeForm({ unet: 'a.safetensors', lora: false }, { fail: true })
  const writer = createDrawWriter({ readServer: () => form.server, write: (k, v) => form.mutate([{ op: 'set', path: ['draw', k], value: v }]) })

  writer.set('lora', true)
  assert.equal(writer.view().lora, true, '点击瞬间仍然是乐观值')
  await flushMicrotasks()
  assert.equal(writer.view().lora, false, '失败后回滚到服务端真值')
  assert.equal(writer.view().error, 'rejected', '失败要有错误文案')
  assert.equal(writer.view().busy, false, '队列不卡死')

  // 还能继续写（比如后端恢复了）
  form.mutate = () => { form.server.lora = true; return Promise.resolve(true) }
  writer.set('lora', true)
  await flushMicrotasks()
  assert.equal(writer.view().lora, true)
  assert.equal(writer.view().error, '', '成功写入清掉错误')
})

test('写失败（抛错）同样回滚，错误文案带原因', async () => {
  const form = makeForm({ unet: '', lora: true }, { throwError: 'network down' })
  const writer = createDrawWriter({ readServer: () => form.server, write: (k, v) => form.mutate([{ op: 'set', path: ['draw', k], value: v }]) })

  writer.set('lora', false)
  await flushMicrotasks()
  assert.equal(writer.view().lora, true, '回滚到服务端真值 true')
  assert.match(writer.view().error, /network down/)
})

test('失败期间用户又点了一次：以新目标为准继续写，不连累它', async () => {
  let failOnce = true
  const form = makeForm({ unet: '', lora: false })
  const write = (k, v) => {
    form.calls.push({ key: k, value: v })
    if (failOnce) { failOnce = false; return Promise.resolve(false) }
    form.server[k] = v
    return Promise.resolve(true)
  }
  const writer = createDrawWriter({ readServer: () => form.server, write })

  writer.set('lora', true)          // 在途，会失败
  writer.set('lora', false)         // 排队（失败发生时用户已改主意）
  await flushMicrotasks()
  assert.equal(writer.view().lora, false, 'UI 保留用户最新的目标')
  assert.equal(form.server.lora, false, '新目标也写成了')
  assert.equal(writer.view().error, '', '后续成功把错误清掉')
})

test('宿主行为（resolve 前已 acceptView 快照）：确认后立刻收口，值不闪', async () => {
  const form = makeForm({ unet: 'a.safetensors', lora: false })
  const writer = createDrawWriter({ readServer: () => form.server, write: (k, v) => form.mutate([{ op: 'set', path: ['draw', k], value: v }]) })

  writer.set('lora', true)
  await flushMicrotasks()
  assert.equal(writer.view().lora, true, '值仍是新值')
  assert.deepEqual(Object.keys(writer.stats().overrides), [], '服务端已同值 → 立刻收口，不必等下一个快照')
})

test('快照晚到（resolve 后才推快照）：覆盖留着等 sync，不会闪回旧值', async () => {
  const server = { unet: '', lora: false }
  const accepted = { unet: '', lora: false }
  // write 成功但不立刻 acceptView —— 模拟别家实现的时序
  const write = (k, v) => Promise.resolve(true).then(() => { server[k] = v })
  const writer = createDrawWriter({ readServer: () => accepted, write })

  writer.set('lora', true)
  await flushMicrotasks()
  assert.equal(writer.view().lora, true, '快照还没来，UI 保持新值')
  assert.deepEqual(Object.keys(writer.stats().overrides), ['lora'], '覆盖留着')

  accepted.lora = true // 快照到达
  writer.sync()
  assert.equal(writer.view().lora, true, '收口后读真值，值不变')
  assert.deepEqual(Object.keys(writer.stats().overrides), [], '收口完成')
})

test('写入串行：同一时刻只有一个在途请求', async () => {
  const form = makeForm({ unet: '', lora: false })
  const release = form.hold()
  let concurrent = 0
  let peak = 0
  const writer = createDrawWriter({
    readServer: () => form.server,
    write: (k, v) => {
      concurrent += 1
      peak = Math.max(peak, concurrent)
      return form.mutate([{ op: 'set', path: ['draw', k], value: v }]).finally(() => { concurrent -= 1 })
    },
  })

  writer.set('lora', true)
  writer.set('unet', 'b.safetensors')
  writer.set('lora', false)
  release()
  await flushMicrotasks()
  await flushMicrotasks()
  assert.equal(peak, 1, '并发峰值必须是 1')
  assert.equal(form.server.lora, false)
  assert.equal(form.server.unet, 'b.safetensors')
})

test('detach 之后不再通知 UI，但已排队的写入照发', async () => {
  const form = makeForm({ unet: '', lora: false })
  const release = form.hold()
  const seen = []
  const writer = createDrawWriter({
    readServer: () => form.server,
    write: (k, v) => form.mutate([{ op: 'set', path: ['draw', k], value: v }]),
    onChange: (v) => seen.push(v.lora),
  })

  writer.set('lora', true)
  writer.set('unet', 'x.safetensors')
  writer.detach()
  const before = seen.length
  release()
  await flushMicrotasks()
  await flushMicrotasks()
  assert.equal(form.server.lora, true, '卸载后排队/在途的写入仍然发完')
  assert.equal(form.server.unet, 'x.safetensors')
  assert.equal(seen.length, before, 'detach 后不再回调 UI')
})

test('clearError 只清提示，不动已排队的写入', async () => {
  const form = makeForm({ unet: '', lora: false }, { fail: true })
  const writer = createDrawWriter({ readServer: () => form.server, write: (k, v) => form.mutate([{ op: 'set', path: ['draw', k], value: v }]) })

  writer.set('lora', true)
  await flushMicrotasks()
  assert.ok(writer.view().error)
  writer.clearError()
  assert.equal(writer.view().error, '')
  assert.equal(writer.view().lora, false, '回滚后的值不变')
})
