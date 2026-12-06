/**
 * test/model-engine-v3.test.mjs —— 第三阶段工作包 A
 *   · safetensors header 安全读取（正常/异常/边界/路径安全）
 *   · tensor 结构特征识别（有实测依据的规则 + 不编造规则）
 *   · 多来源证据融合（一致/冲突/强证据优先/节点不确认架构）
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, rm, writeFile, symlink, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LIMITS,
  readHeaderLength,
  readSafetensorsHeader,
  resolveSafeModelPath,
} from '../lib/model-engine/safetensors-reader.mjs'
import { inspectTensors } from '../lib/model-engine/tensor-inspector.mjs'
import { detectModel, detectModelResult } from '../lib/model-engine/model-detector.mjs'
import { toJSON } from '../lib/model-engine/model-descriptor.mjs'
import { ARCHITECTURE, CONFIDENCE_LEVEL, EVIDENCE_SOURCE } from '../lib/model-engine/model-types.mjs'

/** 构造一个最小合法 safetensors 文件：8 字节长度 + JSON header + 少量假权重字节。 */
function encodeSafetensors(headerObj, { weightBytes = 16 } = {}) {
  const json = Buffer.from(JSON.stringify(headerObj), 'utf8')
  const len = Buffer.alloc(8)
  len.writeBigUInt64LE(BigInt(json.length))
  return Buffer.concat([len, json, Buffer.alloc(weightBytes, 1)])
}

/** 建一个临时模型目录（白名单根），返回 {root, cleanup}。 */
async function tempModelRoot() {
  const base = await mkdtemp(join(tmpdir(), 'dsh-st-test-'))
  const models = join(base, 'models')
  await mkdir(models)
  return { root: models, base, cleanup: () => rm(base, { recursive: true, force: true }) }
}

// ── safetensors 安全读取：正常 ─────────────────────────────────────────
test('safetensors：正常 header 读取，metadata 与 tensor 结构完整', async () => {
  const { root, cleanup } = await tempModelRoot()
  try {
    const buf = encodeSafetensors({
      __metadata__: { format: 'pt', note: 'x'.repeat(10) },
      'net.blocks.0.adaln_modulation_mlp.1.weight': { dtype: 'F32', shape: [320, 320], data_offsets: [0, 409600] },
    })
    await writeFile(join(root, 'a.safetensors'), buf)
    const r = await readSafetensorsHeader({ path: join(root, 'a.safetensors'), roots: [root] })
    assert.equal(r.ok, true, r.error)
    assert.equal(r.metadata.format, 'pt')
    assert.equal(r.tensors.length, 1)
    assert.equal(r.tensors[0].name, 'net.blocks.0.adaln_modulation_mlp.1.weight')
    assert.deepEqual(r.tensors[0].shape, [320, 320])
    assert.ok(r.meta.headerBytes > 0)
  } finally { await cleanup() }
})

test('safetensors：header 长度字段解析（little-endian uint64，超上限拒绝）', () => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(128n)
  assert.equal(readHeaderLength(b), 128)
  b.writeBigUInt64LE(BigInt(LIMITS.MAX_HEADER_BYTES + 1))
  assert.equal(readHeaderLength(b), null)
  b.writeBigUInt64LE(0n)
  assert.equal(readHeaderLength(b), null)
  assert.equal(readHeaderLength(Buffer.alloc(4)), null)
})

// ── 异常 header：不崩溃、保留文件名结果 ────────────────────────────────
test('safetensors：文件不存在 / 非 safetensors / 外部路径均安全拒绝', async () => {
  const { root, cleanup } = await tempModelRoot()
  try {
    let r = await readSafetensorsHeader({ path: join(root, 'missing.safetensors'), roots: [root] })
    assert.equal(r.ok, false); assert.match(r.error, /不存在/)
    await writeFile(join(root, 'not.txt'), 'x')
    r = await readSafetensorsHeader({ path: join(root, 'not.txt'), roots: [root] })
    assert.equal(r.ok, false); assert.match(r.error, /只接受/)
    r = await readSafetensorsHeader({ path: join(root, 'a.safetensors'), roots: [join(root, '..', 'other')] })
    assert.equal(r.ok, false); assert.match(r.error, /不存在|白名单/)
    r = await readSafetensorsHeader({ path: 'relative/a.safetensors', roots: [root] })
    assert.equal(r.ok, false); assert.match(r.error, /绝对路径/)
    r = await readSafetensorsHeader({ path: 'https://evil/a.safetensors', roots: [root] })
    assert.equal(r.ok, false); assert.match(r.error, /URL/)
  } finally { await cleanup() }
})

