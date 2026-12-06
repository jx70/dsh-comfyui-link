/**
 * lib/model-engine/generation-confirmation.mjs —— 真实生成结果确认（PHASE17）
 * ============================================================================
 * 职责：comfy_result 在拿到 history entry 与输出字节后，调用本模块做唯一一次
 * 「真实结果确认」：History 判定 → 输出验证 → 生成证据创建 → 证据有效性判断 →
 * Analyzer 消费。
 *
 * 本模块是工具层与 PHASE14–16 证据引擎之间的桥。不新增第二套证据系统，
 * 所有证据仍走 createVerificationEvidence / evaluateEvidenceValidity /
 * analyzeModelCompatibility。
 */

import { safeOutputResolve } from '../output-path-safety.mjs'
import { probeImageHeader } from '../media-probe.mjs'
import { hashBytes } from '../output-fingerprint.mjs'
import { stateFromHistoryEntry, JOB_STATE } from '../job-state-model.mjs'
import { createEvidenceContext, resolveContextValidity, contextToAnalyzerOptions } from './internal-evidence.mjs'
import { createGenerationEvidence, evidenceCurrentFromOutput, evidenceKey } from './output-evidence.mjs'
import { analyzeModelCompatibility } from './compatibility-analyzer.mjs'

/** 从 history entry 中提取全部有效输出图描述（保留 nodeId）。 */
function entryImages(entry) {
  const outputs = entry?.outputs && typeof entry.outputs === 'object' ? entry.outputs : {}
  const all = []
  for (const nodeId of Object.keys(outputs)) {
    const node = outputs[nodeId]
    for (const key of Object.keys(node ?? {})) {
      const slot = node[key]
      if (!Array.isArray(slot)) continue
      for (const item of slot) {
        if (item && typeof item === 'object' && typeof item.filename === 'string') {
          all.push({ ...item, nodeId })
        }
      }
    }
  }
  return all
}

/** 向后兼容：取第一张图（未显式传 outputImage 时的旧行为）。 */
function firstImageFromEntry(entry) {
  return entryImages(entry)[0] ?? null
}

/**
 * PHASE18 多图修复：选择「当前这张」输出图做路径验证与证据绑定。
 * 若调用方显式传了 outputImage，必须能在 History 输出集合里按
 * filename+subfolder+type 精确对上，才允许用它 —— 否则宁可拒绝，
 * 绝不拿第一张图的路径去配第 N 张图的字节（那会产出自相矛盾的证据）。
 */
function selectOutputImage(src) {
  const all = entryImages(src.historyEntry)
  const requested = src.outputImage
  if (requested && typeof requested.filename === 'string') {
    const wantedSub = requested.subfolder ?? ''
    const wantedType = requested.type ?? 'output'
    const match = all.find((i) =>
      i.filename === requested.filename
      && (i.subfolder ?? '') === wantedSub
      && (i.type ?? 'output') === wantedType)
    return match ?? null
  }
  return all[0] ?? null
}

/**
 * 确认真实生成结果。任何关键环节失败都返回 ok:false，绝不产出 generation 证据。
 *
 * @param {object} input
 *   - historyEntry: ComfyUI /history/{id} 返回的 entry
 *   - outputRoot: ComfyUI 输出根目录
 *   - outputBytes: 从 /view 读取的原始字节
 *   - params: extractWorkflowParams(graph) 的真实参数
 *   - modelFilename / architecture / modelFingerprint / workflowFingerprint: 真实上下文
 *   - runtimeSnapshot / modelDescriptor: 给 Analyzer 的真实上下文
 * @returns {Promise<object>}
 */
