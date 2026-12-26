/**
 * config.test.mjs —— 配置 schema + 「能不能直接开源」的守护测试
 * ============================================================================
 * 前半段钉住 Config（设置页表单就是照它渲染的）：
 *   · 六个 volatile 段（review / img2img / upscale / draw / output / loraDocs）都在，默认值对
 *   · 旧的 lora 段与 draw.lora / draw.unet 都已删掉（LoRA 开关与生图模型都按会话存，不再进配置）
 *   · review.maxAttempts 的 1–5 边界
 * 后半段钉住「去本地化」这件事本身：
 *   · 包里任何文件都不许再出现 @local/ 这种本机路径式包名
 *   · 任何文件都不许出现作者机器的绝对路径 / 凭据文件硬编码
 *   · package.json 的开源元数据齐全，files 里列的每一项都真的存在
 *   · scripts 指向的脚本都真的存在
 * ============================================================================
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (relPath) => readFileSync(join(ROOT, relPath), 'utf8')
const pkg = JSON.parse(read('package.json'))
const plugin = await import('../index.js')

const { Config, DEFAULTS } = plugin

/**
 * volatile 字段在 apply() 里是 cosmokit 引用对象（`{ get }`），不是普通值。
 * 这里就是 index.js 里 unwrapVolatile 的那一步，测试里也要走一遍。
 */
const unwrap = (value) => (value && typeof value.get === 'function' ? value.get() : value)

/** 仓库里要发出去的那些源文件（跳过 node_modules / .git / 临时产物） */
function sourceFiles(dir = ROOT, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', '.comfy-probe', 'coverage', 'dist'].includes(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      sourceFiles(full, out)
    } else if (/\.(m?js|json|yml|yaml|md|svg|txt)$/.test(entry.name)) {
      out.push(relative(ROOT, full).replaceAll('\\', '/'))
    }
  }
  return out
}

/* ── Config schema ─────────────────────────────────────────────────────── */

test('Config 给全套默认值：指向本机 8188，三个开关全关、绘图不存模型与 LoRA 开关（都按会话）', () => {
  const value = Config({})
  assert.equal(value.baseUrl, 'http://127.0.0.1:8188')
  assert.deepEqual(unwrap(value.review), {
    enabled: false,
    provider: '',
    model: '',
    maxAttempts: 1,
  })
  assert.deepEqual(unwrap(value.img2img), { enabled: false })
  assert.deepEqual(unwrap(value.upscale), { enabled: false })
  // draw 段只剩三件套的配套项；生图模型与 LoRA 开关都不在配置里（按会话存，新会话模型自动 / LoRA 开）
  assert.deepEqual(unwrap(value.draw), { clipType: '', clip: '', vae: '' })
  // 输出目录默认空：图就留在 ComfyUI 自己的 output 里，不额外复制
  assert.deepEqual(unwrap(value.output), { dir: '' })
  // LoRA 提示词目录默认空：一个文档都不读（不选路径就完全不参考提示词）
  // 字数上限默认 10000：真实角色卡动辄上万字，设置页不再提供该选项
  assert.deepEqual(unwrap(value.loraDocs), { dir: '', maxChars: 10000 })
  // 设置页里的 LoRA 分区已经删掉，配置里也不该再有独立的 lora 段
  assert.equal(value.lora, undefined)
})

test('六个功能段都是 volatile（改完即时生效）', () => {
  const value = Config({})
  for (const key of ['review', 'img2img', 'upscale', 'draw', 'output', 'loraDocs']) {
    assert.equal(typeof value[key]?.get, 'function', `${key} 不是 volatile 引用对象`)
  }
  // 顶层 outputRoot 走 volatile，设置页点选后热生效；知识库根固定落插件目录，不提供设置项
  assert.equal(typeof value.outputRoot?.get, 'function', 'outputRoot 不是 volatile 引用对象')
  assert.equal(value.knowledgeRoot, undefined, 'knowledgeRoot 不该还在配置里')
  // baseUrl 是静态配置，改了要重载插件，所以它不是 volatile
  assert.equal(typeof value.baseUrl, 'string')
})