test('safetensors：header 长度超上限 / JSON 截断 / JSON 错误 / 顶层非对象', async () => {
  const { root, cleanup } = await tempModelRoot()
  try {
    // 长度超上限：只写 8 字节声称为超大，reader 应在分配前拒绝
    const huge = Buffer.alloc(8)
    huge.writeBigUInt64LE(BigInt(LIMITS.MAX_HEADER_BYTES + 1))
    await writeFile(join(root, 'huge.safetensors'), huge)
    let r = await readSafetensorsHeader({ path: join(root, 'huge.safetensors'), roots: [root] })
    assert.equal(r.ok, false); assert.match(r.error, /长度非法或超过上限/)

    // JSON 截断：声长度 200 但文件只写 8+20
    const trunc = Buffer.alloc(8)
    trunc.writeBigUInt64LE(200n)
    await writeFile(join(root, 'trunc.safetensors'), Buffer.concat([trunc, Buffer.from('{"a":1}', 'utf8')]))
    r = await readSafetensorsHeader({ path: join(root, 'trunc.safetensors'), roots: [root] })
    assert.equal(r.ok, false); assert.match(r.error, /截断/)

    // JSON 格式错误
    await writeFile(join(root, 'badjson.safetensors'), encodeSafetensorsRaw('{not json'))
    r = await readSafetensorsHeader({ path: join(root, 'badjson.safetensors'), roots: [root] })
    assert.equal(r.ok, false); assert.match(r.error, /JSON 格式错误/)

    // 顶层非对象
    await writeFile(join(root, 'array.safetensors'), encodeSafetensorsRaw('[1,2,3]'))
    r = await readSafetensorsHeader({ path: join(root, 'array.safetensors'), roots: [root] })
    assert.equal(r.ok, false); assert.match(r.error, /顶层不是对象/)
  } finally { await cleanup() }
})

/** 直接按原始 JSON 字符串构造 safetensors（便于制造坏 JSON）。 */
function encodeSafetensorsRaw(jsonText) {
  const json = Buffer.from(jsonText, 'utf8')
  const len = Buffer.alloc(8)
  len.writeBigUInt64LE(BigInt(json.length))
  return Buffer.concat([len, json, Buffer.alloc(8, 0)])
}

test('safetensors：tensor 结构异常 / 条目过多被安全处理并给 warning', async () => {
  const { root, cleanup } = await tempModelRoot()
  try {
    // 单个条目结构异常 + shape 维度超限
    const header = {
      good: { dtype: 'F32', shape: [1, 2], data_offsets: [0, 8] },
      bad: { dtype: 'F32', shape: 'nonsense', data_offsets: null },
      hugeShape: { dtype: 'F32', shape: Array.from({ length: 20 }, (_, i) => i), data_offsets: [8, 16] },
    }
    await writeFile(join(root, 'weird.safetensors'), encodeSafetensors(header))
    const r = await readSafetensorsHeader({ path: join(root, 'weird.safetensors'), roots: [root] })
    assert.equal(r.ok, true)
    assert.equal(r.tensors.length, 3)
    assert.ok(r.warnings.some((w) => /维度超过上限/.test(w)))
    assert.deepEqual(r.tensors.find((t) => t.name === 'bad').shape, [])
  } finally { await cleanup() }
})

test('safetensors：符号链接被拒绝（路径边界）', async () => {
  const { root, base, cleanup } = await tempModelRoot()
  try {
    const outside = join(base, 'outside.safetensors')
    await writeFile(outside, encodeSafetensors({ a: { dtype: 'F32', shape: [1], data_offsets: [0, 4] } }))
    const link = join(root, 'link.safetensors')
    try {
      await symlink(outside, link)
    } catch {
      return // 环境不支持符号链接（EPERM），与项目现有 skipped 测试一致
    }
    const r = await readSafetensorsHeader({ path: link, roots: [root] })
    assert.equal(r.ok, false)
    assert.match(r.error, /符号链接|不在允许/)
  } finally { await cleanup() }
})

