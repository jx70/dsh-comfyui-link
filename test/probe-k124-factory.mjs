/**
 * 真正执行 client.js 的 window.__ModuleLoader__.load({ factory }) 顶层，
 * 抓 `node --check` 抓不到的运行时错误（如模块顶层对常量调用了会抛的表达式）。
 * 只执行 factory 到 return { inject, apply }，不触发任何 UI 副作用。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = fileURLToPath(new URL('../', import.meta.url))
const code = await readFile(join(root, 'client.js'), 'utf8')

let captured = null
const noop = () => {}
const el = { appendChild: noop, setAttribute: noop, style: {}, textContent: '' }
const sandbox = {
  window: {
    __ModuleLoader__: { load: (mod) => { captured = mod } },
    addEventListener: noop,
  },
  document: {
    head: { appendChild: noop },
    createElement: () => ({ ...el }),
    querySelector: () => null,
    getElementById: () => null,
  },
  navigator: { language: 'zh' },
  location: { href: '' },
  setTimeout: noop, clearTimeout: noop,
  setInterval: noop, clearInterval: noop,
  console,
  URL,
  JSON,
  structuredClone,
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(code, sandbox, { filename: 'client.js' })

assert.ok(captured, 'client.js 必须调用 window.__ModuleLoader__.load')
assert.equal(captured.id, 'dsh-comfyui-link')
assert.equal(typeof captured.factory, 'function')

// 用最小 React mock 执行 factory 顶层；任何顶层抛错都会让这里失败。
const React = { createElement: noop, useState: noop, useEffect: noop, useCallback: noop, useRef: noop, useMemo: noop }
const requireMock = (name) => (name === 'react' ? React : {})
const api = captured.factory(requireMock)
assert.ok(Array.isArray(api.inject) && api.inject.includes('slots'), 'factory 应返回 inject 槽位清单')
assert.equal(typeof api.apply, 'function', 'factory 应返回 apply')

// 反向自检：往 factory 顶层注入一个抛错，探针必须能抓到。
// 这保证探针真的执行到了 factory 顶层（这次的根因正是顶层执行时抛错），而不是永远通过。
const broken = code.replace(
  'factory: (require) => {',
  'factory: (require) => { throw new Error("probe-top-level")',
)
assert.notEqual(broken, code, '反向自检：注入目标必须存在')
let threw = false
let m2 = null
try {
  const sandbox2 = { ...sandbox }
  sandbox2.window = { __ModuleLoader__: { load: (m) => { m2 = m } } }
  vm.createContext(sandbox2)
  vm.runInContext(broken, sandbox2, { filename: 'client-broken.js' })
  m2.factory(requireMock)
} catch {
  threw = true
}
assert.ok(threw, '反向自检：factory 顶层抛错必须被探针抓到')
console.log('k124 factory probe: OK')