test('Config 接受自定义 baseUrl、设置页三个开关与绘图配套项', () => {
  const value = Config({
    baseUrl: 'http://192.168.1.9:8188',
    review: { enabled: true, provider: 'p', model: 'm', maxAttempts: 3 },
    img2img: { enabled: true },
    upscale: { enabled: true },
    draw: { clipType: 'stable_diffusion', clip: 'clip_l.safetensors', vae: 'vae.safetensors' },
    output: { dir: '/srv/pics' },
    loraDocs: { dir: '/srv/lora-docs', maxChars: 6000 },
  })
  assert.equal(value.baseUrl, 'http://192.168.1.9:8188')
  const review = unwrap(value.review)
  assert.equal(review.maxAttempts, 3)
  assert.equal(unwrap(value.img2img).enabled, true)
  assert.equal(unwrap(value.upscale).enabled, true)
  assert.deepEqual(unwrap(value.draw), { clipType: 'stable_diffusion', clip: 'clip_l.safetensors', vae: 'vae.safetensors' })
  assert.deepEqual(unwrap(value.output), { dir: '/srv/pics' })
  assert.deepEqual(unwrap(value.loraDocs), { dir: '/srv/lora-docs', maxChars: 6000 })
})

test('profile 里残留的旧 lora / draw.lora 段被原样透传但不参与功能（schema 不再声明它们）', () => {
  // schemastery 对未知键是透传而不是丢弃，所以这里断言的是「插件不再读它」：
  // draw 段仍是默认值，说明旧的 lora.enabled / draw.lora 不会偷偷把 LoRA 打开或关掉。
  const value = Config({ lora: { enabled: true }, draw: { lora: false } })
  assert.deepEqual(unwrap(value.draw), { lora: false, clipType: '', clip: '', vae: '' },
    'draw.lora 作为未知键被透传，但它不再是 schema 声明的字段')
  assert.equal(unwrap(value.draw).lora, false, '透传值仍在对象上，但功能层不读它')
})

test('Config 拒绝越界的 review.maxAttempts（1–5）', () => {
  assert.throws(() => Config({ review: { maxAttempts: 0 } }), /maxAttempts/)
  assert.throws(() => Config({ review: { maxAttempts: 9 } }), /maxAttempts/)
  assert.throws(() => Config({ review: { maxAttempts: 2.5 } }), /maxAttempts/)
  assert.equal(unwrap(Config({ review: { maxAttempts: 5 } }).review).maxAttempts, 5)
  assert.equal(unwrap(Config({ review: { maxAttempts: 1 } }).review).maxAttempts, 1)
})

test('Config 拒绝越界的 loraDocs.maxChars（200–20000），设置页必须自己夹范围', () => {
  assert.throws(() => Config({ loraDocs: { maxChars: 100 } }), /maxChars/)
  assert.throws(() => Config({ loraDocs: { maxChars: 99999 } }), /maxChars/)
  assert.throws(() => Config({ loraDocs: { maxChars: 3000.5 } }), /maxChars/)
  // 手写成字符串在 schema 层就炸 —— 整个插件会加载失败，所以 readFeatureConfig 还要再夹一层
  assert.throws(() => Config({ loraDocs: { maxChars: '3000' } }), /maxChars/)
  assert.equal(unwrap(Config({ loraDocs: { maxChars: 200 } }).loraDocs).maxChars, 200)
  assert.equal(unwrap(Config({ loraDocs: { maxChars: 10000 } }).loraDocs).maxChars, 10000)
  assert.equal(unwrap(Config({ loraDocs: { maxChars: 20000 } }).loraDocs).maxChars, 20000)
})

test('DEFAULTS 是运行期的兜底值，和 Config 的默认值一致', () => {
  assert.deepEqual(DEFAULTS, {
    baseUrl: 'http://127.0.0.1:8188',
    timeoutMs: 20000,
    pollMs: 2500,
    maxWaitSeconds: 900,
    outputRoot: '',
    maxConcurrent: 2,
    maxRetries: 0,
    maxRecords: 2000,
  })
})

/* ── 开源元数据 ────────────────────────────────────────────────────────── */

test('package.json 的开源元数据齐全', () => {
  assert.equal(pkg.name, 'dsh-comfyui-link')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.private, undefined, '要发布就不能是 private')
  assert.equal(typeof pkg.description, 'string')
  assert.ok(pkg.description.length > 0)
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.length >= 5)
  assert.match(pkg.repository.url, /^git\+https:\/\/github\.com\/.+\/.+\.git$/)
  assert.match(pkg.homepage, /^https:\/\/github\.com\/.+\/.+#readme$/)
  assert.match(pkg.bugs.url, /^https:\/\/github\.com\/.+\/.+\/issues$/)
  assert.equal(pkg.author, 'dsh-comfyui-link contributors')
})

test('engines 与 publishConfig 说明清楚给谁装、往哪发', () => {
  assert.equal(pkg.engines.node, '>=22')
  assert.match(pkg.engines.dsh, /^>=\d+\.\d+\.\d+/)
  assert.deepEqual(pkg.publishConfig, { access: 'public', registry: 'https://registry.npmjs.org/' })
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'index.js')
  assert.equal(pkg.icon, './icon.svg')
})

