/**
 * test/model-manager.test.mjs —— 模型架构识别 / LoRA 兼容 / 依赖检查 / 搜索 / 元数据缓存
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  checkDependencies,
  checkLoraCompatibility,
  createModelMetadata,
  identifyModel,
  searchModels,
} from '../lib/model-manager.mjs'

test('identifyModel 识别系列并给置信度', () => {
  assert.equal(identifyModel('flux_dev.safetensors').family, 'flux')
  // PHASE 10：familyConfidence 统一委托 architecture-registry，纯文件名命中只给 medium
  assert.equal(identifyModel('flux_dev.safetensors').confidence, 'medium')
  assert.equal(identifyModel('some_krea2_model.safetensors').confidence, 'medium')
  const sdxl = identifyModel('illustrious_v1.safetensors')
  assert.equal(sdxl.family, 'sdxl')
  assert.equal(sdxl.confidence, 'medium')
})

test('checkLoraCompatibility 已知规则判定不兼容', () => {
  // SDXL LoRA 挂 SD1.5 底模不兼容
  assert.equal(checkLoraCompatibility('my_sdxl_lora.safetensors', 'sd15').compatible, false)
  // SD1.5 LoRA 挂 flux 不兼容
  assert.equal(checkLoraCompatibility('v1_5_style.safetensors', 'flux').compatible, false)
  // 未知底模按兼容处理但低置信
  const u = checkLoraCompatibility('whatever.safetensors', 'unknown')
  assert.equal(u.compatible, true)
  assert.equal(u.confidence, 'low')
})

test('checkDependencies 检查三件套缺项 / 模型不存在', () => {
  const index = {
    diffusion_models: ['flux_dev.safetensors'],
    text_encoders: [],
    vae: [],
    checkpoints: [],
    loras: [],
  }
  const r = checkDependencies(index, { unet: 'flux_dev.safetensors' })
  assert.equal(r.ok, false)
  assert.ok(r.issues.some((i) => i.kind === 'clip' && i.level === 'error'))
  assert.ok(r.issues.some((i) => i.kind === 'vae' && i.level === 'error'))

  const r2 = checkDependencies(index, { unet: 'nonexistent.safetensors' })
  assert.equal(r2.ok, false)
  assert.ok(r2.issues.some((i) => i.level === 'error' && /不在/.test(i.message)))
})

test('checkDependencies 整合包无需三件套', () => {
  const index = { diffusion_models: [], text_encoders: [], vae: [], checkpoints: ['ckpt.safetensors'], loras: [] }
  const r = checkDependencies(index, { unet: 'ckpt.safetensors' })
  assert.equal(r.ok, true)
  assert.ok(r.issues.some((i) => i.kind === 'model' && i.level === 'ok'))
})

test('searchModels 跨目录关键词搜索', () => {
  const index = {
    diffusion_models: ['flux_dev.safetensors', 'sdxl_base.safetensors'],
    checkpoints: ['illustrious.safetensors'],
    loras: ['luna_anima.safetensors'],
    text_encoders: ['clip_l.safetensors'],
    vae: ['sdxl_vae.safetensors'],
  }
  const hits = searchModels(index, 'sdxl')
  assert.ok(hits.some((h) => h.file === 'sdxl_base.safetensors'))
  assert.ok(hits.some((h) => h.file === 'sdxl_vae.safetensors'))
})

test('createModelMetadata 快照按指纹缓存', () => {
  const meta = createModelMetadata()
  const index = { diffusion_models: ['a.safetensors'], checkpoints: [], loras: [], text_encoders: [], vae: [] }
  const s1 = meta.snapshot(index)
  const s2 = meta.snapshot(index)
  assert.equal(s1, s2) // 同一指纹返回同一对象（缓存命中）
  const index2 = { ...index, diffusion_models: ['b.safetensors'] }
  const s3 = meta.snapshot(index2)
  assert.notEqual(s1, s3)
  assert.ok(s3.familyMap['b.safetensors'])
})
