/**
 * graph.test.mjs —— lib/comfy.mjs 里那些纯函数的单测
 * ============================================================================
 * 这些函数不碰网络，所以 `npm test` 不需要 ComfyUI、不需要 DSH。
 * 覆盖的重点是踩过的坑：
 *   · 连线必须写字符串节点 id（数字会让 ComfyUI 抛 KeyError）
 *   · normalizeGraph 要认得出「界面版工作流」并给出能照做的报错
 *   · LoRA 要把 model/clip 的连线从 1/2 改接到 10
 * ============================================================================
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ComfyError, MODEL_FOLDERS, buildImg2Img, buildTxt2Img, buildUpscale,
  collectImages, createClient, humanDuration, inferModelFamily, injectPrompt, normalizeGraph,
  NO_FALLBACK_NOTE, pickCompatible, resolveModels, rewritePrompt, summarizeGraph,
} from '../lib/comfy.mjs'
import { preferModel } from '../index.js'

// PHASE 9：buildTxt2Img 不再给 clipType 兜底 stable_diffusion，
// 所以测试自己造的三件套场景必须显式给出 CLIPLoader.type。
const MODELS = { unet: 'unet.safetensors', clip: 'clip.safetensors', vae: 'vae.safetensors', clipType: 'stable_diffusion' }

/** 收集一张图里所有连线（形如 ["节点id", 序号] 的二元组） */
function links(graph) {
  const out = []
  for (const [id, node] of Object.entries(graph)) {
    for (const [key, value] of Object.entries(node.inputs ?? {})) {
      if (Array.isArray(value) && value.length === 2 && typeof value[1] === 'number') {
        out.push({ from: id, key, to: value[0], slot: value[1] })
      }
    }
  }
  return out
}

test('MODEL_FOLDERS 是文档里承诺的那五个文件夹', () => {
  assert.deepEqual(MODEL_FOLDERS, ['diffusion_models', 'text_encoders', 'vae', 'checkpoints', 'loras'])
})

test('buildTxt2Img 产出 9 个节点，默认 1024×1024 / 30 步 / cfg 4.9', () => {
  const graph = buildTxt2Img({ ...MODELS, prompt: 'a cat', negative: 'blurry' })
  assert.equal(Object.keys(graph).length, 9)
  assert.equal(graph[1].class_type, 'UNETLoader')
  assert.equal(graph[1].inputs.unet_name, 'unet.safetensors')
  assert.equal(graph[2].inputs.clip_name, 'clip.safetensors')
  assert.equal(graph[3].inputs.vae_name, 'vae.safetensors')
  assert.equal(graph[6].inputs.width, 1024)
  assert.equal(graph[6].inputs.height, 1024)
  assert.equal(graph[6].inputs.batch_size, 1)
  assert.equal(graph[7].inputs.steps, 30)
  assert.equal(graph[7].inputs.cfg, 4.9)
  assert.equal(graph[7].inputs.sampler_name, 'euler')
  assert.equal(graph[7].inputs.scheduler, 'simple')
  assert.equal(graph[7].inputs.denoise, 1)
  assert.equal(graph[4].inputs.text, 'a cat')
  assert.equal(graph[5].inputs.text, 'blurry')
  assert.equal(graph[9].class_type, 'SaveImage')
})

test('buildTxt2Img 的所有连线都用字符串节点 id', () => {
  const graph = buildTxt2Img({ ...MODELS, prompt: 'p', negative: 'n' })
  const all = links(graph)
  assert.ok(all.length > 0, '应该有连线')
  for (const link of all) {
    assert.equal(typeof link.to, 'string', `${link.from}.${link.key} 的节点 id 必须是字符串`)
  }
  // 关键几条：采样器吃模型/正负/潜空间，解码吃采样器 + vae，存图吃解码
  assert.deepEqual(graph[7].inputs.model, ['1', 0])
  assert.deepEqual(graph[7].inputs.positive, ['4', 0])
  assert.deepEqual(graph[7].inputs.negative, ['5', 0])
  assert.deepEqual(graph[7].inputs.latent_image, ['6', 0])
  assert.deepEqual(graph[8].inputs.samples, ['7', 0])
  assert.deepEqual(graph[8].inputs.vae, ['3', 0])
  assert.deepEqual(graph[9].inputs.images, ['8', 0])
})

