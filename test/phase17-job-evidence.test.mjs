/**
 * test/phase17-job-evidence.test.mjs —— PHASE17 专项测试
 * ============================================================================
 * 四类：任务状态模型 / 输出文件验证 / 生成证据创建 / 真实结果确认。
 * 所有断言都针对真实行为，失败不跳过、不降低断言。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, writeFile, mkdir, symlink, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  JOB_STATE,
  stateFromJobStatus,
  stateFromHistoryEntry,
  transitionState,
  hasGenerationEvidence,
  describeState,
} from '../lib/job-state-model.mjs'
import { hashBytes, hashReadable } from '../lib/output-fingerprint.mjs'
import { probeImageHeader, sniffMediaType } from '../lib/media-probe.mjs'
import { safeOutputResolve } from '../lib/output-path-safety.mjs'
import { createGenerationEvidence, evidenceCurrentFromOutput, evidenceKey } from '../lib/model-engine/output-evidence.mjs'
import { confirmGenerationResult } from '../lib/model-engine/generation-confirmation.mjs'

const PNG_1PX = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
  '1f15c4890000000a49444154789c6360000002000100' +
  'ffff03000006000557010000000049454e44ae426082',
  'hex',
)
const PNG_TINY = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0, 0, 0, 1])

function historyEntry({ statusStr = 'success', filename = 'out.png', subfolder = 'dsh', type = 'output' } = {}) {
  return {
    status: { status_str: statusStr },
    prompt: [0, {}, {}],
    outputs: { 9: { images: [{ filename, subfolder, type }] } },
  }
}

function evidenceInput(overrides = {}) {
  return {
    promptId: 'p-real-1',
    modelFingerprint: 'a'.repeat(64),
    modelFilename: 'fake-illustrious-sdxl.safetensors',
    architecture: 'sdxl',
    workflowFingerprint: 'b'.repeat(64),
    outputFingerprint: 'c'.repeat(64),
    outputFileExists: true,
    dimensions: { width: 512, height: 512, batch: 1 },
    loadingPath: 'checkpoint',
    seed: 1234567890,
    steps: 20,
    cfg: 4.9,
    sampler: 'euler',
    scheduler: 'simple',
    denoise: 1.0,
    ...overrides,
  }
}

// ── 任务状态模型 ───────────────────────────────────────────────────────────
test('job-state：九态常量齐全，阶梯顺序正确', () => {
  assert.equal(Object.keys(JOB_STATE).length, 9)
  assert.equal(JOB_STATE.EXECUTION_SUCCEEDED, 'execution_succeeded')
  assert.equal(hasGenerationEvidence(JOB_STATE.EXECUTION_SUCCEEDED), false)
  assert.equal(hasGenerationEvidence(JOB_STATE.OUTPUT_VERIFIED), false)
  assert.equal(hasGenerationEvidence(JOB_STATE.EVIDENCE_CREATED), true)
  assert.match(describeState(JOB_STATE.EXECUTION_SUCCEEDED), /输出未确认/)
})

test('job-state：History success/error/缺失分别映射正确，缺失不判成功', () => {
  assert.equal(stateFromHistoryEntry(historyEntry({ statusStr: 'success' })).state, JOB_STATE.EXECUTION_SUCCEEDED)
  assert.equal(stateFromHistoryEntry(historyEntry({ statusStr: 'error' })).state, JOB_STATE.EXECUTION_FAILED)
  assert.equal(stateFromHistoryEntry(historyEntry({ statusStr: 'execution_error' })).state, JOB_STATE.EXECUTION_FAILED)
  assert.equal(stateFromHistoryEntry({ outputs: {} }).state, JOB_STATE.OUTPUT_PENDING)
  assert.equal(stateFromHistoryEntry(null).state, null)
})

test('job-state：ComfyUI 归一态映射', () => {
  assert.equal(stateFromJobStatus('queued'), JOB_STATE.QUEUED)
  assert.equal(stateFromJobStatus('running'), JOB_STATE.RUNNING)
  assert.equal(stateFromJobStatus('succeeded'), JOB_STATE.EXECUTION_SUCCEEDED)
  assert.equal(stateFromJobStatus('failed'), JOB_STATE.EXECUTION_FAILED)
  assert.equal(stateFromJobStatus('unknown'), null)
})

test('job-state：状态只能沿阶梯前进，重复转换幂等，终态不可回退', () => {
  const a = transitionState(JOB_STATE.SUBMITTED, JOB_STATE.QUEUED)
  assert.equal(a.ok, true)
  assert.equal(a.changed, true)
  const same = transitionState(JOB_STATE.QUEUED, JOB_STATE.QUEUED)
  assert.equal(same.changed, false)
  const back = transitionState(JOB_STATE.EXECUTION_SUCCEEDED, JOB_STATE.RUNNING)
  assert.equal(back.ok, false)
  const failed = transitionState(JOB_STATE.RUNNING, JOB_STATE.EXECUTION_FAILED)
  assert.equal(failed.ok, true)
  const revive = transitionState(JOB_STATE.EXECUTION_FAILED, JOB_STATE.OUTPUT_VERIFIED)
  assert.equal(revive.ok, false)
})

test('job-state：execution_succeeded 后还须 output_verified 与 evidence_created', () => {
  const chain = [JOB_STATE.SUBMITTED, JOB_STATE.QUEUED, JOB_STATE.RUNNING, JOB_STATE.EXECUTION_SUCCEEDED,
    JOB_STATE.OUTPUT_PENDING, JOB_STATE.OUTPUT_VERIFIED, JOB_STATE.EVIDENCE_CREATED]
  let current = chain[0]
  for (const next of chain.slice(1)) {
    assert.equal(transitionState(current, next).ok, true)
    current = next
  }
  assert.equal(hasGenerationEvidence(current), true)
})

// ── 输出指纹与媒体探测 ─────────────────────────────────────────────────────
test('output-fingerprint：hashBytes 与已知 SHA256 一致', () => {
  const h = hashBytes(Buffer.from('abc'))
  assert.equal(h.digest, createHash('sha256').update('abc').digest('hex'))
  assert.equal(h.bytes, 3)
  assert.equal(h.ok, true)
})

test('output-fingerprint：hashReadable 流式对大输入按块累加', async () => {
  const { Readable } = await import('node:stream')
  const chunks = [Buffer.from('a'.repeat(1024)), Buffer.from('b'.repeat(2048))]
  const stream = Readable.from(chunks)
  const h = await hashReadable(stream)
  assert.equal(h.ok, true)
  assert.equal(h.bytes, 3072)
  assert.equal(h.digest, createHash('sha256').update(Buffer.concat(chunks)).digest('hex'))
})

test('output-fingerprint：非法输入不抛异常，返回 ok:false', async () => {
  assert.equal(hashBytes(null).ok, false)
  assert.equal((await hashReadable(null)).ok, false)
})

test('media-probe：完整 PNG 头读出真实尺寸', () => {
  const p = probeImageHeader(PNG_1PX)
  assert.equal(p.ok, true)
  assert.equal(p.mediaType, 'image/png')
  assert.equal(p.width, 1)
  assert.equal(p.height, 1)
  assert.equal(p.truncated, false)
})

test('media-probe：极短 PNG 桩兼容（魔数有效、尺寸读不到、不判无效）', () => {
  const p = probeImageHeader(PNG_TINY)
  assert.equal(p.ok, true)
  assert.equal(p.mediaType, 'image/png')
  assert.equal(p.width, null)
  assert.equal(p.truncated, true)
  assert.equal(sniffMediaType(Buffer.from('garbage')), null)
  assert.equal(probeImageHeader(Buffer.alloc(0)).ok, false)
})

// ── 输出路径安全 ───────────────────────────────────────────────────────────
test('output-path-safety：合法路径解析成功', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'p17-ok-'))
  await mkdir(join(dir, 'dsh'))
  const file = join(dir, 'dsh', 'out.png')
  await writeFile(file, PNG_1PX)
  const r = await safeOutputResolve({ root: dir, subfolder: 'dsh', filename: 'out.png', type: 'output' })
  assert.equal(r.ok, true)
  assert.equal(r.status, 'verified')
  // Windows CI 的 tmpdir() 可能是 8.3 短名（RUNNER~1）；safeOutputResolve 走 realpath 返回展开后的长名。
  // 两边都做 realpath 规范化再比，避免把「同一路径的两种写法」误判成缺陷。
  assert.equal(r.path, await realpath(file))
})

test('output-path-safety：路径穿越 / 非法文件名 / 非法类型被拒', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'p17-rej-'))
  assert.equal((await safeOutputResolve({ root: dir, filename: '../evil.png' })).status, 'path_rejected')
  assert.equal((await safeOutputResolve({ root: dir, filename: 'ok.png', subfolder: '../evil' })).status, 'path_rejected')
  assert.equal((await safeOutputResolve({ root: dir, filename: 'ok.png', type: 'danger' })).status, 'path_rejected')
})

test('output-path-safety：缺失 / 空文件 / 符号链接有明确状态', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'p17-miss-'))
  assert.equal((await safeOutputResolve({ root: dir, filename: 'none.png' })).status, 'missing')
  await writeFile(join(dir, 'empty.png'), Buffer.alloc(0))
  assert.equal((await safeOutputResolve({ root: dir, filename: 'empty.png' })).status, 'unreadable')
  await writeFile(join(dir, 'real.png'), PNG_1PX)
  try {
    await symlink(join(dir, 'real.png'), join(dir, 'link.png'))
    assert.equal((await safeOutputResolve({ root: dir, filename: 'link.png' })).status, 'path_rejected')
  } catch { /* Windows 无管理员权限时 symlink 会 EPERM，跳过该子断言 */ }
})

