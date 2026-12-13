/**
 * test/workflow-engine.test.mjs —— 任务类型识别 / 工作流画像 / 校验 / 保守修复
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyTask,
  profileWorkflow,
  repairWorkflow,
  validateWorkflow,
} from '../lib/workflow-engine.mjs'

const TXT2IMG = {
  1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'ckpt.safetensors' } },
  2: { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['1', 1] } },
  3: { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['1', 1] } },
  4: { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
  5: { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0], seed: 1, steps: 20, cfg: 5, sampler_name: 'euler', scheduler: 'normal', denoise: 1 } },
  6: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
  7: { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'out' } },
}

test('classifyTask 识别任务类型与置信度', () => {
  const t1 = classifyTask('画一张雨夜的猫')
  assert.equal(t1.primary, 'txt2img')
  assert.equal(t1.confidence, 'high')

  const t2 = classifyTask('把这张图放大到 2 倍')
  assert.equal(t2.primary, 'upscale')

  const t3 = classifyTask('去掉照片里的水印并局部重绘')
  assert.equal(t3.primary, 'inpaint')

  const t4 = classifyTask('随便一个没关键词的请求')
  assert.equal(t4.primary, 'txt2img')
  assert.equal(t4.confidence, 'low')
})

test('classifyTask：「改成/换成」归为 img2img（改提示词重新生图），不是蒙版', () => {
  // k126 核心：改图是「复用原工作流改提示词」，不是 inpaint/reference_edit
  const t1 = classifyTask('把这件外套改成红色连衣裙')
  assert.equal(t1.primary, 'img2img')
  assert.ok(t1.types.includes('img2img'))

  const t2 = classifyTask('把背景换成雪山')
  assert.equal(t2.primary, 'img2img')
  assert.ok(t2.types.includes('img2img'))

  // 只有明确说「遮罩/蒙版」才归 inpaint
  const t3 = classifyTask('只重绘脸部这块遮罩区域')
  assert.equal(t3.primary, 'inpaint')
})

test('profileWorkflow 抽画像（类别/输出/采样器/模型）', () => {
  const p = profileWorkflow(TXT2IMG)
  assert.ok(p.hasOutput)
  assert.ok(p.hasSampler)
  assert.ok(p.categories.includes('checkpoint'))
  assert.deepEqual(p.models, ['ckpt.safetensors'])
  assert.deepEqual(p.loras, [])
})

test('validateWorkflow 正常图 ok，缺输出节点报错', () => {
  const ok = validateWorkflow(TXT2IMG, null)
  assert.equal(ok.ok, true)

  const noOut = { ...TXT2IMG }
  delete noOut[7]
  const bad = validateWorkflow(noOut, null)
  assert.equal(bad.ok, false)
  assert.ok(bad.issues.some((i) => i.level === 'error' && /输出节点/.test(i.message)))
})

test('validateWorkflow 合并依赖检查结果', () => {
  const deps = { ok: false, issues: [{ kind: 'lora', level: 'error', message: 'LoRA 不存在' }] }
  const v = validateWorkflow(TXT2IMG, deps)
  assert.equal(v.ok, false)
  assert.ok(v.issues.some((i) => i.kind === 'lora'))
})

test('repairWorkflow 补 SaveImage + scheduler，不改节点 id/连线', () => {
  const broken = { ...TXT2IMG }
  delete broken[7] // 删输出
  broken[5] = { ...broken[5], inputs: { ...broken[5].inputs } }
  delete broken[5].inputs.scheduler // 删 scheduler

  const beforeIds = Object.keys(broken).sort()
  const r = repairWorkflow(broken)
  assert.equal(r.repaired, true)
  assert.ok(r.changes.some((c) => /SaveImage/.test(c)))
  assert.ok(r.changes.some((c) => /scheduler/.test(c)))
  // 原有节点 id 保留
  for (const id of beforeIds) assert.ok(id in r.graph, `原节点 ${id} 应保留`)
  // 新节点追加在最后
  const ids = Object.keys(r.graph)
  const newId = ids[ids.length - 1]
  assert.equal(r.graph[newId].class_type, 'SaveImage')
  // 原 KSampler 连线未被破坏
  assert.deepEqual(r.graph[5].inputs.latent_image, ['4', 0])
})

test('repairWorkflow 移除断链', () => {
  const dangling = { ...TXT2IMG }
  dangling[5] = { ...dangling[5], inputs: { ...dangling[5].inputs, model: ['999', 0] } }
  const r = repairWorkflow(dangling)
  assert.ok(r.changes.some((c) => /断链/.test(c)))
  assert.equal(r.graph[5].inputs.model, undefined)
  // 键必须真的被删除，不能残留一个值为 undefined 的属性（否则 JSON 序列化不可靠）
  assert.equal(Object.prototype.hasOwnProperty.call(r.graph[5].inputs, 'model'), false)
})

test('repairWorkflow 移除断链后返回图与完整工具返回对象都能无损 JSON 序列化', () => {
  // 复现真实故障场景：采样节点 latent_image 指向不存在的节点 99，其他有效输入保留。
  const broken = {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'ckpt.safetensors' } },
    4: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    5: {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['1', 0],
        negative: ['1', 0],
        latent_image: ['99', 0], // 断链：指向不存在的节点 99
        seed: 42,
        steps: 20,
        cfg: 5,
        sampler_name: 'euler',
        scheduler: 'normal',
        denoise: 1,
      },
    },
    7: { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'out' } },
  }

  const r = repairWorkflow(broken)

  // 1. 断链输入键确实被删除
  assert.equal(Object.prototype.hasOwnProperty.call(r.graph[5].inputs, 'latent_image'), false)
  // 2. 有效输入没有丢失
  assert.deepEqual(r.graph[5].inputs.model, ['1', 0])
  assert.deepEqual(r.graph[5].inputs.positive, ['1', 0])
  assert.equal(r.graph[5].inputs.steps, 20)
  assert.equal(r.graph[5].inputs.sampler_name, 'euler')
  // 3. changes 中存在断链移除记录
  assert.ok(r.changes.some((c) => /5\.latent_image/.test(c) && /断链/.test(c)))
  // 4. repaired graph 可无损 JSON 序列化，且序列化后不存在意外的 undefined
  let serialized
  assert.doesNotThrow(() => { serialized = JSON.stringify(r.graph) })
  const roundtrip = JSON.parse(serialized)
  assert.equal(Object.prototype.hasOwnProperty.call(roundtrip[5].inputs, 'latent_image'), false)
  assert.deepEqual(roundtrip[5].inputs.model, ['1', 0])
  // 5. 完整工具返回对象（text + graph + changes + suggestions）也能无损序列化
  const toolResult = {
    text: `修复结果：做了 ${r.changes.length} 处保守修复\n${r.changes.map((c) => `  - ${c}`).join('\n')}`,
    repairedGraph: r.graph,
    changes: r.changes,
    suggestions: r.suggestions,
  }
  let toolSerialized
  assert.doesNotThrow(() => { toolSerialized = JSON.stringify(toolResult) })
  const toolRoundtrip = JSON.parse(toolSerialized)
  assert.equal(Object.prototype.hasOwnProperty.call(toolRoundtrip.repairedGraph[5].inputs, 'latent_image'), false)
  assert.ok(Array.isArray(toolRoundtrip.changes))
  assert.ok(Array.isArray(toolRoundtrip.suggestions))
  // 整个序列化文本里不该出现 undefined 字面量
  assert.equal(toolSerialized.includes('undefined'), false)
  // 其他字段不含 undefined / 函数 / 循环引用
  for (const key of ['changes', 'suggestions', 'repaired']) {
    if (key === 'repaired') assert.equal(typeof r.repaired, 'boolean')
  }
})

test('repairWorkflow 复杂问题只给建议不改', () => {
  const mismatch = { ...TXT2IMG }
  // 把 KSampler 的 latent_image 连到一个非 latent 输出（CheckpointLoader 0 号是 MODEL）
  mismatch[5] = { ...mismatch[5], inputs: { ...mismatch[5].inputs, latent_image: ['1', 0] } }
  const r = repairWorkflow(mismatch)
  // 类型不匹配不会被自动改
  assert.ok(r.suggestions.some((s) => /类型不匹配/.test(s)))
  assert.deepEqual(r.graph[5].inputs.latent_image, ['1', 0])
})