test('buildTxt2Img 挂 LoRA 时插节点 10 并把 model/clip 改接到它', () => {
  const graph = buildTxt2Img({ ...MODELS, prompt: 'p', negative: 'n', lora: 'style.safetensors', loraStrength: 0.7 })
  assert.equal(graph[10].class_type, 'LoraLoader')
  assert.deepEqual(graph[10].inputs, {
    model: ['1', 0],
    clip: ['2', 0],
    lora_name: 'style.safetensors',
    strength_model: 0.7,
    strength_clip: 0.7,
  })
  // 正负提示词的 clip 改从 LoRA 的第 1 个输出取，采样器的 model 从第 0 个取
  assert.deepEqual(graph[4].inputs.clip, ['10', 1])
  assert.deepEqual(graph[5].inputs.clip, ['10', 1])
  assert.deepEqual(graph[7].inputs.model, ['10', 0])
})

test('buildTxt2Img 不给 lora 时没有节点 10', () => {
  const graph = buildTxt2Img({ ...MODELS, prompt: 'p', negative: 'n' })
  assert.equal(graph[10], undefined)
})

test('buildImg2Img 有 10 个节点，denoise 可调且不传时默认 0.6', () => {
  const graph = buildImg2Img({ ...MODELS, imageName: 'src.png', prompt: 'p', negative: 'n' })
  assert.equal(Object.keys(graph).length, 10)
  assert.equal(graph[6].class_type, 'LoadImage')
  assert.equal(graph[6].inputs.image, 'src.png')
  assert.equal(graph[7].class_type, 'VAEEncode')
  assert.deepEqual(graph[7].inputs.pixels, ['6', 0])
  assert.equal(graph[8].class_type, 'KSampler')
  assert.equal(graph[8].inputs.denoise, 0.6)
  assert.deepEqual(graph[8].inputs.latent_image, ['7', 0])

  const custom = buildImg2Img({ ...MODELS, imageName: 'src.png', prompt: 'p', negative: 'n', denoise: 0.35 })
  assert.equal(custom[8].inputs.denoise, 0.35)
})

test('buildImg2Img 少了 imageName 会抛 ComfyError(GRAPH)', () => {
  assert.throws(
    () => buildImg2Img({ ...MODELS, prompt: 'p', negative: 'n' }),
    (error) => error instanceof ComfyError && error.code === 'GRAPH' && /imageName/.test(error.message),
  )
})

test('buildUpscale 用 ImageScale 做算法放大，默认 lanczos', () => {
  const graph = buildUpscale({ imageName: 'src.png', width: 2048, height: 1024 })
  assert.equal(Object.keys(graph).length, 3)
  assert.equal(graph[1].class_type, 'LoadImage')
  assert.equal(graph[2].class_type, 'ImageScale')
  assert.deepEqual(graph[2].inputs, {
    image: ['1', 0],
    upscale_method: 'lanczos',
    width: 2048,
    height: 1024,
    crop: 'disabled',
  })
  assert.deepEqual(graph[3].inputs.images, ['2', 0])
})

test('buildUpscale 拒绝缺 imageName 或非正整数尺寸', () => {
  assert.throws(() => buildUpscale({ width: 10, height: 10 }), ComfyError)
  assert.throws(() => buildUpscale({ imageName: 'a.png', width: 0, height: 10 }), ComfyError)
  assert.throws(() => buildUpscale({ imageName: 'a.png', width: 10, height: 1.5 }), ComfyError)
})

test('normalizeGraph 复制一份，不改调用方的对象', () => {
  const source = { 1: { class_type: 'UNETLoader', inputs: { unet_name: 'u' } } }
  const out = normalizeGraph(source)
  out[1].inputs.unet_name = 'changed'
  assert.equal(source[1].inputs.unet_name, 'u')
  assert.notEqual(out[1], source[1])
  assert.notEqual(out[1].inputs, source[1].inputs)
})

test('normalizeGraph 认得出「界面版工作流」并说清怎么改', () => {
  assert.throws(
    () => normalizeGraph({ nodes: [], links: [] }),
    (error) => error instanceof ComfyError && error.code === 'GRAPH' && /API/.test(error.message),
  )
})

test('normalizeGraph 拒绝外层再包一层 prompt / 空图 / 坏节点', () => {
  assert.throws(() => normalizeGraph({ prompt: {} }), /prompt/)
  assert.throws(() => normalizeGraph({}), /空/)
  assert.throws(() => normalizeGraph({ 1: null }), /不是节点对象/)
  assert.throws(() => normalizeGraph({ 1: { inputs: {} } }), /class_type/)
  assert.throws(() => normalizeGraph({ 1: { class_type: 'X', inputs: [] } }), /inputs/)
  assert.throws(() => normalizeGraph([]), /对象/)
})