test('safetensors 读取失败时不影响 detectModel 的文件名识别', async () => {
  const d = detectModel('anima-base-v1.0.safetensors', {
    safetensors: { ok: false, error: '文件不存在', warnings: [] },
  })
  assert.equal(d.architecture, ARCHITECTURE.ANIMA)
  assert.ok(d.compatibility.warnings.some((w) => /safetensors header 不可用/.test(w)))
})

// ── tensor 结构特征识别 ─────────────────────────────────────────────────
test('tensor 识别：anima / krea / sdxl 特征来自本机实测结构', () => {
  const anima = inspectTensors({
    tensors: ['net.blocks.0.adaln_modulation_mlp.1.weight', 'net.blocks.1.adaln_modulation_self_attn.1.weight', 'net.blocks.2.adaln_modulation_cross_attn.1.weight']
      .map((name) => ({ name, dtype: 'F32', shape: [1], data_offsets: [0, 1] })),
  })
  assert.equal(anima.architecture, ARCHITECTURE.ANIMA)
  assert.ok(anima.basis.includes('anima-base 实测'))

  const krea = inspectTensors({
    metadata: { _quantization_metadata: '{"layers":{}}' },
    tensors: ['blocks.0.attn.gate.weight', 'blocks.1.attn.wq.weight', 'blocks.2.attn.wo.weight']
      .map((name) => ({ name, dtype: 'F8', shape: [1], data_offsets: [0, 1] })),
  })
  assert.equal(krea.architecture, ARCHITECTURE.KREA)

  const sdxl = inspectTensors({
    tensors: [
      'conditioner.embedders.0.transformer.text_model.embeddings.position_ids',
      'conditioner.embedders.1.model.logit_scale',
      'model.diffusion_model.input_blocks.0.0.weight',
      'model.diffusion_model.transformer_blocks.0.attn1.to_q.weight',
    ].map((name) => ({ name, dtype: 'F32', shape: name.includes('to_q') ? [512, 512] : [320, 4, 3, 3], data_offsets: [0, 1] })),
  })
  assert.equal(sdxl.architecture, ARCHITECTURE.SDXL)
  assert.equal(sdxl.level, CONFIDENCE_LEVEL.MEDIUM) // 两条独立规则一致
})

test('tensor 识别：不认识的结构保持 unknown，不编造规则', () => {
  const u = inspectTensors({ tensors: [{ name: 'something_random', dtype: 'F32', shape: [1], data_offsets: [0, 1] }] })
  assert.equal(u.architecture, ARCHITECTURE.UNKNOWN)
  assert.equal(u.level, CONFIDENCE_LEVEL.LOW)
  assert.ok(u.warnings.some((w) => /未命中/.test(w)))
  const empty = inspectTensors({})
  assert.equal(empty.architecture, ARCHITECTURE.UNKNOWN)
})

// ── 多来源融合 ──────────────────────────────────────────────────────────
test('融合：文件名 + metadata 一致 → 提高可信度；冲突 → 保留冲突', () => {
  const agree = detectModel('anima-base-v1.0.safetensors', {
    safetensors: { ok: true, metadata: { architecture: 'anima' }, tensors: [], warnings: [] },
  })
  assert.equal(agree.architecture, ARCHITECTURE.ANIMA)
  assert.ok(agree.evidence.some((e) => e.source === EVIDENCE_SOURCE.METADATA && e.architecture === ARCHITECTURE.ANIMA))

  const conflict = detectModel('anima-base-v1.0.safetensors', {
    safetensors: { ok: true, metadata: { architecture: 'flux' }, tensors: [], warnings: [] },
  })
  assert.equal(conflict.architecture, ARCHITECTURE.UNKNOWN, '辅助证据冲突应保留 unknown')
  assert.ok(conflict.compatibility.warnings.some((w) => /辅助证据之间架构冲突/.test(w)))
})

test('融合：用户指定 + 文件名冲突 → 不被静默覆盖，保留冲突并降级', () => {
  const d = detectModel('anima-base-v1.0.safetensors', { userArchitecture: 'flux' })
  assert.equal(d.architecture, ARCHITECTURE.FLUX, '用户强证据不被文件名覆盖')
  assert.equal(d.confidence.level, CONFIDENCE_LEVEL.MEDIUM)
  assert.ok(d.compatibility.warnings.some((w) => /架构证据冲突/.test(w)))
  assert.ok(d.evidence.some((e) => e.source === EVIDENCE_SOURCE.USER && e.architecture === ARCHITECTURE.FLUX))
})