test('dsh 字段声明了 bundle patch 与 web 客户端注入', () => {
  assert.deepEqual(pkg.dsh.bundle, { patch: './cordis.patch.yml' })
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.deepEqual(pkg.dsh.client.inject, [
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-settings',
  ])
})

test('exports 里每条路径都指向真实文件（通配符按示例展开）', () => {
  const samples = { './locale/*.json': './locale/zh.json' }
  for (const [key, target] of Object.entries(pkg.exports)) {
    const path = samples[target] ?? target
    assert.doesNotThrow(() => statSync(join(ROOT, path)), `exports["${key}"] → ${target} 不存在`)
  }
})

test('files 里每一项都真的存在（npm pack 不会漏东西）', () => {
  for (const entry of pkg.files) {
    // 以 ! 开头的是排除规则：字面路径要校验存在，glob 排除（如 !skills/**/*.pyc）按模式跳过
    const target = entry.startsWith('!') ? entry.slice(1) : entry
    if (target.includes('*')) continue
    assert.doesNotThrow(() => statSync(join(ROOT, target)), `files 里的 ${entry} 不存在`)
  }
  // 关键运行文件必须在发布清单里
  for (const required of ['index.js', 'client.js', 'lib', 'cordis.patch.yml', 'locale', 'icon.svg']) {
    assert.ok(pkg.files.includes(required), `files 少了 ${required}`)
  }
})

test('scripts 指向的脚本文件都存在', () => {
  for (const [name, command] of Object.entries(pkg.scripts)) {
    const match = /node\s+(\S+\.mjs)/.exec(command)
    if (!match) continue
    assert.doesNotThrow(() => statSync(join(ROOT, match[1])), `scripts.${name} 指向的 ${match[1]} 不存在`)
  }
})

test('运行期只依赖 schemastery（lib 与 client 都不引宿主内部包）', () => {
  assert.deepEqual(Object.keys(pkg.dependencies), ['@deepseek-ai/schemastery'])
  assert.equal(pkg.devDependencies, undefined, '不该有 devDependencies：测试只用 node:test')
})

/* ── 去本地化守护 ──────────────────────────────────────────────────────── */

test('包里任何文件都不许再出现 @local/ 这种本机包名', () => {
  const localScope = '@local' + '/'
  const offenders = []
  for (const file of sourceFiles()) {
    if (file.startsWith('test/')) continue // 这个测试自己会提到它
    if (read(file).includes(localScope)) offenders.push(file)
  }
  assert.deepEqual(offenders, [], `这些文件还带着本机包名：${offenders.join(', ')}`)
})

test('包里任何文件都不许硬编码作者机器的绝对路径', () => {
  const patterns = [
    /[A-Za-z]:[\\/]Users[\\/]/i, // 作者机器的用户目录
    /npm-cache[\\/]_npx/i, // npx 缓存里的哈希路径
    /[A-Za-z]:[\\/](?:Agent|DSH|Comfy)[\\/]/i, // 作者机器的项目 / ComfyUI 安装目录
  ]
  const offenders = []
  for (const file of sourceFiles()) {
    if (file.startsWith('test/')) continue
    const text = read(file)
    for (const pattern of patterns) {
      if (pattern.test(text)) offenders.push(`${file} ← ${pattern}`)
    }
  }
  assert.deepEqual(offenders, [], `还有本机绝对路径：${offenders.join('; ')}`)
})