test('summarizeGraph 给出节点数与按类计数', () => {
  const graph = normalizeGraph(buildTxt2Img({ ...MODELS, prompt: 'p', negative: 'n' }))
  const summary = summarizeGraph(graph)
  assert.equal(summary.count, 9)
  assert.equal(summary.byClass.CLIPTextEncode, 2)
  assert.equal(summary.byClass.KSampler, 1)
  assert.equal(summary.nodes.length, 9)
})

test('injectPrompt 不点名时写进第一个 CLIPTextEncode', () => {
  const graph = normalizeGraph(buildTxt2Img({ ...MODELS, prompt: 'old', negative: 'n' }))
  assert.equal(injectPrompt(graph, 'new'), '4')
  assert.equal(graph[4].inputs.text, 'new')
  assert.equal(graph[5].inputs.text, 'n', '负面提示词不该被动到')
})

test('injectPrompt 点名时写进指定节点，节点不存在会报出有哪些', () => {
  const graph = normalizeGraph(buildTxt2Img({ ...MODELS, prompt: 'old', negative: 'n' }))
  assert.equal(injectPrompt(graph, 'neg', '5'), '5')
  assert.equal(graph[5].inputs.text, 'neg')
  assert.throws(
    () => injectPrompt(graph, 'x', '99'),
    (error) => error instanceof ComfyError && /99/.test(error.message) && /1, 2, 3/.test(error.message),
  )
})

test('injectPrompt 空文本直接返回 null，图里没有 CLIPTextEncode 也返回 null', () => {
  const graph = normalizeGraph({ 1: { class_type: 'VAELoader', inputs: {} } })
  assert.equal(injectPrompt(graph, ''), null)
  assert.equal(injectPrompt(graph, 'text'), null)
})

test('collectImages 摊平历史记录里的输出图', () => {
  const entry = {
    outputs: {
      9: { images: [{ filename: 'a.png', subfolder: 'dsh', type: 'output' }] },
      12: { images: [{ filename: 'b.png' }], other: 'ignored' },
    },
  }
  const images = collectImages(entry)
  assert.equal(images.length, 2)
  assert.deepEqual(images[0], { nodeId: '9', filename: 'a.png', subfolder: 'dsh', type: 'output' })
  assert.deepEqual(images[1], { nodeId: '12', filename: 'b.png', subfolder: '', type: 'output' })
  assert.deepEqual(collectImages(undefined), [])
})

test('resolveModels 不点名时：认不出架构就留空依赖，不再兜底 stable_diffusion', () => {
  const index = { diffusion_models: ['d1', 'd2'], text_encoders: ['t1'], vae: ['v1'] }
  // PHASE 9 行为变更：d1 认不出系列 → family unknown，
  // 旧行为是 clipType/stablediffusion + 文件夹第一个编码器/VAE，
  // 现在一律留空并给出一条说明为什么留空的 warning。
  // PHASE 11 目标三：整个文件夹没有可推断配套的模型时，退回第一个属于显式
  // fallback（不制造全局阻断），并追加一条 fallback warning —— 所以现在是 2 条。
  const got = resolveModels(index)
  assert.equal(got.unet, 'd1')
  assert.equal(got.clip, '', '认不出架构时不许拿文件夹第一个编码器冒充配套')
  assert.equal(got.vae, '', '认不出架构时不许拿文件夹第一个 VAE 冒充配套')
  assert.notEqual(got.clipType, 'stable_diffusion', '不许静默回退 stable_diffusion')
  assert.equal(got.clipType, '')
  assert.equal(got.family, 'unknown')
  assert.equal(got.warnings.length, 2)
  assert.match(got.warnings[0], /没确定.*CLIPLoader\.type/)
  assert.match(got.warnings[0], /没有拿 stable_diffusion 之类的默认值硬套/)
  assert.match(got.warnings[1], /fallback/)
  assert.match(got.warnings[1], /没有任何架构识别结果能证明它是最佳选择/)
})

test('resolveModels 不点名时：优先挑架构可识别、配套可推断的模型', () => {
  const index = {
    diffusion_models: ['anima-base-v1.0.safetensors', 'Illustrious-XL-v2.0.safetensors'],
    text_encoders: ['clip_l.safetensors', 't5xxl.safetensors'],
    vae: ['sdxl_vae.safetensors'],
  }
  const got = resolveModels(index)
  assert.equal(got.unet, 'Illustrious-XL-v2.0.safetensors', '跳过无搭配规则的 anima，选能推断配套的 SDXL')
  assert.equal(got.family, 'sdxl')
  assert.equal(got.clipType, 'sdxl')
  assert.ok(got.warnings.some((w) => /跳过了「anima-base-v1\.0\.safetensors」/.test(w)))

  // 整个文件夹都没有可推断配套的模型 → 仍退回第一个，但依赖留空，不制造全局阻断
  const onlyOpaque = resolveModels({ diffusion_models: ['anima-base-v1.0.safetensors'], text_encoders: ['e4e.safetensors'], vae: ['v.safetensors'] })
  assert.equal(onlyOpaque.unet, 'anima-base-v1.0.safetensors')
  assert.equal(onlyOpaque.family, 'anima')
  assert.equal(onlyOpaque.clip, '')
  assert.equal(onlyOpaque.vae, '')
  assert.equal(onlyOpaque.clipType, '')
  assert.ok(!onlyOpaque.warnings.some((w) => /跳过了/.test(w)))
})