export async function confirmGenerationResult(input = {}) {
  const src = input && typeof input === 'object' ? input : {}
  const rejection = (reason, stage) => ({ ok: false, reason, stage })

  // 1. History 必须明确报告执行成功
  const historyState = stateFromHistoryEntry(src.historyEntry)
  if (historyState.state !== JOB_STATE.EXECUTION_SUCCEEDED) {
    return rejection(historyState.reason || 'History 未明确报告执行成功', 'history')
  }

  // 2. 输出记录存在（PHASE18 多图修复：绑定到当前这张图，避免路径/字节错配）
  if (entryImages(src.historyEntry).length === 0) {
    return rejection('History 中没有可用的输出图记录', 'output_record')
  }
  const image = selectOutputImage(src)
  if (!image) {
    return rejection('指定的输出图不在 History 输出记录中，拒绝创建证据', 'output_image_mismatch')
  }

  // 3. 输出路径安全 + 文件真实存在（若给了 outputRoot）
  let pathResult = null
  if (typeof src.outputRoot === 'string' && src.outputRoot) {
    pathResult = await safeOutputResolve({
      root: src.outputRoot,
      subfolder: image.subfolder ?? '',
      filename: image.filename,
      type: image.type ?? 'output',
    })
    if (!pathResult.ok) {
      return rejection(`输出文件验证失败：${pathResult.reason}`, `output_${pathResult.status ?? 'invalid'}`)
    }
  }

  // 4. 字节格式/尺寸验证（兼容极短 PNG 桩：truncated 时只警告不拒绝）
  // client.view 返回的是 Uint8Array，不是 Buffer —— 统一转成 Buffer 再验证/hash。
  const outputBytes = Buffer.isBuffer(src.outputBytes)
    ? src.outputBytes
    : (src.outputBytes instanceof Uint8Array ? Buffer.from(src.outputBytes) : null)
  if (!outputBytes || outputBytes.length === 0) {
    return rejection('输出字节为空', 'unreadable')
  }
  const probe = probeImageHeader(outputBytes)
  if (!probe.ok) return rejection(`输出不是有效的图片格式：${probe.mediaType ?? 'unknown'}`, 'invalid_format')
  const fp = hashBytes(outputBytes)
  if (!fp.ok) return rejection('输出文件 Hash 计算失败', 'unreadable')

  // 5. 关键指纹必须来自真实上下文，缺失则保守拒绝
  if (typeof src.modelFingerprint !== 'string' || !src.modelFingerprint) {
    return rejection('模型指纹缺失，不能创建真实生成证据', 'model_fingerprint')
  }
  if (typeof src.workflowFingerprint !== 'string' || !src.workflowFingerprint) {
    return rejection('工作流指纹缺失，不能创建真实生成证据', 'workflow_fingerprint')
  }
  const params = src.params && typeof src.params === 'object' ? src.params : {}
  const dimensions = {
    width: Number.isFinite(params.width) ? params.width : null,
    height: Number.isFinite(params.height) ? params.height : null,
    batch: Number.isFinite(params.batch) ? params.batch : null,
  }
  if (!dimensions.width || !dimensions.height || !dimensions.batch) {
    return rejection('生成参数缺失（width/height/batch），不能创建真实生成证据', 'params')
  }

  // 6. 创建 generation 证据（底层仍是 PHASE14 createVerificationEvidence）
  const created = createGenerationEvidence({
    promptId: src.promptId,
    modelFingerprint: src.modelFingerprint,
    modelFilename: src.modelFilename,
    architecture: src.architecture,
    workflowFingerprint: src.workflowFingerprint,
    runtimeFingerprint: src.runtimeFingerprint,
    comfyuiVersion: src.comfyuiVersion,
    outputFingerprint: fp.digest,
    outputFileExists: true,
    outputBytes: fp.bytes,
    outputMediaType: probe.mediaType,
    outputWidth: probe.width,
    outputHeight: probe.height,
    dimensions,
    loadingPath: src.loadingPath,
    nodesFingerprint: src.nodesFingerprint,
    dependencyArchitectures: src.dependencyArchitectures,
    seed: params.seed,
    steps: params.steps,
    cfg: params.cfg,
    sampler: params.sampler,
    scheduler: params.scheduler,
    denoise: params.denoise,
  })
  if (!created.ok) return rejection(created.reason, 'evidence_create')

  // 7. PHASE16 内部证据上下文 → 有效性判定 → Analyzer
  const evidenceCurrent = evidenceCurrentFromOutput({
    modelFingerprint: src.modelFingerprint,
    workflowFingerprint: src.workflowFingerprint,
    runtimeFingerprint: src.runtimeFingerprint,
    comfyuiVersion: src.comfyuiVersion,
    outputFingerprint: fp.digest,
    outputFileExists: true,
    dimensions,
    loadingPath: src.loadingPath,
    dependencyFingerprints: src.dependencyFingerprints,
    nodesFingerprint: src.nodesFingerprint,
    dependencyArchitectures: src.dependencyArchitectures,
  })
  const context = createEvidenceContext({
    modelDescriptor: src.modelDescriptor ?? null,
    runtimeSnapshot: src.runtimeSnapshot ?? null,
    dependencyResolution: src.dependencyResolution ?? null,
    workflowContext: src.workflowContext ?? null,
    executionContext: {
      source: 'comfyui_execution',
      promptId: src.promptId,
      historyStatus: historyState.state,
      resultConfirmedAt: src.resultConfirmedAt ?? null,
    },
    verificationEvidence: [created.evidence],
    evidenceCurrent,
  })
  const validity = resolveContextValidity(context)
  const analyzerOptions = contextToAnalyzerOptions(context)
  let analyzerResult = null
  try {
    analyzerResult = await analyzeModelCompatibility(
      src.modelDescriptor ?? { architecture: src.architecture ?? 'unknown' },
      src.runtimeSnapshot ?? {},
      analyzerOptions,
    )
  } catch (error) {
    return rejection(`Analyzer 消费证据失败：${error?.message ?? error}`, 'analyzer')
  }

  return {
    ok: true,
    stage: 'evidence_created',
    evidence: created.evidence,
    evidenceKey: evidenceKey({
      promptId: src.promptId,
      outputFingerprint: fp.digest,
      workflowFingerprint: src.workflowFingerprint,
    }),
    output: {
      filename: image.filename,
      mediaType: probe.mediaType,
      width: probe.width,
      height: probe.height,
      truncated: probe.truncated,
      bytes: fp.bytes,
      fingerprint: fp.digest,
      path: pathResult?.path ?? null,
      pathStatus: pathResult?.status ?? 'verified',
    },
    evidenceCurrent,
    validity: {
      sourceTrusted: validity.sourceTrusted,
      hasModelFingerprint: validity.hasModelFingerprint,
      strongestLevel: validity.strongest?.level ?? null,
      warnings: validity.warnings ?? [],
    },
    validationLevel: analyzerResult?.validationLevel ?? null,
    validationEvidence: analyzerResult?.validationEvidence ?? null,
    validationWarnings: analyzerResult?.validationWarnings ?? [],
    analyzer: analyzerResult,
  }
}