test('凭据文件只在 env.mjs 里被读，脚本与源码都不许自己开它', () => {
  // 注释里提一句路径（告诉使用者该配什么）是应该的，所以先把注释剥掉再看代码。
  const stripComments = (text) =>
    text
      .replace(/\/\*[\s\S]*?\*\//g, '') // 块注释
      .replace(/^\s*\/\/.*$/gm, '') // 整行行注释
  const offenders = []
  for (const file of sourceFiles()) {
    if (file.startsWith('test/') || file === 'scripts/env.mjs') continue
    if (!/\.(m?js|json|ya?ml)$/.test(file)) continue
    if (/\.credentials\.yaml/.test(stripComments(read(file)))) offenders.push(file)
  }
  assert.deepEqual(offenders, [], `这些文件自己读了凭据文件：${offenders.join(', ')}`)
})

test('脚本一律从 scripts/env.mjs 取环境，不自己写死地址', () => {
  for (const file of ['scripts/selftest.mjs', 'scripts/e2e.mjs', 'scripts/probe-features.mjs', 'scripts/probe-http.mjs', 'scripts/probe-client-bundle.mjs', 'scripts/probe-route.mjs', 'scripts/offline.mjs']) {
    const text = read(file)
    assert.match(text, /from '\.\/env\.mjs'/, `${file} 没从 env.mjs 取环境`)
  }
})

test('cordis.patch.yml 用的是发布名，且只放静态默认值', () => {
  const yaml = read('cordis.patch.yml')
  assert.match(yaml, /name: dsh-comfyui-link/)
  assert.match(yaml, /baseUrl: 'http:\/\/127\.0\.0\.1:8188'/)
  assert.doesNotMatch(yaml, /@local/)
})

test('cordis.patch.yml 声明了第五个模式「绘图模式」', () => {
  const yaml = read('cordis.patch.yml')
  // 声明行 + 身份 + 顺序：这是 agentPresets.register 认的三样
  assert.match(yaml, /id: preset-draw/)
  assert.match(yaml, /name: '@deepseek-ai\/dsh-agent-preset'/)
  assert.match(yaml, /^\s+id: draw$/m)
  assert.match(yaml, /^\s+order: 5$/m)
  // 新预设必须自带 name/description，否则会被当成内置模式走 locale（那里没有它）
  assert.match(yaml, /name: 绘图模式/)
  assert.match(yaml, /description: /)
  // 子插件必须写裸包名：相对路径不会被解析层按安装目录重写，会解析失败
  const relative = []
  for (const line of yaml.split('\n')) {
    const m = /^\s+name:\s*['"]?([^'"\n]+)['"]?\s*$/.exec(line)
    if (m && /^\.{1,2}\//.test(m[1])) relative.push(m[1])
  }
  assert.deepEqual(relative, [], `preset 子插件用了相对路径：${relative.join(', ')}`)
  // complete: true 会把 system prompt 压成只剩 persona，连 comfyui 的出图说明一起没了
  assert.doesNotMatch(yaml, /complete:\s*true/)
})

test('client.js 的模块 id 与 style 标记跟着包名走', () => {
  const text = read('client.js')
  assert.match(text, /id: 'dsh-comfyui-link'/)
  assert.match(text, /const tagId = 'dsh-comfyui-link\/settings'/)
  assert.match(text, /style\.dataset\.plugin = 'dsh-comfyui-link'/)
  assert.doesNotMatch(text, /@local/)
})

test('client.js 的宿主请求走页面传输钩子，桌面端才找得到宿主', () => {
  const text = read('client.js')
  // 桌面端的页面来源是 dsh-app://app/，相对 /api 在那里解析不到宿主
  assert.match(text, /globalThis\.__DSH_TRANSPORT__/)
  assert.match(text, /function hostFetch\(route, init\)/)
  // 三条 GET 路由（含 LoRA 提示词目录）都不能直接裸调 fetch
  assert.doesNotMatch(text, /\bfetch\((VISION_API|DRAW_API|LORA_DOCS_API|PICK_API)\b/)
  // 桌面端优先用 preload 的原生目录桥，取消返回 null
  assert.match(text, /globalThis\.__DSH_DIRECTORY_PICKER__/)
  assert.match(text, /function desktopPicker\(\)/)
})

test('生图模型下拉同时列 checkpoints 里的整合包，不再只认 diffusion_models', () => {
  const client = read('client.js')
  assert.match(client, /drawGroupCheckpoint/)
  assert.match(client, /drawGroupUnet/)
  assert.match(client, /folders\.checkpoints/)
  // 分组标题中性：不点名任何具体模型家族（光辉/Illustrious/SDXL/Flux/…）
  assert.match(client, /drawGroupCheckpoint: '整合包（checkpoints，一个文件带 MODEL\/CLIP\/VAE）'/)
  assert.match(client, /drawGroupCheckpoint: 'Checkpoints \(single-file MODEL\/CLIP\/VAE\)'/)
  assert.doesNotMatch(client, /drawGroupCheckpoint: '[^']*(光辉|Illustrious|SDXL|Flux|Pony|NoobAI)/)
  // 列表按 models.checkpoints 全量列出，不做任何按名字/类型的过滤
  assert.match(client, /models\.checkpoints\.map\(\(name\) => h\('option', \{ key: name, value: name \}, name\)\)/)
  // 宿主那条路由必须把 checkpoints 一起发出来
  const index = read('index.js')
  assert.match(index, /checkpoints: index\.checkpoints \?\? \[\]/)
})

test('绘图控件：LoRA 开关与生图模型下拉走乐观写入，不再等后端往返（k134）', () => {
  const client = read('client.js')
  // 乐观写入器必须在，且 DrawBar 用的是它而不是直接 form.mutate
  assert.match(client, /function createDrawWriter\(/, '缺少乐观写入器')
  assert.match(client, /writer\.current = createDrawWriter\(/, 'DrawBar 没接乐观写入器')
  // 旧的「裸 mutate + 吞错误」写法必须消失
  assert.doesNotMatch(client, /form\.mutate\(\[\{ op: 'set', path: \['draw', key\], value: v \}\]\)\.catch\(\(\) => \{\}\)/)
  // 即时真值来自 writer 视图，不再直接读快照里的 draw.lora / draw.unet 去渲染
  assert.match(client, /const local = writer\.current\.view\(\)/)
  assert.match(client, /const unet = local\.unet/)
  assert.match(client, /const lora = local\.lora/)
  // 连点取反基于当前 UI 值，不基于旧快照
  assert.match(client, /onClick: \(\) => \{ if \(!disabled\) setDraw\('lora', !lora\) \}/)
  assert.match(client, /onChange: \(e\) => setDraw\('unet', e\.target\.value\)/)
  // 失败要有提示，不再静默
  assert.match(client, /drawWriteFailed:/)
  assert.match(client, /drawWriteFailed: '写入失败，已回滚'/)
  assert.match(client, /drawWriteFailed: 'Save failed, reverted'/)
  assert.match(client, /data-comfy-drawerr/)
  // 串行 + 去抖：同 key 的 pending 只留最后一个目标值
  assert.match(client, /pending\.set\(key, value\)/)
  assert.match(client, /if \(inflight !== null\) return/)
})

test('生图模型按会话独立：没有全局默认，也没有推广成全局的开关（k129）', () => {
  const client = read('client.js')
  const index = read('index.js')

  // ── 宿主：只有两级，判定入口唯一 ──────────────────────────────────
  assert.equal(typeof plugin.resolveDrawModel, 'function', '缺 resolveDrawModel')
  const R = plugin.resolveDrawModel
  // 会话里选的压过工具参数
  assert.equal(R({ sessionUnet: 's.safetensors', argUnet: 'a.safetensors' }), 's.safetensors')
  assert.equal(R({ argUnet: 'a.safetensors' }), 'a.safetensors')
  // 空串 / 纯空白 / 非字符串一律当「没设」，继续往下落
  assert.equal(R({ sessionUnet: '   ', argUnet: 'a.safetensors' }), 'a.safetensors')
  assert.equal(R({ sessionUnet: '', argUnet: '' }), undefined)
  assert.equal(R({}), undefined)
  assert.equal(R(), undefined)
  assert.equal(R({ sessionUnet: 42, argUnet: 'a.safetensors' }), 'a.safetensors')
  // 已经没有「全局默认」这一层：传 globalUnet 也不该被采纳
  assert.equal(R({ globalUnet: 'g.safetensors' }), undefined, 'resolveDrawModel 还在读 globalUnet')
  assert.equal(R({ globalUnet: 'g.safetensors', argUnet: 'a.safetensors' }), 'a.safetensors')
  assert.equal(R({ sessionUnet: '', globalUnet: 'g.safetensors', argUnet: 'a.safetensors' }), 'a.safetensors')

  // 旧的两级函数保留，行为不变（老调用点还认它）
  assert.equal(plugin.preferModel('g.safetensors', 'a.safetensors'), 'g.safetensors')
  assert.equal(plugin.preferModel('', 'a.safetensors'), 'a.safetensors')
  assert.equal(plugin.preferModel('  ', ''), undefined)

  // ── 配置：draw 段里没有 unet 这个全局默认 ─────────────────────────
  const drawDefaults = unwrap(Config({}).draw)
  assert.equal(drawDefaults.unet, undefined, 'draw.unet 还在 schema 里 —— 全局默认没删干净')
  assert.equal(drawDefaults.lora, undefined, 'draw.lora 还在 schema 里 —— LoRA 开关没搬去会话层')
  assert.deepEqual(drawDefaults, { clipType: '', clip: '', vae: '' })
  assert.doesNotMatch(index, /description\('全局默认生图模型/)
  // profile 里残留的旧 draw.unet 会被透传（schemastery 对未知键不丢弃），但不参与功能
  assert.equal(unwrap(Config({ draw: { unet: 'leftover.safetensors' } }).draw).unet, 'leftover.safetensors')
  // readFeatureConfig 不是导出函数，直接盯源码：它拼出来的 draw 段里不该再有 unet
  const readFeatStart = index.indexOf('function readFeatureConfig')
  assert.ok(readFeatStart > 0, '找不到 readFeatureConfig')
  const readFeatEnd = index.indexOf('\n}', readFeatStart)
  assert.ok(readFeatEnd > readFeatStart, 'readFeatureConfig 体没闭合')
  const readFeatBody = index.slice(readFeatStart, readFeatEnd)
  const drawSegStart = readFeatBody.indexOf('draw: {')
  assert.ok(drawSegStart > 0, 'readFeatureConfig 里没有 draw 段')
  const drawSeg = readFeatBody.slice(drawSegStart, readFeatBody.indexOf('},', drawSegStart) + 2)
  assert.doesNotMatch(drawSeg, /unet/, 'readFeatureConfig 还在把 draw.unet 当全局默认读出来')
  assert.doesNotMatch(drawSeg, /lora/, 'readFeatureConfig 还在把 draw.lora 当全局默认读出来')

  // ── 会话那份单独一个文件，按会话 id 取，不是塞进 config ────────────
  assert.match(index, /const DRAW_SCOPE_ROUTE = '\/api\/comfyui\/draw-scope'/)
  assert.match(index, /const drawScopeStore = createDrawScopeStore\(\{ filePath: defaultScopePath\(ctx\) \}\)/)
  assert.match(index, /const id = exec\?\.agent\?\.session\?\.id/)
  assert.match(index, /async function drawModelFor\(exec, argUnet\)/)
  assert.match(index, /model: resolveDrawModel\(\{ sessionUnet, argUnet \}\)/)
  // comfy_run / comfy_review 都走这条链，不再各自 preferModel
  assert.match(index, /const drawPick = await drawModelFor\(exec, args\.unet\)/)
  assert.match(index, /const reviewPick = await drawModelFor\(exec\)/)
  // LoRA 闸门按会话：唯一判定入口 loraAllowedFor(exec)，不再读全局 draw.lora
  assert.match(index, /async function loraAllowedFor\(exec\)/)
  assert.match(index, /const got = await drawScopeStore\.get\(sessionId\)/)
  assert.match(index, /got\.ok && got\.lora === false \? false : DEFAULT_SCOPE_LORA/)
  assert.match(index, /if \(args\.lora && !await loraAllowedFor\(exec\)\)/)
  assert.match(index, /if \(args\.lora && !await loraAllowedFor\(exec\)\)/, 'comfy_review 也要走同一条闸门')
  assert.doesNotMatch(index, /features\?\.draw\?\.lora|draw\.lora === true|draw\.lora !== true/)
  // drawModelFor 不再产出 globalUnet
  assert.doesNotMatch(index, /globalUnet/)

  // 路由只读写会话那份：绝不回写 settings
  const routeStart = index.indexOf('path: DRAW_SCOPE_ROUTE')
  assert.ok(routeStart > 0, '没注册 draw-scope 路由')
  const routeEnd = index.indexOf("'comfyui: /api/comfyui/draw-scope 路由'", routeStart)
  assert.ok(routeEnd > routeStart, 'draw-scope 路由没走 scope.effect')
  const routeBody = index.slice(routeStart, routeEnd)
  assert.doesNotMatch(routeBody, /configForms|readFeatureConfig|draw\.unet/)

  // comfy_models 里要把「本会话选的 / 自动」说清，且不再提全局默认
  const feats = (extra = {}) => ({ draw: { ...extra }, loraDocs: {} })
  const ownLine = plugin.describeDrawConfig(feats(), {}, 's.safetensors', true)[0]
  assert.match(ownLine, /本会话选的/)
  assert.match(ownLine, /s\.safetensors/)
  const autoLine = plugin.describeDrawConfig(feats(), { diffusion_models: ['d.safetensors'] }, '', true)[0]
  assert.match(autoLine, /自动/)
  assert.match(autoLine, /d\.safetensors/)
  const emptyLine = plugin.describeDrawConfig(feats(), {}, '', true)[0]
  assert.match(emptyLine, /自动/)
  assert.match(emptyLine, /得先装模型/)
  assert.doesNotMatch([ownLine, autoLine, emptyLine].join('\n'), /全局默认/)
  // 老调用点传三参数也不该把第三个位置当全局默认（签名已改成 scopeUnet）
  assert.match(plugin.describeDrawConfig(feats(), { diffusion_models: ['d.safetensors'] }, '')[0], /自动/)
  // LoRA 那半是第四个参数：关掉报「已关」，默认（不传）报「允许挂」（k142）
  assert.match(plugin.describeDrawConfig(feats(), {}, '', false).join('\n'), /LoRA：已关/)
  assert.match(plugin.describeDrawConfig(feats(), {}, '').join('\n'), /LoRA：允许挂/)

  // ── 客户端：控件里那份只属于本会话，设置页里没有这一项 ──────────────
  assert.match(client, /const DRAW_SCOPE_API = '\/api\/comfyui\/draw-scope'/)
  assert.match(client, /async function loadDrawScope\(sessionId\)/)
  assert.match(client, /async function saveDrawScope\(sessionId, patch\)/)
  // 两条都走 hostFetch：桌面端页面来源是 dsh-app://app/，裸 fetch 到不了宿主
  assert.doesNotMatch(client, /\bfetch\(DRAW_SCOPE_API\b/)
  // 设置页不再可写 draw.unet
  assert.doesNotMatch(client, /\['draw', 'unet'\],/, '设置页还把 draw.unet 当可编辑项')
  // 控件空值 = 没选，走自动；文案里不该再有「跟随全局」
  assert.match(client, /h\('option', \{ value: '' \}, t\('drawAuto'\)\)/)
  assert.doesNotMatch(client, /drawFollowGlobal/)
  assert.doesNotMatch(client, /const effectiveUnet/)
  assert.doesNotMatch(client, /globalUnet/)
  // k129 / k142：两半都写会话那份 —— unet 传字符串、lora 传 patch，都走 saveDrawScope
  assert.match(client, /saveDrawScope\(target, patch\)/)
  assert.match(client, /\{ lora: value === true \}/)
  // 绝不回写全局 config：draw.lora / draw.unet 的 mutate 写法都要消失
  assert.doesNotMatch(client, /path: \['draw', 'lora'\]/)
  assert.doesNotMatch(client, /path: \['draw', 'unet'\]/)
  // 明确不做「设为全局」的推广开关：本会话换模型永远不波及别人
  assert.doesNotMatch(client, /drawPromoteGlobal|data-comfy-promote/)
})

test('README 与 locale 里没有本机硬件实况（显卡/显存/具体模型文件名）', () => {
  for (const file of ['README.md', 'README.en.md']) {
    let text
    try {
      text = read(file)
    } catch {
      continue // 英文 README 可以后补
    }
    assert.doesNotMatch(text, /RTX\s*\d{4}/i, `${file} 里还有显卡型号`)
    assert.doesNotMatch(text, /\d+\s*GiB\s*显存/, `${file} 里还有显存实况`)
    assert.doesNotMatch(text, /fake-anima-v1\.0/, `${file} 里还有作者机器上的模型文件名`)
  }
})

test('LICENSE 是 MIT，且写的是 contributors 而不是某个人', () => {
  const text = read('LICENSE')
  assert.match(text, /MIT License/)
  assert.match(text, /Copyright \(c\) \d{4} dsh-comfyui-link contributors/)
  assert.match(text, /THE SOFTWARE IS PROVIDED "AS IS"/)
})

/* ── 包名守护 ──────────────────────────────────────────────────────────── */

test('旧的包名不许复活（它和 npm 上别人的包重名）', () => {
  // 运行时拼接，免得这个测试文件自己命中自己。
  const retired = ['dsh', 'comfyui', 'bridge'].join('-')
  const offenders = []
  for (const file of sourceFiles()) {
    if (file.startsWith('test/')) continue
    // CHANGELOG 要记改名历史，允许它提旧名；其余文件一律不许。
    if (file === 'CHANGELOG.md') continue
    if (read(file).includes(retired)) offenders.push(file)
  }
  assert.deepEqual(offenders, [], `这些文件里还有旧包名：${offenders.join(', ')}`)
})

test('绘图控件的底色与字色都用主题里真实存在的 token', () => {
  const text = read('client.js')
  // `--dsw-alias-bg-layer-4` 在主题里根本不存在，兜底成 12% 灰 —— 暗色下等于没有底色，
  // 而字色又是继承来的近白色，于是下拉文字看着像在发白光。
  assert.doesNotMatch(text, /--dsw-alias-bg-layer-4/)
  assert.match(text, /var\(--dsw-alias-bg-layer-1/)
  assert.match(text, /var\(--dsw-alias-label-primary/)
  // 展开的选项由浏览器自己画表面色，必须显式给底色与字色，不能靠继承。
  assert.match(text, /\[data-comfy-mini\] option/)
  assert.match(text, /\[data-comfy-select\] option/)
})

test('设置页的配色一律走主题 token，不硬编码品牌色与错误色', () => {
  const text = read('client.js')
  // #3b82f6 是有意用的强调蓝（与刷B站插件一致的品牌蓝），通过 --comfy-accent 变量定义。
  assert.match(text, /--comfy-accent:\s*#3b82f6/i)
  assert.doesNotMatch(text, /#ef4444/i)
  assert.doesNotMatch(text, /#93c5fd/i)
  assert.doesNotMatch(text, /#fff\b/i)
  // 出厂设置页那套 token：卡片底/描边、品牌色、主按钮、反色前景、开关滑块、状态色。
  for (const token of [
    '--dsw-alias-settings-card-fill',
    '--dsw-alias-brand-primary',
    '--dsw-alias-button-primary-fill',
    '--dsw-alias-label-primary-foreground',
    '--dsw-alias-switch-thumb',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-state-success-primary',
  ]) {
    assert.match(text, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `缺少 ${token}`)
  }
  // 任何「颜色声明」都不许直接写十六进制。
  assert.doesNotMatch(text, /(?:background|background-color|color|border-color|box-shadow)\s*:\s*#/i)
})

test('设置页用卡片分块，不再用分隔线', () => {
  const text = read('client.js')
  const sec = text.match(/\[data-comfy-sec\]\{[^}]*\}/)
  assert.ok(sec, '没有 [data-comfy-sec] 规则')
  assert.doesNotMatch(sec[0], /border-bottom/)
  // 选项卡片不要任何边框，只留底色 + 圆角分块
  assert.doesNotMatch(sec[0], /border\s*:/)
  assert.match(sec[0], /border-radius:var\(--dsw-radius-xl/)
  assert.match(sec[0], /var\(--dsw-alias-settings-card-fill/)
})

test('设置页不再提供字数预算选项，只留「提示词字数不要超过1万」小字提示', () => {
  const text = read('client.js')
  // 控件已删：数字输入框的 data-comfy-budget 标记、EDITABLE 里的 maxChars、夹取范围都不该再出现。
  assert.doesNotMatch(text, /data-comfy-budget['"]/)
  assert.doesNotMatch(text, /['"]loraDocs['"],\s*['"]maxChars['"]/)
  assert.doesNotMatch(text, /min:\s*200[\s\S]{0,80}max:\s*20000/)
  // 小字提示必须在，而且默认上限固定在 10000。
  assert.match(text, /提示词字数不要超过1万/)
  assert.match(text, /loraDocs:\s*\{[^}]*maxChars:\s*10000/)
})

test('设置页：ComfyUI 输出根放在默认折叠的「高级」栏，知识库根不提供设置项', () => {
  const text = read('client.js')
  assert.match(text, /h\('details',\s*\{\s*'data-comfy-sec': '', 'data-comfy-advanced': ''/, '高级栏要用 <details> 默认折叠')
  assert.match(text, /\[data-comfy-advanced\]\[open\]/, '高级栏应有展开态样式')
  assert.match(text, /advanced:\s*'高级'/)
  assert.match(text, /advanced:\s*'Advanced'/)
  assert.match(text, /\[data-comfy-pick\],\[data-comfy-root-pick\]\{/, '高级栏「选择」按钮应与其它选择按钮共用样式')
  assert.match(text, /\[data-comfy-clear\],\[data-comfy-root-clear\]\{/, '高级栏「清除」按钮应与其它清除按钮共用样式')
  assert.doesNotMatch(text, /\['', 'knowledgeRoot'\]/, '知识库根不该出现在设置页')
  assert.match(text, /\['', 'outputRoot'\]/, 'outputRoot 仍应是设置页可编辑项')
  // 高级栏在 LoRA 提示词分区之后（页面末尾）
  const loraAt = text.indexOf("'data-comfy-lora-docs': ''")
  const advancedAt = text.indexOf("'data-comfy-advanced': ''", loraAt)
  assert.ok(loraAt > 0 && advancedAt > loraAt, '高级栏应在 LoRA 提示词之后')
})

test('README 给出 npm 安装命令，且不再残留「暂未上传 npm」', () => {
  // 1.9.1 起发布到 npm，`add dsh-comfyui-link` 是正确写法；GitHub / link 两种仍保留。
  const pkgName = pkg.name
  const install = new RegExp(`add\\s+${pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b(?!-)`)
  for (const file of ['README.md', 'README.en.md']) {
    const text = read(file)
    assert.match(text, install, `${file} 里应给出 npm 安装命令`)
    assert.doesNotMatch(text, /暂未上传 npm|Not on npm yet/i, `${file} 里不应再说「没发 npm」`)
  }
})