test('resolveModels 认得 checkpoints 里的整合包，一个名字就够了', () => {
  const index = {
    diffusion_models: ['d1'],
    checkpoints: ['Illustrious-XL-v2.0.safetensors'],
    text_encoders: ['t1'],
    vae: ['v1'],
  }
  // 点整合包的名字 → 走 CheckpointLoaderSimple，不再需要 clip/vae
  assert.deepEqual(resolveModels(index, { unet: 'Illustrious-XL-v2.0.safetensors' }), {
    checkpoint: 'Illustrious-XL-v2.0.safetensors', warnings: [],
  })
  // 点三件套的名字 → 还是三件套
  assert.equal(resolveModels(index, { unet: 'd1' }).unet, 'd1')
  // 不点名时 diffusion_models 优先
  assert.equal(resolveModels(index).unet, 'd1')
})

test('resolveModels 只有 checkpoints 时退回整合包，不再要求 text_encoders / vae', () => {
  const index = { diffusion_models: [], checkpoints: ['ck1.safetensors'], text_encoders: [], vae: [] }
  assert.deepEqual(resolveModels(index), { checkpoint: 'ck1.safetensors', warnings: [] })
  assert.deepEqual(resolveModels(index, { unet: 'ck1.safetensors' }), { checkpoint: 'ck1.safetensors', warnings: [] })
})

test('inferModelFamily：按文件名认出 flux / sd3 / sdxl / sd15 / hunyuan / cascade', () => {
  assert.equal(inferModelFamily('flux1-dev.safetensors'), 'flux')
  assert.equal(inferModelFamily('sd3.5_large.safetensors'), 'sd3')
  assert.equal(inferModelFamily('Illustrious-XL-v2.0.safetensors'), 'sdxl')
  assert.equal(inferModelFamily('v1-5-pruned-emaonly.ckpt'), 'sd15')
  assert.equal(inferModelFamily('hunyuan_video_t2v.safetensors'), 'hunyuan')
  assert.equal(inferModelFamily('stable_cascade_b.safetensors'), 'cascade')
  assert.equal(inferModelFamily('random_name'), 'unknown')
})

test('pickCompatible：三件套按模型系列挑编码器/VAE/CLIPLoader.type', () => {
  const index = {
    text_encoders: ['clip_l.safetensors', 't5xxl_fp16.safetensors', 'clip_g.safetensors'],
    vae: ['vae-ft-mse.safetensors', 'sdxl_vae.safetensors'],
  }
  // SDXL 模型 → type sdxl、编码器 clip_l、VAE sdxl_vae
  const sdxl = pickCompatible(index, 'Illustrious-XL-v2.0.safetensors')
  assert.equal(sdxl.clipType, 'sdxl')
  assert.equal(sdxl.clip, 'clip_l.safetensors')
  assert.equal(sdxl.vae, 'sdxl_vae.safetensors')
  assert.equal(sdxl.family, 'sdxl')
  assert.equal(sdxl.warnings.length, 0)
  // SD3 → type sd3、编码器优先 t5xxl、双/三编码器 warning
  const sd3 = pickCompatible(index, 'sd3.5_large.safetensors')
  assert.equal(sd3.clipType, 'sd3')
  assert.equal(sd3.clip, 't5xxl_fp16.safetensors')
  assert.ok(sd3.warnings.some((w) => /三编码器/.test(w)))
  // Flux → type flux、编码器 t5xxl、双编码器 warning
  const flux = pickCompatible(index, 'flux1-dev.safetensors')
  assert.equal(flux.clipType, 'flux')
  assert.equal(flux.clip, 't5xxl_fp16.safetensors')
  assert.ok(flux.warnings.some((w) => /双编码器/.test(w)))
})