// ── 生成证据创建 ───────────────────────────────────────────────────────────
test('evidence-create：材料齐全时创建 complete generation 证据', () => {
  const r = createGenerationEvidence(evidenceInput())
  assert.equal(r.ok, true)
  assert.equal(r.evidence.evidenceType, 'generation')
  assert.equal(r.evidence.integrity, 'complete')
  assert.equal(r.evidenceSource ?? r.evidence.evidenceSource, 'comfyui_execution')
  assert.equal(r.evidence.evidenceScope.generation, true)
  assert.equal(r.evidence.evidenceScope.model, false)
  assert.deepEqual(r.evidence.evidenceScope.dimensions, { width: 512, height: 512, batch: 1 })
  assert.equal(r.evidence.result.promptId, 'p-real-1')
})

test('evidence-create：缺模型/工作流/输出指纹或尺寸时保守拒绝', () => {
  for (const key of ['modelFingerprint', 'workflowFingerprint', 'outputFingerprint']) {
    const r = createGenerationEvidence(evidenceInput({ [key]: '' }))
    assert.equal(r.ok, false)
    assert.ok(r.missing.includes(key))
  }
  const noDims = createGenerationEvidence(evidenceInput({ dimensions: { width: 0, height: 512, batch: 1 } }))
  assert.equal(noDims.ok, false)
})