test('融合：tensor 特征与 metadata 冲突 → 记录冲突、降低可信度', () => {
  const d = detectModel('x.safetensors', {
    safetensors: {
      ok: true,
      metadata: { architecture: 'flux' },
      tensors: ['net.blocks.0.adaln_modulation_mlp.1.weight', 'net.blocks.1.adaln_modulation_self_attn.1.weight', 'net.blocks.2.adaln_modulation_cross_attn.1.weight']
        .map((name) => ({ name, dtype: 'F32', shape: [1], data_offsets: [0, 1] })),
      warnings: [],
    },
  })
  assert.equal(d.architecture, ARCHITECTURE.UNKNOWN)
  assert.ok(d.compatibility.warnings.some((w) => /辅助证据之间架构冲突/.test(w)))
  assert.ok(d.evidence.some((e) => e.source === EVIDENCE_SOURCE.TENSOR_SHAPE))
  assert.ok(d.evidence.some((e) => e.source === EVIDENCE_SOURCE.METADATA))
})

test('融合：ComfyUI 节点存在不确认架构；API 不可用不解释为不支持', () => {
  const withNode = detectModel('random-model.safetensors', {
    comfyuiRuntime: { nodes: ['AnimaLLLiteApply', 'KSampler'], models: ['a.safetensors'], available: true },
  })
  assert.equal(withNode.architecture, ARCHITECTURE.UNKNOWN, '有 AnimaLLLiteApply 节点也不能判成 anima')
  assert.ok(withNode.evidence.some((e) => e.source === EVIDENCE_SOURCE.COMFYUI && e.architecture === null))

  const apiFail = detectModel('anima-base.safetensors', {
    comfyuiRuntime: { available: false, error: '连接超时' },
  })
  assert.equal(apiFail.architecture, ARCHITECTURE.ANIMA, 'API 失败不影响文件名识别')
  assert.ok(apiFail.compatibility.warnings.some((w) => /ComfyUI 运行时信息不可用/.test(w)))
})

test('融合：anima 不自动绑定 qwen_image / VAE / 节点；能力不反推架构', () => {
  const d = detectModel('anima-base-v1.0.safetensors', {
    capabilityLabels: ['文生图', 'txt2img'],
    comfyuiRuntime: { nodes: ['AnimaLLLiteApply'], available: true },
    availableNodes: ['AnimaLLLiteApply'],
  })
  assert.equal(d.architecture, ARCHITECTURE.ANIMA)
  // requirements/dependencies 全部为空默认——本阶段不做依赖解析，绝不绑定 qwen_image
  assert.equal(d.requirements.textEncoder, null)
  assert.equal(d.requirements.vae, null)
  assert.equal(d.dependencies.textEncoder, null)
  assert.equal(d.dependencies.vae, null)
  assert.deepEqual(d.dependencies.loras, [])
  // availableNodes 只作为上下文记录，不等于 required nodes
  assert.deepEqual(d.requirements.nodes, ['AnimaLLLiteApply'])
  assert.ok(d.capabilities.includes('txt2img'))
})

test('融合：所有来源不可用 → unknown；证据完整保留；JSON 无损', () => {
  const d = detectModel('mystery.safetensors', {
    safetensors: { ok: false, error: '无', warnings: [] },
    comfyuiRuntime: { available: false, error: '离线' },
  })
  assert.equal(d.architecture, ARCHITECTURE.UNKNOWN)
  assert.equal(d.confidence.level, CONFIDENCE_LEVEL.LOW)
  assert.ok(d.evidence.length > 0)
  const r = detectModelResult('anima-base-v1.0.safetensors', {
    safetensors: { ok: true, metadata: { architecture: 'anima' }, tensors: [], warnings: [] },
  })
  for (const key of ['architecture', 'confidence', 'evidence', 'capabilities', 'warnings']) {
    assert.ok(Object.prototype.hasOwnProperty.call(r, key))
  }
  assert.deepEqual(toJSON(d), JSON.parse(JSON.stringify(toJSON(d))))
})