test('pickCompatible：显式 clip/vae/clipType 覆盖推断，非法 type 报错带清单', () => {
  const index = { text_encoders: ['clip_l.safetensors', 't5xxl.safetensors'], vae: ['vae.safetensors', 'sdxl_vae.safetensors'] }
  const got = pickCompatible(index, 'flux1-dev.safetensors', {
    clip: 'clip_l.safetensors', vae: 'vae.safetensors', clipType: 'stable_diffusion',
  })
  assert.equal(got.clipType, 'stable_diffusion')
  assert.equal(got.clip, 'clip_l.safetensors')
  assert.equal(got.vae, 'vae.safetensors')
  assert.throws(
    () => pickCompatible(index, 'flux1-dev.safetensors', { clipType: 'nonsense' }),
    (error) => error instanceof ComfyError && error.code === 'MODEL' && /flux/.test(error.message),
  )
  // allowedClipTypes 来自 /object_info 时按它校验
  assert.throws(
    () => pickCompatible(index, 'flux1-dev.safetensors', {}, ['stable_diffusion', 'sdxl']),
    (error) => error instanceof ComfyError && /stable_diffusion, sdxl/.test(error.message),
  )
})

test('pickCompatible：没有匹配关键词时退回文件夹第一个并给 warning', () => {
  const index = { text_encoders: ['generic_clip.safetensors'], vae: ['generic_vae.safetensors'] }
  const got = pickCompatible(index, 'sdxl_custom.safetensors')
  assert.equal(got.clipType, 'sdxl')
  assert.equal(got.clip, 'generic_clip.safetensors')
  assert.equal(got.vae, 'generic_vae.safetensors')
  assert.ok(got.warnings.some((w) => /文本编码器/.test(w)))
})

test('resolveModels 点名了就必须存在，否则把可选清单报出来', () => {
  const index = { diffusion_models: ['d1', 'd2'], text_encoders: ['t1'], vae: ['v1'] }
  assert.deepEqual(resolveModels(index, { unet: 'd2' }).unet, 'd2')
  assert.throws(
    () => resolveModels(index, { unet: 'nope' }),
    (error) => error instanceof ComfyError && error.code === 'MODEL' && /d1, d2/.test(error.message),
  )
  assert.throws(
    () => resolveModels({ diffusion_models: [], checkpoints: [], text_encoders: ['t1'], vae: ['v1'] }),
    (error) => error instanceof ComfyError && /一个模型都没有/.test(error.message),
  )
})

test('preferModel：对话栏选的模型优先，unet 参数只在「自动」时兜底', () => {
  // 用户在对话栏点了 anima，模型却顺手传了光辉 —— 必须是对话栏那个赢
  assert.equal(preferModel('anima-base-v1.0.safetensors', 'Illustrious-XL-v2.0.safetensors'), 'anima-base-v1.0.safetensors')
  // 对话栏停在「自动」（空串）时，unet 参数才生效
  assert.equal(preferModel('', 'Illustrious-XL-v2.0.safetensors'), 'Illustrious-XL-v2.0.safetensors')
  // 都没指定 → undefined，交给 resolveModels 走「文件夹里第一个」
  assert.equal(preferModel('', ''), undefined)
  assert.equal(preferModel(undefined, undefined), undefined)
  // 空白串当没指定
  assert.equal(preferModel('   ', '   '), undefined)
})

test('buildTxt2Img 给 checkpoint 时只用一个 CheckpointLoaderSimple 带出三件', () => {
  const graph = buildTxt2Img({ checkpoint: 'ck.safetensors', prompt: 'p', negative: 'n' })
  assert.equal(Object.keys(graph).length, 7)
  assert.equal(graph[1].class_type, 'CheckpointLoaderSimple')
  assert.equal(graph[1].inputs.ckpt_name, 'ck.safetensors')
  assert.equal(graph[2].class_type, 'CLIPTextEncode')
  assert.equal(graph[4].class_type, 'EmptyLatentImage')
  assert.deepEqual(graph[5].inputs.model, ['1', 0])
  assert.deepEqual(graph[5].inputs.positive, ['2', 0])
  assert.deepEqual(graph[6].inputs.vae, ['1', 2])
  assert.equal(graph[7].class_type, 'SaveImage')
})

test('buildTxt2Img 的整合包分支挂 LoRA 时插节点 8 并改接 model/clip', () => {
  const graph = buildTxt2Img({ checkpoint: 'ck.safetensors', prompt: 'p', negative: 'n', lora: 'style.safetensors', loraStrength: 0.7 })
  assert.equal(graph[8].class_type, 'LoraLoader')
  assert.equal(graph[8].inputs.lora_name, 'style.safetensors')
  assert.deepEqual(graph[2].inputs.clip, ['8', 1])
  assert.deepEqual(graph[3].inputs.clip, ['8', 1])
  assert.deepEqual(graph[5].inputs.model, ['8', 0])
})