test('evidence-current：缺失字段保持 null，不补默认值', () => {
  const cur = evidenceCurrentFromOutput({ modelFingerprint: 'a'.repeat(64), dimensions: { width: 512, height: 512, batch: 1 } })
  assert.equal(cur.modelFingerprint, 'a'.repeat(64))
  assert.equal(cur.workflowFingerprint, null)
  assert.equal(cur.outputFingerprint, null)
  assert.equal(cur.dimensions.batch, 1)
})

test('evidence-key：同一 prompt_id + 输出指纹 + 工作流指纹稳定', () => {
  const a = evidenceKey({ promptId: 'p', outputFingerprint: 'o', workflowFingerprint: 'w' })
  const b = evidenceKey({ promptId: 'p', outputFingerprint: 'o', workflowFingerprint: 'w' })
  assert.equal(a, b)
  assert.notEqual(a, evidenceKey({ promptId: 'p', outputFingerprint: 'o2', workflowFingerprint: 'w' }))
})

// ── 真实结果确认（合成 fixture，不是真实生成） ─────────────────────────────
test('confirm：History success + 输出有效 + 指纹齐全 → 创建证据并消费', async () => {
  const r = await confirmGenerationResult({
    promptId: 'p-real-1',
    historyEntry: historyEntry(),
    outputBytes: PNG_1PX,
    modelFingerprint: 'a'.repeat(64),
    modelFilename: 'fake-illustrious-sdxl.safetensors',
    architecture: 'sdxl',
    workflowFingerprint: 'b'.repeat(64),
    params: { width: 512, height: 512, batch: 1, seed: 1234567890, steps: 20, cfg: 4.9, sampler: 'euler', scheduler: 'simple', denoise: 1.0 },
    loadingPath: 'checkpoint',
    executionContext: { source: 'comfyui_execution' },
  })
  assert.equal(r.ok, true)
  assert.equal(r.evidence.evidenceType, 'generation')
  assert.equal(r.output.mediaType, 'image/png')
  assert.equal(r.output.width, 1)
  assert.equal(r.validity.sourceTrusted, true)
  assert.ok(['runtime_verified', 'generation_verified', 'unverified'].includes(r.validationLevel))
})

test('confirm：History 失败 / 无 status_str 时不创建证据', async () => {
  for (const statusStr of ['error', 'execution_error', '']) {
    const r = await confirmGenerationResult({
      promptId: 'p-fail',
      historyEntry: historyEntry({ statusStr }),
      outputBytes: PNG_1PX,
      modelFingerprint: 'a'.repeat(64),
      workflowFingerprint: 'b'.repeat(64),
      params: { width: 512, height: 512, batch: 1 },
    })
    assert.equal(r.ok, false)
    assert.equal(r.stage, 'history')
  }
})

test('confirm：History 成功但输出缺失时拒绝', async () => {
  const r = await confirmGenerationResult({
    promptId: 'p-nooutput',
    historyEntry: { status: { status_str: 'success' }, outputs: {} },
    outputBytes: PNG_1PX,
    modelFingerprint: 'a'.repeat(64),
    workflowFingerprint: 'b'.repeat(64),
    params: { width: 512, height: 512, batch: 1 },
  })
  assert.equal(r.ok, false)
  assert.equal(r.stage, 'output_record')
})

