/**
 * test/workflow-engine-severity.test.mjs —— 工作包 B 独立回归
 *
 * 修复：validateWorkflow 合并结构诊断时读 d.level，但 inspector / format-adapter
 * 的诊断字段是 severity，导致 error/warning 诊断不进 issues、不影响 ok。
 *
 * 本文件只测 validateWorkflow 的诊断字段口径，与 repairWorkflow 无关。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { validateWorkflow, severityToIssueLevel } from '../lib/workflow-engine.mjs'
import { buildEdges } from '../lib/inspector.mjs'
import { parseWorkflow } from '../lib/format-adapter.mjs'

/** 一张带输出+采样器的最小正常图（保证除注入诊断外没有其他 error）。 */
function baseGraph() {
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'ckpt.safetensors' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['1', 1] } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: 'bad quality', clip: ['1', 1] } },
    4: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    5: {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0],
        seed: 1, steps: 20, cfg: 5, sampler_name: 'euler', scheduler: 'normal', denoise: 1,
      },
    },
    6: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    7: { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'out' } },
  }
}

/** 构造一张真实产生 error 级结构诊断的图：KSampler.latent_image 指向不存在的节点 99。 */
function graphWithErrorDiagnostic() {
  const g = baseGraph()
  g[5].inputs.latent_image = ['99', 0] // 断链 → DANGLING_LINK (warning)
  // 输出槽越界：SaveImage.images 指向节点 6 的第 9 号输出（VAEDecode 只有 1 个输出）→ error
  g[7].inputs.images = ['6', 9]
  return g
}

test('工作包 B：真实 error 级结构诊断（severity=error）进入 issues 且 ok=false', () => {
  const g = graphWithErrorDiagnostic()
  // 先确认 inspector 真的产生 error 级诊断（字段是 severity，不是 level）
  const edges = buildEdges(g)
  const errDiag = edges.diagnostics.find((d) => d.severity === 'error')
  assert.ok(errDiag, 'inspector 应产生至少一条 severity=error 的诊断')
  assert.equal(errDiag.level, undefined, 'inspector 诊断字段是 severity，不是 level')

  const v = validateWorkflow(g, null)
  assert.equal(v.ok, false, 'error 级结构诊断必须让 ok=false')
  assert.ok(
    v.issues.some((i) => i.kind === 'diagnostic' && i.level === 'error' && i.message === errDiag.message),
    'error 级诊断应原样进入 issues',
  )
})

test('工作包 B：warning 级结构诊断进入 issues 但不误判为 error', () => {
  const g = baseGraph()
  g[5].inputs.latent_image = ['99', 0] // 断链 → DANGLING_LINK (warning)
  const edges = buildEdges(g)
  const warnDiag = edges.diagnostics.find((d) => d.severity === 'warning')
  assert.ok(warnDiag, 'inspector 应产生 severity=warning 诊断')

  const v = validateWorkflow(g, null)
  assert.ok(
    v.issues.some((i) => i.kind === 'diagnostic' && i.level === 'warn' && i.message === warnDiag.message),
    'warning 级诊断应以 warn 进入 issues',
  )
  assert.equal(v.ok, true, '仅有 warning 不应让 ok=false')
})

test('工作包 B：severityToIssueLevel 对 error/warning/info/未知值的映射', () => {
  // inspector / format-adapter 的真实字段 severity
  assert.equal(severityToIssueLevel({ severity: 'error', message: 'x' }), 'error')
  assert.equal(severityToIssueLevel({ severity: 'warning', message: 'x' }), 'warn')
  assert.equal(severityToIssueLevel({ severity: 'warn', message: 'x' }), 'warn')
  // info 及未知级别：不进 issues，绝不误判为 error
  assert.equal(severityToIssueLevel({ severity: 'info', message: 'x' }), null)
  assert.equal(severityToIssueLevel({ severity: 'something-else', message: 'x' }), null)
  // 兼容旧 level 字段（第三方诊断）
  assert.equal(severityToIssueLevel({ level: 'error', message: 'x' }), 'error')
  assert.equal(severityToIssueLevel({ level: 'warning', message: 'x' }), 'warn')
  // severity 优先于 level
  assert.equal(severityToIssueLevel({ severity: 'warning', level: 'error', message: 'x' }), 'warn')
  // 非法输入
  assert.equal(severityToIssueLevel(null), null)
  assert.equal(severityToIssueLevel({}), null)
})

test('工作包 B：没有结构诊断时，原有结果保持一致', () => {
  const g = baseGraph()
  const edges = buildEdges(g)
  assert.equal(edges.diagnostics.filter((d) => d.severity === 'error' || d.severity === 'warning').length, 0)
  const v = validateWorkflow(g, null)
  assert.equal(v.ok, true)
  assert.deepEqual(v.issues, [])
})

test('工作包 B：deps.issues 的 level 字段仍照常合入（不受 severity 修复影响）', () => {
  const g = baseGraph()
  const deps = { ok: false, issues: [{ kind: 'lora', level: 'error', message: 'LoRA 不存在' }] }
  const v = validateWorkflow(g, deps)
  assert.equal(v.ok, false)
  assert.ok(v.issues.some((i) => i.kind === 'lora' && i.level === 'error'))
})

test('工作包 B：format-adapter 产生的 warning 诊断也能被正确处理', () => {
  // UI 图经 parseWorkflow 转换，其 diagnostics 也是 severity 字段
  const ui = {
    nodes: [
      { id: 1, type: 'CheckpointLoaderSimple', title: 'ckpt', inputs: [], outputs: [{ name: 'MODEL', type: 'MODEL', links: [] }], widgets_values: ['ckpt.safetensors'] },
      { id: 7, type: 'SaveImage', title: 'save', inputs: [{ name: 'images', type: 'IMAGE', link: 1 }], outputs: [], widgets_values: ['out'] },
    ],
    links: [[1, '1', 0, 7, 0, 'IMAGE']], // from 节点 1 不存在于 UI nodes？存在；构造一个 link 指向不存在节点更直接
  }
  // 构造指向不存在节点的 link → format-adapter 产生 LINK_TABLE_MISMATCH / warning
  ui.links = [[1, '99', 0, 7, 0, 'IMAGE']]
  const parsed = parseWorkflow(ui)
  const warn = parsed.diagnostics.find((d) => d.severity === 'warning' || d.severity === 'error')
  assert.ok(warn, 'format-adapter 应产生诊断')
  // parseWorkflow 的诊断通过 inspectWorkflow 的 opts.diagnostics 合并进 profile.inspection.diagnostics，
  // 但 validateWorkflow 只接收 graph，不接收 parsed.diagnostics —— 这里验证 format-adapter 诊断字段口径。
  assert.equal(typeof warn.message, 'string')
  assert.ok(warn.severity === 'warning' || warn.severity === 'error')
})
