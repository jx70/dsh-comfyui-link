/**
 * lib/knowledge-migration.mjs —— 知识库从旧位置一次性迁移到独立存储根
 * ============================================================================
 * 旧位置：<ComfyUI output>/_dsh_meta/workflow-knowledge/（与 outputRoot 绑死）
 *         以及 <DSH_HOME>/comfyui-link/workflow-knowledge/（上一版默认根）
 * 新位置：<插件目录>/data/workflow-knowledge/
 *
 * 约定：
 *   · 仅当新根还没有任何档案（index.json 或 records/*.json）时才复制；
 *   · 只复制不删除 —— 旧目录原样留作备份，迁移失败明确抛错，不吞、不静默新建空库；
 *   · 不读插件源码、不碰 .tmp 残留；跨机时旧目录不存在就自然跳过。
 * ============================================================================
 */
import { copyFile, mkdir, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

const META_DIR = '_dsh_meta'
const KB_DIR = 'workflow-knowledge'
const INDEX_NAME = 'index.json'
const RECORDS_DIR = 'records'

async function isFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/** 目录里是否已有知识库数据（index.json 或至少一份 records/*.json） */
async function hasKnowledgeData(dir) {
  if (await isFile(join(dir, INDEX_NAME))) return true
  try {
    const names = await readdir(join(dir, RECORDS_DIR))
    return names.some((name) => name.endsWith('.json') && !name.startsWith('.'))
  } catch {
    return false
  }
}

/**
 * 把旧根下的知识库复制到新目录。返回 { migrated, count }。
 * legacyRoot 可以是单个候选根，也可以是按优先级排列的候选根数组（命中第一个有数据的）。
 * @param {{ targetDir: string, legacyRoot: string|string[] }} args
 */
export async function migrateLegacyKnowledge({ targetDir, legacyRoot } = {}) {
  const target = typeof targetDir === 'string' ? targetDir.trim() : ''
  const candidates = (Array.isArray(legacyRoot) ? legacyRoot : [legacyRoot])
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean)
  if (!target || candidates.length === 0) return { migrated: false, count: 0 }
  // 新根已有数据 → 绝不覆盖
  if (await hasKnowledgeData(target)) return { migrated: false, count: 0 }

  for (const legacy of candidates) {
    const clean = legacy.replace(/[\\/]+$/, '')
    // 候选本身可能就是知识库目录（如上一版默认根 <DSH_HOME>/comfyui-link/workflow-knowledge），
    // 也可能是 ComfyUI 输出根，其知识库在 <output>/_dsh_meta/workflow-knowledge/。
    const legacyNested = join(clean, META_DIR, KB_DIR)
    const legacyDir = await hasKnowledgeData(clean) ? clean : legacyNested
    if (legacyDir === target) continue
    if (!await hasKnowledgeData(legacyDir)) continue

    await mkdir(join(target, RECORDS_DIR), { recursive: true })
    let count = 0
    if (await isFile(join(legacyDir, INDEX_NAME))) {
      await copyFile(join(legacyDir, INDEX_NAME), join(target, INDEX_NAME))
      count += 1
    }
    let names
    try {
      names = await readdir(join(legacyDir, RECORDS_DIR))
    } catch (error) {
      if (error?.code === 'ENOENT') return { migrated: count > 0, count }
      throw error
    }
    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue
      await copyFile(join(legacyDir, RECORDS_DIR, name), join(target, RECORDS_DIR, name))
      count += 1
    }
    return { migrated: true, count }
  }
  return { migrated: false, count: 0 }
}