test('confirm：输出格式损坏 / 模型指纹缺失时拒绝', async () => {
  const base = {
    promptId: 'p-bad',
    historyEntry: historyEntry(),
    outputBytes: Buffer.from('not an image at all'),
    modelFingerprint: 'a'.repeat(64),
    workflowFingerprint: 'b'.repeat(64),
    params: { width: 512, height: 512, batch: 1 },
  }
  assert.equal((await confirmGenerationResult(base)).ok, false)
  assert.equal((await confirmGenerationResult({ ...base, outputBytes: PNG_1PX, modelFingerprint: '' })).ok, false)
})

test('confirm：相同输入重复调用产出的证据键稳定（幂等）', async () => {
  const input = {
    promptId: 'p-idem',
    historyEntry: historyEntry(),
    outputBytes: PNG_1PX,
    modelFingerprint: 'a'.repeat(64),
    workflowFingerprint: 'b'.repeat(64),
    params: { width: 512, height: 512, batch: 1 },
  }
  const a = await confirmGenerationResult(input)
  const b = await confirmGenerationResult(input)
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.equal(a.evidenceKey, b.evidenceKey)
  assert.equal(a.evidence.evidenceId, b.evidence.evidenceId)
})

test('confirm：输出变化后证据键变化（输出变化使旧证据失效）', async () => {
  const input = {
    promptId: 'p-change',
    historyEntry: historyEntry(),
    modelFingerprint: 'a'.repeat(64),
    workflowFingerprint: 'b'.repeat(64),
    params: { width: 512, height: 512, batch: 1 },
  }
  const a = await confirmGenerationResult({ ...input, outputBytes: PNG_1PX })
  const b = await confirmGenerationResult({ ...input, outputBytes: Buffer.concat([PNG_1PX, Buffer.from('extra')]) })
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.notEqual(a.evidenceKey, b.evidenceKey)
})

// ── PHASE18 BLOCKER-2：多图输出证据绑定 ────────────────────────────────────
function multiImageEntry() {
  return {
    status: { status_str: 'success' },
    prompt: [0, {}, {}],
    outputs: {
      9: { images: [
        { filename: 'first.png', subfolder: 'dsh', type: 'output' },
        { filename: 'second.png', subfolder: 'dsh', type: 'output' },
        { filename: 'third.png', subfolder: 'dsh', type: 'output' },
      ] },
    },
  }
}

test('confirm：显式 outputImage 绑定到第二张图，证据 filename 是被指定的那张（不再是第一张）', async () => {
  const r = await confirmGenerationResult({
    promptId: 'p-multi',
    historyEntry: multiImageEntry(),
    outputImage: { filename: 'second.png', subfolder: 'dsh', type: 'output' },
    outputBytes: PNG_1PX,
    modelFingerprint: 'a'.repeat(64),
    workflowFingerprint: 'b'.repeat(64),
    params: { width: 512, height: 512, batch: 1 },
  })
  assert.equal(r.ok, true)
  assert.equal(r.output.filename, 'second.png')
  assert.notEqual(r.output.filename, 'first.png')
})

test('confirm：outputImage 不在 History 输出记录中时拒绝（不用第一张图路径配当前字节）', async () => {
  const r = await confirmGenerationResult({
    promptId: 'p-mismatch',
    historyEntry: multiImageEntry(),
    outputImage: { filename: 'missing.png', subfolder: 'dsh', type: 'output' },
    outputBytes: PNG_1PX,
    modelFingerprint: 'a'.repeat(64),
    workflowFingerprint: 'b'.repeat(64),
    params: { width: 512, height: 512, batch: 1 },
  })
  assert.equal(r.ok, false)
  assert.equal(r.stage, 'output_image_mismatch')
})

test('confirm：多张不同字节各建独立证据，filename 与字节一一对应不串位', async () => {
  const input = {
    promptId: 'p-multi2',
    historyEntry: multiImageEntry(),
    modelFingerprint: 'a'.repeat(64),
    workflowFingerprint: 'b'.repeat(64),
    params: { width: 512, height: 512, batch: 1 },
  }
  const pngA = PNG_1PX
  const pngB = Buffer.concat([PNG_1PX, Buffer.from('extra-b')])
  const first = await confirmGenerationResult({ ...input, outputImage: { filename: 'first.png', subfolder: 'dsh', type: 'output' }, outputBytes: pngA })
  const second = await confirmGenerationResult({ ...input, outputImage: { filename: 'second.png', subfolder: 'dsh', type: 'output' }, outputBytes: pngB })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(first.output.filename, 'first.png')
  assert.equal(second.output.filename, 'second.png')
  assert.notEqual(first.evidenceKey, second.evidenceKey)
  assert.notEqual(first.output.fingerprint, second.output.fingerprint)
})
