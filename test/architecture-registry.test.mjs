/**
 * PHASE 9 · 统一架构判断与执行链安全迁移 专项测试
 * ==============================================
 * 覆盖任务书第六节要求的四组场景：
 *   1. 架构统一（inferModelFamily 委托单一来源、已知架构、旧调用方等价性）
 *   2. unknown 安全处理（不再静默回退 stable_diffusion、不制造全局阻断）
 *   3. 依赖选择信任边界（文件名不证明兼容、不用文件夹第一个充数）
 *   4. 兼容回归（strict 三路径、graph 保留用户组件、工具 schema 不动）
 *
 * 断言口径说明：本阶段改的是「架构判断来源」与「不确定时的默认值」，
 * 因此凡是旧测试里钉死 `clipType === 'stable_diffusion'` 的行为，
 * 都在这里换成显式的「不许回退」断言，而不是降低标准。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEPLOYMENT_AVAILABILITY,
  PROFILED_ARCHITECTURES,
  UNPROFILED_KNOWN_ARCHITECTURES,
  dependencyCapability,
  filenameEvidenceStrength,
  hasDeploymentProfile,
  resolveArchitecture,
} from '../lib/model-engine/architecture-registry.mjs'
import {
  ARCHITECTURE,
  KNOWN_ARCHITECTURES,
} from '../lib/model-engine/model-types.mjs'
import { classifyFilename } from '../lib/model-engine/model-detector.mjs'
import {
  CLIP_TYPES,
  ComfyError,
  FAMILY_HINTS,
  NO_FALLBACK_NOTE,
  buildImg2Img,
  buildTxt2Img,
  inferModelFamily,
  pickCompatible,
  resolveModels,
} from '../lib/comfy.mjs'
import { identifyModel, checkDependencies } from '../lib/model-manager.mjs'

// ─────────────────────────────────────────────────────────────────────
// 1. 架构统一：唯一来源、已知架构、旧调用方等价
// ─────────────────────────────────────────────────────────────────────

test('架构统一：inferModelFamily 与 detectModel 的规则源完全一致', () => {
  const names = [
    'flux1-dev.safetensors',
    'sd3.5_large.safetensors',
    'Illustrious-XL-v2.0.safetensors',
    'v1-5-pruned-emaonly.safetensors',
    'hunyuan_video_t2v.safetensors',
    'stable_cascade_b.safetensors',
    'anima-base-v1.0.safetensors',
    'Krea2-Turbo-fp8_v10.safetensors',
    'pony-diffusion-v1.safetensors',
    'totally-unknown.safetensors',
  ]
  for (const name of names) {
    assert.equal(
      inferModelFamily(name),
      classifyFilename(name).architecture,
      `${name}：旧接口与规则源必须同口径，不许各维护一套正则`,
    )
  }
})

test('架构统一：六个 profiled 架构的 inferModelFamily 结果与 FAMILY_HINTS 键一致', () => {
  const samples = {
    flux: 'flux1-dev.safetensors',
    sd3: 'sd3.5_large.safetensors',
    sdxl: 'Illustrious-XL-v2.0.safetensors',
    sd15: 'v1-5-pruned-emaonly.safetensors',
    hunyuan: 'hunyuan_video_t2v.safetensors',
    cascade: 'stable_cascade_b.safetensors',
  }
  for (const [expected, name] of Object.entries(samples)) {
    assert.equal(inferModelFamily(name), expected)
    assert.ok(FAMILY_HINTS[expected], `${expected} 必须有依赖搭配规则`)
    assert.equal(hasDeploymentProfile(expected), true)
  }
  assert.deepEqual([...PROFILED_ARCHITECTURES].sort(), Object.keys(FAMILY_HINTS).sort())
})

test('架构统一：anima / krea 认得出架构，但没有依赖搭配规则', () => {
  for (const [name, expected] of [
    ['anima-base-v1.0.safetensors', ARCHITECTURE.ANIMA],
    ['Krea2-Turbo-fp8_v10.safetensors', ARCHITECTURE.KREA],
  ]) {
    assert.equal(inferModelFamily(name), expected, '旧接口现在也认得出，不再 unknown')
    const probe = resolveArchitecture(name)
    assert.equal(probe.known, true)
    assert.equal(probe.deployment, DEPLOYMENT_AVAILABILITY.UNPROFILED)
    assert.equal(probe.canInferDependencies, false)
    assert.equal(hasDeploymentProfile(probe.architecture), false, '不许给 anima/krea 编一套搭配规则')
    assert.equal(dependencyCapability(probe.architecture), 'unprofiled')
  }
  assert.ok(UNPROFILED_KNOWN_ARCHITECTURES.includes(ARCHITECTURE.ANIMA))
})

test('架构统一：anima 不会因为名字被自动绑上 qwen_image 之类的配套', () => {
  const index = {
    diffusion_models: ['anima-base-v1.0.safetensors'],
    text_encoders: ['qwen_image_text_encoder.safetensors', 'qwen_2.1_vl.safetensors'],
    vae: ['qwen_image_vae.safetensors'],
  }
  const got = resolveModels(index, { unet: 'anima-base-v1.0.safetensors' })
  assert.equal(got.family, 'anima')
  assert.equal(got.clip, '', '不许把 qwen 编码器当 anima 的配套')
  assert.equal(got.vae, '', '不许把 qwen VAE 当 anima 的配套')
  assert.equal(got.clipType, '')
})

test('架构统一：resolveArchitecture 返回结构完整且不含 undefined', () => {
  const probe = resolveArchitecture('Illustrious-XL-v2.0.safetensors')
  assert.deepEqual(Object.keys(probe).sort(), [
    'architecture', 'canInferDependencies', 'confidence', 'conflict', 'deployment', 'known', 'warnings',
  ])
  const round = JSON.parse(JSON.stringify(probe))
  assert.deepEqual(round, probe, '预警字段必须是 JSON 安全的')
  assert.equal(probe.confidence, 'medium', '纯文件名最高 medium，不伪装 high')
  assert.equal(filenameEvidenceStrength(probe.confidence), 'medium')
  assert.equal(filenameEvidenceStrength('low'), 'weak')
  assert.equal(filenameEvidenceStrength('high'), 'medium', '文件名证据永不升级为 strong')
})

test('架构统一：identifyModel 的 family 与 confidence 都统一了（PHASE 10）', () => {
  const krea = identifyModel('Krea2-Turbo-fp8_v10.safetensors')
  assert.equal(krea.family, 'krea', 'family 已统一')
  assert.equal(krea.confidence, 'medium', 'PHASE 10：confidence 委托 registry，krea 是 known 架构 → medium')
  assert.equal(krea.hint, null, '没有搭配规则时 hint 必须为空对象语义的 null')

  const sdxl = identifyModel('Illustrious-XL-v2.0.safetensors')
  assert.equal(sdxl.family, 'sdxl')
  assert.equal(sdxl.confidence, 'medium', 'PHASE 10：纯文件名命中只给 medium')
  assert.ok(sdxl.hint)
})

test('架构统一：能力标签不参与架构判断（反向也不成立）', () => {
  // 名字里只有用途词、没有架构词 → unknown，不会因为「文生图」被当成某个架构
  const probe = resolveArchitecture('txt2img_helper.safetensors')
  assert.equal(probe.architecture, ARCHITECTURE.UNKNOWN)
  assert.equal(probe.known, false)
})

test('架构统一：文件名命中多个架构时保留冲突，不做猜测', () => {
  const probe = resolveArchitecture('anima-sdxl-hybrid.safetensors')
  assert.equal(probe.conflict, true)
  assert.equal(probe.architecture, ARCHITECTURE.UNKNOWN, '冲突时不许挑一个当结论')
  assert.equal(probe.known, false)
  assert.ok(probe.warnings.some((w) => /冲突/.test(w)))
  assert.equal(inferModelFamily('anima-sdxl-hybrid.safetensors'), 'unknown')
})

test('架构统一：异常输入安全降级，不抛错也不编架构', () => {
  for (const input of [null, undefined, 42, {}, [], Symbol.raw]) {
    const probe = resolveArchitecture(input)
    assert.equal(probe.architecture, ARCHITECTURE.UNKNOWN)
    assert.equal(probe.known, false)
    assert.equal(inferModelFamily(input), 'unknown')
  }
})

test('架构统一：规则源覆盖全部已知架构，没有遗漏也没有多余', () => {
  const covered = new Set([...PROFILED_ARCHITECTURES, ...UNPROFILED_KNOWN_ARCHITECTURES])
  const known = KNOWN_ARCHITECTURES.filter((a) => a !== ARCHITECTURE.UNKNOWN)
  for (const architecture of known) {
    assert.ok(covered.has(architecture), `${architecture} 必须在架构注册表里有明确归类`)
  }
  assert.equal(covered.size, known.length, '注册表不许出现 KNOWN_ARCHITECTURES 之外的架构')
})

// ─────────────────────────────────────────────────────────────────────
// 2. unknown 安全处理：不再静默回退 stable_diffusion
// ─────────────────────────────────────────────────────────────────────

test('unknown 安全：pickCompatible 不把未知架构映射成 stable_diffusion', () => {
  const got = pickCompatible({ text_encoders: ['t1'], vae: ['v1'] }, 'totally-unknown.safetensors')
  assert.equal(got.family, 'unknown')
  assert.equal(got.clipType, '')
  assert.notEqual(got.clipType, 'stable_diffusion')
  assert.ok(got.warnings.some((w) => /没有拿 stable_diffusion 之类的默认值硬套/.test(w)))
})

test('unknown 安全：未知架构也不拿文件夹第一个编码器 / VAE 充数', () => {
  const got = pickCompatible({ text_encoders: ['first.safetensors'], vae: ['first_vae.safetensors'] }, 'totally-unknown.safetensors')
  assert.equal(got.clip, '')
  assert.equal(got.vae, '')
})

test('unknown 安全：strict 下未知架构仍然报错，且文案保留三选一解决路径', () => {
  assert.throws(
    () => pickCompatible({ text_encoders: ['t1'], vae: ['v1'] }, 'totally-unknown.safetensors', { strict: true }),
    (error) => {
      assert.ok(error instanceof ComfyError)
      assert.equal(error.code, 'MODEL')
      assert.match(error.message, /认不出模型系列/)
      assert.match(error.message, /clipType/)
      assert.match(error.message, /mode="graph"/)
      assert.ok(error.message.includes(NO_FALLBACK_NOTE))
      return true
    },
  )
})

test('unknown 安全：unprofiled 架构的报错理由与「完全认不出」分开表达', () => {
  assert.throws(
    () => pickCompatible({ text_encoders: ['t1'], vae: ['v1'] }, 'anima-base-v1.0.safetensors', { strict: true }),
    (error) => {
      assert.match(error.message, /认得出是 anima 架构/)
      assert.match(error.message, /没有已知的文本编码器 \/ VAE 搭配规则/)
      assert.ok(!/从文件名认不出模型系列/.test(error.message), '不许把「认得出但没规则」说成「认不出」')
      assert.ok(error.message.includes(NO_FALLBACK_NOTE))
      return true
    },
  )
})

test('unknown 安全：buildTxt2Img 三件套缺 clipType 直接报错，不偷偷用 stable_diffusion', () => {
  assert.throws(
    () => buildTxt2Img({ unet: 'u.safetensors', clip: 'c.safetensors', vae: 'v.safetensors', prompt: 'p' }),
    (error) => error instanceof ComfyError
      && error.code === 'MODEL'
      && /不再?拿 stable_diffusion 兜底|不拿 stable_diffusion/.test(error.message),
  )
})

test('unknown 安全：buildImg2Img 同一条规则', () => {
  assert.throws(
    () => buildImg2Img({ unet: 'u.safetensors', clip: 'c.safetensors', vae: 'v.safetensors', imageName: 'src.png', prompt: 'p' }),
    (error) => error instanceof ComfyError && error.code === 'MODEL' && /clipType/.test(error.message),
  )
})

test('unknown 安全：显式给了 clipType 就正常出图（不制造全局阻断）', () => {
  const graph = buildTxt2Img({
    unet: 'u.safetensors', clip: 'c.safetensors', vae: 'v.safetensors', clipType: 'sdxl', prompt: 'p', negative: 'n',
  })
  assert.equal(graph[2].inputs.type, 'sdxl')
  assert.equal(Object.keys(graph).length, 9)
})

test('unknown 安全：整合包分支完全不受影响（自带 MODEL/CLIP/VAE）', () => {
  const graph = buildTxt2Img({ checkpoint: 'ck.safetensors', prompt: 'p', negative: 'n' })
  assert.equal(Object.keys(graph).length, 7)
  assert.equal(graph[1].class_type, 'CheckpointLoaderSimple')
  const img2img = buildImg2Img({ checkpoint: 'ck.safetensors', imageName: 'src.png', prompt: 'p', negative: 'n' })
  assert.equal(Object.keys(img2img).length, 8)
})

// ─────────────────────────────────────────────────────────────────────
// 3. 依赖选择信任边界
// ─────────────────────────────────────────────────────────────────────

test('依赖边界：文件名匹配只作候选发现，不宣称兼容', () => {
  // sdxl 是 profiled：文件名关键词能命中候选，但结果里没有任何 compatibilityVerified 之类的结论
  const got = pickCompatible(
    { text_encoders: ['clip_l.safetensors'], vae: ['sdxl_vae.safetensors'] },
    'Illustrious-XL-v2.0.safetensors',
  )
  assert.equal(got.clip, 'clip_l.safetensors')
  assert.equal(got.vae, 'sdxl_vae.safetensors')
  assert.equal(got.verified, undefined, '核心函数不许凭空多出「已验证」字段')
})

test('依赖边界：不是 profiled 的架构，即使文件名里带关键词也不自动选中', () => {
  // 文件名里含 sd15 关键词的编码器，遇到 anima（unprofiled）不该被选
  const got = pickCompatible(
    { text_encoders: ['clip_l.safetensors'], vae: ['v1-5_vae.safetensors'] },
    'anima-base-v1.0.safetensors',
  )
  assert.equal(got.clip, '')
  assert.equal(got.vae, '')
  assert.equal(got.clipType, '')
})

test('依赖边界：自动挑选优先选可推断配套的模型，跳过认不出架构的', () => {
  const got = resolveModels({
    diffusion_models: ['qwen_image_2.1_int8_convrot.safetensors', 'Illustrious-XL-v2.0.safetensors'],
    text_encoders: ['clip_l.safetensors'],
    vae: ['sdxl_vae.safetensors'],
  })
  assert.equal(got.unet, 'Illustrious-XL-v2.0.safetensors')
  assert.ok(got.warnings.some((w) => /跳过了「qwen_image_2\.1_int8_convrot\.safetensors」/.test(w)))
})

test('依赖边界：整个目录都不可解析时退回第一个，但依赖留空且不阻断', () => {
  const got = resolveModels({
    diffusion_models: ['totally-unknown.safetensors'],
    text_encoders: ['t1'],
    vae: ['v1'],
  })
  assert.equal(got.unet, 'totally-unknown.safetensors')
  assert.equal(got.clip, '')
  assert.equal(got.vae, '')
  assert.equal(got.clipType, '')
  // PHASE 11 目标三：1 条「为什么留空」+ 1 条「fallback 取第一个」= 2 条
  assert.equal(got.warnings.length, 2)
  assert.ok(got.warnings.some((w) => /没确定.*CLIPLoader\.type/.test(w)))
  assert.ok(got.warnings.some((w) => /fallback/.test(w)))
})

test('依赖边界：用户显式指定优先，但显式不等于已验证兼容', () => {
  const got = pickCompatible(
    { text_encoders: ['t1'], vae: ['v1'] },
    'totally-unknown.safetensors',
    { clip: 't1', vae: 'v1', clipType: 'stable_diffusion' },
  )
  assert.equal(got.clip, 't1')
  assert.equal(got.vae, 'v1')
  assert.equal(got.clipType, 'stable_diffusion')
  assert.equal(got.family, 'unknown', '用户指定了依赖，不代表架构被认出来了')
})

test('依赖边界：checkDependencies 对无搭配规则的架构不再报「（?）」半成品文案', () => {
  const issues = checkDependencies(
    { diffusion_models: ['anima-base-v1.0.safetensors'], text_encoders: ['e4e.safetensors'], vae: ['v.safetensors'] },
    { unet: 'anima-base-v1.0.safetensors' },
  )
  const clipIssue = issues.issues.find((i) => i.kind === 'clip')
  assert.ok(clipIssue, '必须有 clip 相关提示')
  assert.ok(!clipIssue.message.includes('（?）'), `不许出现占位的「（?）」：${clipIssue.message}`)
  assert.match(clipIssue.message, /没有已知的文本编码器搭配规则/)
  assert.equal(clipIssue.level, 'warn', '不升格成 error，避免制造全局阻断')
  assert.equal(issues.resolution.isCheckpoint, false)
})

test('依赖边界：profiled 架构的既有搭配提示保持原样', () => {
  const issues = checkDependencies(
    { diffusion_models: ['Illustrious-XL-v2.0.safetensors'], text_encoders: ['generic.safetensors'], vae: ['generic_vae.safetensors'] },
    { unet: 'Illustrious-XL-v2.0.safetensors' },
  )
  const clipIssue = issues.issues.find((i) => i.kind === 'clip')
  assert.match(clipIssue.message, /没有明显匹配 sdxl 的文本编码器（clip_l\/sdxl）/)
})

// ─────────────────────────────────────────────────────────────────────
// 4. 兼容回归：strict 三路径、graph 保留用户组件、工具约定不动
// ─────────────────────────────────────────────────────────────────────

test('回归：strict 认不出架构 + 显式给齐三项 → 可以出图', () => {
  const index = { diffusion_models: ['random_name'], text_encoders: ['t1'], vae: ['v1'] }
  const ok = resolveModels(index, { unet: 'random_name', clipType: 'stable_diffusion', clip: 't1', vae: 'v1', strict: true })
  assert.equal(ok.unet, 'random_name')
  assert.equal(ok.clipType, 'stable_diffusion')
  assert.equal(ok.clip, 't1')
  assert.equal(ok.vae, 'v1')
})

test('回归：strict 指定模型 + 配套齐全 → 不产生多余警告', () => {
  const got = resolveModels(
    { diffusion_models: ['Illustrious-XL-v2.0.safetensors'], text_encoders: ['clip_l.safetensors'], vae: ['sdxl_vae.safetensors'] },
    { unet: 'Illustrious-XL-v2.0.safetensors', strict: true },
  )
  assert.equal(got.clipType, 'sdxl')
  assert.equal(got.warnings.length, 0)
})

test('回归：strict 不点名时仍走自动默认，不触发严格闸门', () => {
  const got = resolveModels({ diffusion_models: ['Illustrious-XL-v2.0.safetensors'], text_encoders: ['clip_l.safetensors'], vae: ['sdxl_vae.safetensors'] }, { strict: true })
  assert.equal(got.unet, 'Illustrious-XL-v2.0.safetensors')
  assert.equal(got.clipType, 'sdxl')
})

test('回归：checkpoint 分支仍然一个名字就够，不要求 clip/vae', () => {
  const index = { diffusion_models: [], checkpoints: ['ck1.safetensors'], text_encoders: [], vae: [] }
  assert.deepEqual(resolveModels(index, { unet: 'ck1.safetensors' }), { checkpoint: 'ck1.safetensors', warnings: [] })
  assert.deepEqual(resolveModels(index), { checkpoint: 'ck1.safetensors', warnings: [] })
})

test('回归：flux / sd3 的双/三编码器提醒没有丢', () => {
  const flux = pickCompatible({ text_encoders: ['t5xxl_fp16.safetensors'], vae: ['ae.safetensors'] }, 'flux1-dev.safetensors')
  assert.ok(flux.warnings.some((w) => /双编码器/.test(w)))
  const sd3 = pickCompatible({ text_encoders: ['t5xxl_fp16.safetensors'], vae: ['v.safetensors'] }, 'sd3.5_large.safetensors')
  assert.ok(sd3.warnings.some((w) => /三编码器/.test(w)))
})

test('回归：CLIP_TYPES 白名单未变，非法 type 仍然报错带清单', () => {
  assert.deepEqual(CLIP_TYPES, ['stable_diffusion', 'sdxl', 'stable_cascade', 'sd3', 'flux', 'hunyuan_video'])
  assert.throws(
    () => pickCompatible({ text_encoders: ['t1'], vae: ['v1'] }, 'flux1-dev.safetensors', { clipType: 'nonsense' }),
    (error) => /CLIPLoader 类型「nonsense」不合法/.test(error.message) && /stable_diffusion, sdxl/.test(error.message),
  )
})

test('回归：allowedClipTypes 只影响校验，不改变推断结果', () => {
  const got = pickCompatible({ text_encoders: ['clip_l.safetensors'], vae: ['sdxl_vae.safetensors'] }, 'Illustrious-XL-v2.0.safetensors', {}, ['stable_diffusion', 'sdxl'])
  assert.equal(got.clipType, 'sdxl')
  assert.throws(
    () => pickCompatible({ text_encoders: ['t1'], vae: ['v1'] }, 'Illustrious-XL-v2.0.safetensors', {}, ['stable_diffusion']),
    /「sdxl」不合法/,
  )
})