test('buildImg2Img 给 checkpoint 时节点号跟着换，且连线仍用字符串 id', () => {
  const graph = buildImg2Img({ checkpoint: 'ck.safetensors', imageName: 'src.png', prompt: 'p', negative: 'n', denoise: 0.4 })
  assert.equal(graph[1].class_type, 'CheckpointLoaderSimple')
  assert.equal(graph[4].class_type, 'LoadImage')
  assert.equal(graph[5].class_type, 'VAEEncode')
  assert.equal(graph[6].class_type, 'KSampler')
  assert.equal(graph[6].inputs.denoise, 0.4)
  assert.equal(graph[8].class_type, 'SaveImage')
  for (const link of links(graph)) assert.equal(typeof link.to, 'string')
})

test('humanDuration 转成人话，非法输入返回空串', () => {
  assert.equal(humanDuration(45_000), '45s')
  assert.equal(humanDuration(125_000), '2m05s')
  assert.equal(humanDuration(-1), '')
  assert.equal(humanDuration(Number.NaN), '')
})

test('createClient 把 baseUrl 的尾斜杠去掉，方法齐全', () => {
  const client = createClient({ baseUrl: 'http://example.test:8188/' })
  const methods = [
    'systemStats', 'models', 'modelIndex', 'nodeInfo', 'objectInfo', 'queue', 'prompt',
    'jobs', 'job', 'historyEntry', 'history', 'submit', 'view', 'uploadImage',
    'interrupt', 'free', 'clearQueue', 'cancelJob',
  ]
  for (const method of methods) {
    assert.equal(typeof client[method], 'function', `缺 ${method}`)
  }
  assert.equal(client.baseUrl, 'http://example.test:8188')
  assert.equal(createClient({ baseUrl: 'http://example.test:8188' }).baseUrl, 'http://example.test:8188')
})

test('ComfyError 带 code/status/detail', () => {
  const error = new ComfyError('boom', { code: 'OFFLINE', status: 503, detail: { a: 1 } })
  assert.equal(error.name, 'ComfyError')
  assert.equal(error.code, 'OFFLINE')
  assert.equal(error.status, 503)
  assert.deepEqual(error.detail, { a: 1 })
  assert.ok(error instanceof Error)
})

test('createClient 把连接层的 fetch 错误统一归一成 OFFLINE（不漏裸 TypeError）', async () => {
  // 这是 k35 的关键：comfy_run 等入口靠 ComfyError.code==='OFFLINE' 走「没在跑」文案。
  // 只要有一种连接失败落到 NETWORK 或裸 TypeError，就会被当成普通错误 throw 出去。
  const original = globalThis.fetch
  const cases = [
    { label: '裸 fetch failed', error: new TypeError('fetch failed'), code: 'OFFLINE' },
    { label: 'ECONNREFUSED', error: Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), code: 'OFFLINE' },
    { label: 'ENOTFOUND', error: Object.assign(new Error('getaddrinfo ENOTFOUND'), { cause: { code: 'ENOTFOUND' } }), code: 'OFFLINE' },
    { label: 'EHOSTUNREACH', error: Object.assign(new Error('EHOSTUNREACH'), { cause: { code: 'EHOSTUNREACH' } }), code: 'OFFLINE' },
    { label: '超时', error: Object.assign(new Error('timeout'), { name: 'TimeoutError' }), code: 'TIMEOUT' },
    { label: '其他网络错误', error: new Error('some weird network problem'), code: 'NETWORK' },
  ]
  try {
    for (const { label, error, code } of cases) {
      globalThis.fetch = async () => { throw error }
      const client = createClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 })
      await assert.rejects(
        () => client.systemStats(),
        (err) => {
          assert.ok(err instanceof ComfyError, `${label}：应是 ComfyError，实际 ${err?.constructor?.name}`)
          assert.equal(err.code, code, label)
          return true
        },
        label,
      )
    }
  } finally {
    globalThis.fetch = original
  }
})

// ── 指定模型失败时不换模型（strict 模式）────────────────────────────────
test('strict：指定不存在的模型 → 报错带「不换模型」，并列出可选模型', () => {
  const index = { diffusion_models: ['d1', 'd2'], checkpoints: ['ck1'], text_encoders: ['t1'], vae: ['v1'] }
  assert.throws(
    () => resolveModels(index, { unet: 'nope', strict: true }),
    (error) => {
      assert.ok(error instanceof ComfyError)
      assert.equal(error.code, 'MODEL')
      assert.match(error.message, /nope/)
      assert.match(error.message, /d1, d2/)
      assert.ok(error.message.includes(NO_FALLBACK_NOTE))
      return true
    },
  )
})

