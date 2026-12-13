/** k124 探针：验证通用节点编辑器相关的静态接线与字段覆盖（不启动 GUI）。 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const client = await readFile(join(root, 'client.js'), 'utf8')
const store = await readFile(join(root, 'lib/workspace-store.mjs'), 'utf8')
const index = await readFile(join(root, 'index.js'), 'utf8')

assert.match(client, /function editableFieldsOf\(node\)/, '通用字段推导函数')
assert.match(client, /EDITABLE_SCHEMAS/, '采样器/加载器/文本/LoRA 等字段 schema')
assert.match(client, /function fieldOptions\(field, sources, current\)/, '枚举下拉选项构造')
assert.match(client, /const selectable = editableFieldsOf\(node\)\.length > 0/, '节点图所有可改参节点可选中')
assert.match(client, /function NodeEditor\(/, '通用编辑器替代采样器专用编辑器')
assert.doesNotMatch(client, /h\(SamplerEditor,/, '旧采样器编辑器不再挂载')
assert.match(client, /h\(NodeEditor, \{/, '通用编辑器已挂载')
assert.match(client, /sources: \{[\s\S]*?samplers:[\s\S]*?schedulers:[\s\S]*?clipTypes:[\s\S]*?checkpoints:[\s\S]*?diffusion_models:[\s\S]*?vae:[\s\S]*?text_encoders:/, '枚举来源随编辑器传入')
assert.match(client, /function NodeEditor\(\{[^}]*stagedEdits[^}]*onStage[^}]*onSubmitAll/, '编辑器支持暂存修改并一并提交')
assert.match(client, /const stageEdit = React\.useCallback\(\(nodeId, edited\) =>/, '暂存单个节点修改')
assert.match(client, /edits: Object\.keys\(stagedEdits\)\.length \? stagedEdits : undefined,[\s\S]*?params/, '一并提交把 edits 与 LoRA params 放进同一次 POST')
assert.match(client, /onStage\(selectedEntry\[0\], buildEdited\(\)\)/, '保存按钮按 nodeId 存字段')
assert.match(store, /export function applyNodeEdits\(graph, edits\)/, '后端通用写回函数')
assert.match(index, /applyNodeEdits\(edited, payload\.edits\)/, 'submit 路由使用 applyNodeEdits')
assert.match(index, /applyWorkflowParams\(edited, payload\.params\)/, 'submit 路由串接 applyWorkflowParams（LoRA 增删走 params）')
assert.match(client, /function LoraEditor\(\{ t, loras, loraList, onLoraChange \}\)/, 'LoRA 列表编辑器是受控组件（草稿在视图层）')
assert.match(client, /h\(LoraEditor, \{[\s\S]*?loraList, onLoraChange \}\)/, 'LoRA 编辑器挂在节点参数面板内')
assert.doesNotMatch(client, /onLoraSubmit/, 'LoRA 不再单独提交')
assert.doesNotMatch(client, /wsApplyLora/, '独立「应用 LoRA」按钮已移除')
assert.match(client, /setLoraDraft\(\[\]\)/, 'LoRA 草稿只放本次新增，切图/提交后清空')
assert.match(client, /body\.params = \{ lora: normalizedLoraList\(\[\.\.\.loraListOf\(selected\.params\), \.\.\.loraDraft\]\) \}/, '提交时把已有 LoRA 与新增合并，避免删掉原有链')
assert.match(client, /const totalDirty = stagedCount \+ loraDirtyCount/, 'LoRA 新增项计入一并提交数量')
assert.doesNotMatch(client, /loraBaseline/, '不再用基线回填草稿')
assert.doesNotMatch(client, /h\(ParamEditor,/, '旧的整参数编辑器不再挂载')
assert.match(index, /clipTypes: enumOf\(clipInfo, 'type'\)/, '快照带 CLIPLoader 枚举')
assert.match(index, /modelFolders: modelFoldersByName/, '快照带模型文件夹真实值')
console.log('k124 probe: OK')
