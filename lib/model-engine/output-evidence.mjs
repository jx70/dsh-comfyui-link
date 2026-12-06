/**
 * lib/model-engine/output-evidence.mjs —— 真实生成证据工厂（PHASE17）
 * ============================================================================
 * 职责：只在「History 明确成功 + 输出文件验证通过 + 关键指纹齐全」后，
 * 用 PHASE14–16 已有的 createVerificationEvidence 创建 generation 级证据。
 *
 * 硬约束：
 *   - 不创建第二套证据系统：底层仍走 createVerificationEvidence。
 *   - 不硬编码 generation.verified=true 绕过 Analyzer：本模块只产出「证据」，
 *     是否提升由 compatibility-analyzer 的 deriveEvidenceVerified + computeValidationLevel 决定。
 *   - 任一必要条件缺失 → 返回 {ok:false, reason}，绝不产出 complete 证据。
 *   - 证据来源固定 comfyui_execution、完整性 fixed complete，不接受调用方覆盖。
 */

import {
  EVIDENCE_TYPE,
  EVIDENCE_SOURCE,
  EVIDENCE_INTEGRITY,
  createVerificationEvidence,
} from './verification-evidence.mjs'
import { VALIDATION_LEVEL } from './validation-levels.mjs'

/** 必填字段检查。 */
function requiredString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * 从真实执行上下文创建 generation 证据。
 * @param {object} input 全部字段都必须来自真实执行结果，不得来自默认值或推测。
 * @returns {{ok:boolean, evidence?:object, reason?:string, missing?:string[]}}
 */
export function createGenerationEvidence(input = {}) {
  const src = input && typeof input === 'object' ? input : {}
  const missing = []
  if (!requiredString(src.promptId)) missing.push('promptId')
  if (!requiredString(src.modelFingerprint)) missing.push('modelFingerprint')
  if (!requiredString(src.workflowFingerprint)) missing.push('workflowFingerprint')
  if (!requiredString(src.outputFingerprint)) missing.push('outputFingerprint')
  if (src.outputFileExists !== true) missing.push('outputFileExists')
  const dims = src.dimensions && typeof src.dimensions === 'object' ? src.dimensions : {}
  if (!Number.isFinite(dims.width) || dims.width <= 0) missing.push('dimensions.width')
  if (!Number.isFinite(dims.height) || dims.height <= 0) missing.push('dimensions.height')
  if (!Number.isFinite(dims.batch) || dims.batch <= 0) missing.push('dimensions.batch')
  if (missing.length > 0) {
    return { ok: false, reason: `缺少真实生成证据的必要材料：${missing.join('、')}`, missing }
  }

  // 范围只声明 generation：这张证据只能证明「这一张图、这套指纹、这组参数」的生成事实。
  const evidenceScope = {
    model: false,
    dependency: false,
    workflow: false,
    generation: true,
    dimensions: {
      width: dims.width,
      height: dims.height,
      batch: dims.batch,
    },
    loadingPath: requiredString(src.loadingPath) ? src.loadingPath : null,
  }

  const evidence = createVerificationEvidence({
    evidenceId: requiredString(src.evidenceId) ? src.evidenceId : undefined,
    evidenceType: EVIDENCE_TYPE.GENERATION,
    integrity: EVIDENCE_INTEGRITY.COMPLETE,
    evidenceSource: EVIDENCE_SOURCE.COMFYUI_EXECUTION,
    validationLevel: VALIDATION_LEVEL.GENERATION_VERIFIED,
    modelIdentity: {
      filename: src.modelFilename ?? null,
      architecture: src.architecture ?? null,
      modelType: src.modelType ?? null,
    },
    modelFingerprint: src.modelFingerprint,
    architecture: src.architecture ?? null,
    workflowFingerprint: src.workflowFingerprint,
    runtimeFingerprint: src.runtimeFingerprint ?? null,
    comfyuiVersion: src.comfyuiVersion ?? null,
    verifiedAt: src.verifiedAt ?? null,
    evidenceScope,
    nodesFingerprint: src.nodesFingerprint ?? null,
    dependencyArchitectures: src.dependencyArchitectures ?? {},
    result: {
      promptId: src.promptId,
      nodeId: src.nodeId ?? null,
      outputFingerprint: src.outputFingerprint,
      outputFileExists: true,
      outputBytes: Number.isFinite(src.outputBytes) ? src.outputBytes : null,
      outputMediaType: src.outputMediaType ?? null,
      outputWidth: Number.isFinite(src.outputWidth) ? src.outputWidth : null,
      outputHeight: Number.isFinite(src.outputHeight) ? src.outputHeight : null,
      seed: Number.isFinite(src.seed) ? src.seed : null,
      steps: Number.isFinite(src.steps) ? src.steps : null,
      cfg: Number.isFinite(src.cfg) ? src.cfg : null,
      sampler: src.sampler ?? null,
      scheduler: src.scheduler ?? null,
      denoise: Number.isFinite(src.denoise) ? src.denoise : null,
    },
    invalidationConditions: [
      '模型指纹变化',
      '工作流指纹变化',
      '输出文件缺失或内容变化',
      '尺寸/batch/loadingPath 等范围参数变化',
    ],
    provenanceNote: src.provenanceNote ?? 'comfy_result 真实执行结果确认后自动创建',
  })
  return { ok: true, evidence }
}

/**
 * 把输出 probe/hash 结果填入 evidenceCurrent（供 PHASE16 内部证据上下文消费）。
 * 只接受真实观测值；没有取到的字段保持 null，绝不用默认值补齐。
 */
export function evidenceCurrentFromOutput(input = {}) {
  const src = input && typeof input === 'object' ? input : {}
  const dims = src.dimensions && typeof src.dimensions === 'object' ? src.dimensions : {}
  const current = {
    modelFingerprint: requiredString(src.modelFingerprint) ? src.modelFingerprint : null,
    workflowFingerprint: requiredString(src.workflowFingerprint) ? src.workflowFingerprint : null,
    runtimeFingerprint: requiredString(src.runtimeFingerprint) ? src.runtimeFingerprint : null,
    comfyuiVersion: requiredString(src.comfyuiVersion) ? src.comfyuiVersion : null,
    outputFingerprint: requiredString(src.outputFingerprint) ? src.outputFingerprint : null,
    outputFileExists: src.outputFileExists === true,
    dimensions: {
      width: Number.isFinite(dims.width) ? dims.width : null,
      height: Number.isFinite(dims.height) ? dims.height : null,
      batch: Number.isFinite(dims.batch) ? dims.batch : null,
    },
    loadingPath: requiredString(src.loadingPath) ? src.loadingPath : null,
    dependencyFingerprints: src.dependencyFingerprints ?? {},
    nodesFingerprint: requiredString(src.nodesFingerprint) ? src.nodesFingerprint : null,
    dependencyArchitectures: src.dependencyArchitectures ?? {},
  }
  return current
}

/**
 * 幂等证据键：同一 prompt_id + 同一输出指纹 + 同一工作流指纹视为同一条证据。
 * 重复查询不会生成互相矛盾的证据。
 */
export function evidenceKey(input = {}) {
  const s = input && typeof input === 'object' ? input : {}
  return [s.promptId ?? '', s.outputFingerprint ?? '', s.workflowFingerprint ?? ''].join('|')
}