test('strict：指定存在但配套编码器/VAE 匹配不到 → 报错，绝不退回文件夹第一个', () => {
  // sdxl 模型，但编码器/VAE 是 flux 专用关键词，按系列匹配不到
  const index = {
    diffusion_models: ['Illustrious-XL-v2.0.safetensors'],
    text_encoders: ['t5xxl_flux.safetensors'],
    vae: ['ae_flux.safetensors'],
  }
  assert.throws(
    () => resolveModels(index, { unet: 'Illustrious-XL-v2.0.safetensors', strict: true }),
    (error) => {
      assert.ok(error instanceof ComfyError && error.code === 'MODEL')
      // 报的是「无法用于生图」，而不是返回 t5xxl_flux / ae_flux 这种不匹配的搭配
      assert.match(error.message, /无法用于生图/)
      assert.ok(error.message.includes(NO_FALLBACK_NOTE))
      return true
    },
  )
  // 同一份 index，非 strict 仍按旧行为退回文件夹第一个（回归保护）
  const loose = resolveModels(index, { unet: 'Illustrious-XL-v2.0.safetensors' })
  assert.equal(loose.clip, 't5xxl_flux.safetensors')
  assert.equal(loose.vae, 'ae_flux.safetensors')
})

test('strict：认不出模型系列且没指定 clipType → 报错，不用 stable_diffusion 兜底', () => {
  const index = { diffusion_models: ['random_name'], text_encoders: ['t1'], vae: ['v1'] }
  assert.throws(
    () => resolveModels(index, { unet: 'random_name', strict: true }),
    (error) => error instanceof ComfyError && /认不出模型系列/.test(error.message) && error.message.includes(NO_FALLBACK_NOTE),
  )
  // 显式给齐 clipType + clip + vae 时不算「认不出」，strict 也能正常出图
  const ok = resolveModels(index, {
    unet: 'random_name', clipType: 'stable_diffusion', clip: 't1', vae: 'v1', strict: true,
  })
  assert.equal(ok.unet, 'random_name')
  assert.equal(ok.clipType, 'stable_diffusion')
  assert.equal(ok.clip, 't1')
  assert.equal(ok.vae, 'v1')
})

test('strict：认不出模型系列的报错给出可操作的三选一解决路径（不吞错、不猜模型）', () => {
  const index = { diffusion_models: ['anima-base-v1.0.safetensors'], text_encoders: ['t1'], vae: ['v1'] }
  assert.throws(
    () => resolveModels(index, { unet: 'anima-base-v1.0.safetensors', strict: true }),
    (error) => {
      assert.ok(error instanceof ComfyError)
      assert.equal(error.code, 'MODEL')
      // 三个可操作路径都必须在报错里说清楚，且仍带「不换模型」声明
      assert.match(error.message, /自动|选「自动」|本机默认/)
      assert.match(error.message, /clipType/)
      assert.match(error.message, /mode="graph"/)
      assert.match(error.message, /没有换模型/)
      return true
    },
  )
})

test('strict：指定模型且配套齐全 → 正常返回，不影响成功路径', () => {
  const index = {
    diffusion_models: ['Illustrious-XL-v2.0.safetensors'],
    text_encoders: ['clip_l.safetensors'],
    vae: ['sdxl_vae.safetensors'],
  }
  const got = resolveModels(index, { unet: 'Illustrious-XL-v2.0.safetensors', strict: true })
  assert.equal(got.unet, 'Illustrious-XL-v2.0.safetensors')
  assert.equal(got.clip, 'clip_l.safetensors')
  assert.equal(got.vae, 'sdxl_vae.safetensors')
  assert.equal(got.clipType, 'sdxl')
  assert.equal(got.warnings.length, 0)
})

test('strict：整合包（checkpoint）指定即用，不要求配套编码器/VAE', () => {
  const index = { diffusion_models: [], checkpoints: ['ck1.safetensors'], text_encoders: [], vae: [] }
  assert.deepEqual(
    resolveModels(index, { unet: 'ck1.safetensors', strict: true }),
    { checkpoint: 'ck1.safetensors', warnings: [] },
  )
})

test('strict：未指定模型（strict=true 但 unet 空）→ 仍走自动默认，不报错', () => {
  const index = { diffusion_models: ['d1'], checkpoints: [], text_encoders: ['t1'], vae: ['v1'] }
  // 调用方即使误传 strict:true，只要没有指定 unet 就不该触发严格闸门
  const got = resolveModels(index, { strict: true })
  assert.equal(got.unet, 'd1')
})

// ============================================================================
// rewritePrompt —— 改图 = 复用原工作流、只改提示词、重新生图（k126 核心）
// ============================================================================

test('rewritePrompt：CLIPTextEncode 图改正/负面 text，不动结构', () => {
  const graph = buildTxt2Img({ ...MODELS, prompt: 'a cat', negative: 'blurry' })
  const before = Object.keys(graph).length
  const rw = rewritePrompt(graph, { prompt: 'a dog', negative: 'clean' })

  // 只改提示词，不增删节点
  assert.equal(Object.keys(graph).length, before)
  assert.equal(graph[4].inputs.text, 'a dog')
  assert.equal(graph[5].inputs.text, 'clean')
  // 结构没动：连线、模型、采样参数原样保留
  assert.deepEqual(graph[7].inputs.model, ['1', 0])
  assert.deepEqual(graph[7].inputs.positive, ['4', 0])
  assert.deepEqual(graph[7].inputs.negative, ['5', 0])
  assert.equal(graph[7].inputs.denoise, 1)

  // 返回值形状
  assert.deepEqual(rw.positive, { nodeId: '4', field: 'text' })
  assert.deepEqual(rw.negative, { nodeId: '5', field: 'text' })
  assert.deepEqual(rw.changed, ['4.text', '5.text'])
})

test('rewritePrompt：qwen 编辑节点写 prompt/negative_prompt，不是 text', () => {
  const graph = {
    1: {
      class_type: 'TextEncodeQwenImage21',
      inputs: {
        clip: ['2', 0],
        prompt: 'old prompt',
        negative_prompt: 'old negative',
        vae: ['3', 0],
        resolution: 1280,
        images: { image_1: ['4', 0] },
      },
    },
  }
  const rw = rewritePrompt(graph, { prompt: '换成红色连衣裙', negative: '低画质' })

  assert.equal(graph[1].inputs.prompt, '换成红色连衣裙')
  assert.equal(graph[1].inputs.negative_prompt, '低画质')
  assert.equal(graph[1].inputs.text, undefined)
  // 其它字段原样保留
  assert.equal(graph[1].inputs.resolution, 1280)
  assert.deepEqual(graph[1].inputs.images, { image_1: ['4', 0] })

  assert.deepEqual(rw.positive, { nodeId: '1', field: 'prompt' })
  assert.deepEqual(rw.negative, { nodeId: '1', field: 'negative_prompt' })
  assert.deepEqual(rw.changed, ['1.prompt', '1.negative_prompt'])
})

test('rewritePrompt：prompt 为空不改正面、negative 未传不改负面', () => {
  const graph = buildTxt2Img({ ...MODELS, prompt: 'a cat', negative: 'blurry' })
  const rw = rewritePrompt(graph, { prompt: '', negative: undefined })

  assert.equal(graph[4].inputs.text, 'a cat') // 正面保留
  assert.equal(graph[5].inputs.text, 'blurry') // 负面保留
  assert.deepEqual(rw.changed, [])
  assert.equal(rw.positive, null)
  assert.equal(rw.negative, null)
})

test('rewritePrompt：qwen 编辑节点 prompt 为空时不改正面，负面仍可单改', () => {
  const graph = {
    1: {
      class_type: 'TextEncodeQwenImageEditPlus',
      inputs: { clip: ['2', 0], prompt: 'old', negative_prompt: 'old neg', vae: ['3', 0], images: { image_1: ['4', 0] } },
    },
  }
  const rw = rewritePrompt(graph, { prompt: '', negative: 'new neg' })

  assert.equal(graph[1].inputs.prompt, 'old') // 正面保留
  assert.equal(graph[1].inputs.negative_prompt, 'new neg') // 负面改了
  assert.deepEqual(rw.changed, ['1.negative_prompt'])
  assert.equal(rw.positive, null)
  assert.deepEqual(rw.negative, { nodeId: '1', field: 'negative_prompt' })
})

test('rewritePrompt：图里没有提示词节点 → positive=null，原样不动', () => {
  const graph = {
    1: { class_type: 'KSampler', inputs: { seed: 1, model: ['2', 0], positive: ['3', 0], negative: ['4', 0], latent_image: ['5', 0] } },
    2: { class_type: 'UNETLoader', inputs: { unet_name: 'u.safetensors' } },
  }
  const rw = rewritePrompt(graph, { prompt: 'x', negative: 'y' })
  assert.equal(rw.positive, null)
  assert.equal(rw.negative, null)
  assert.deepEqual(rw.changed, [])
})
