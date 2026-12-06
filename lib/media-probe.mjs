/**
 * lib/media-probe.mjs —— 输出图片格式与尺寸探测（PHASE17）
 * ============================================================================
 * 职责：在生成证据创建前，确认「拿到的字节确实是声明格式的图片」，
 * 并尽量取出真实宽高，作为 evidenceScope.dimensions 的来源之一。
 *
 * 兼容约束：
 *   - 现有测试用 16 字节的极短 PNG 桩走成功路径；probe 只认魔数，
 *     尺寸读不到时返回 truncated:true、width/height:null，不判定为无效格式。
 *   - 不依赖 sharp / image-size 等外部依赖，纯 Node 手写头解析。
 */

/** 与 index.js 的 sniffMediaType 保持同口径的魔数识别。 */
export function sniffMediaType(bytes) {
  if (!bytes || bytes.length === undefined) return null
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 12 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif'
  return null
}

/** PNG：IHDR 从第 16 字节起存 width(4) + height(4)。 */
function pngSize(bytes) {
  if (bytes.length < 24) return null
  const isIhdr = bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
  if (!isIhdr) return null
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
  return { width, height }
}

/** JPEG：扫描 SOF0/SOF1/SOF2/SOF3/SOF5/SOF6/SOF7/SOF9/SOF10/SOF11/SOF13/SOF14/SOF15。 */
function jpegSize(bytes) {
  if (bytes.length < 4) return null
  let i = 2
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) { i += 1; continue }
    let marker = bytes[i + 1]
    while (marker === 0xff && i + 2 < bytes.length) { i += 1; marker = bytes[i + 1] }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
    if (marker === 0xd9 || marker === 0xda) break
    const len = bytes.readUInt16BE(i + 2)
    if (len < 2 || i + 2 + len > bytes.length) return null
    const sof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)
    if (sof && len >= 7) {
      const height = bytes.readUInt16BE(i + 5)
      const width = bytes.readUInt16BE(i + 7)
      if (width > 0 && height > 0) return { width, height }
    }
    i += 2 + len
  }
  return null
}

/**
 * 探测图片字节。
 * @returns {{ok:boolean, mediaType:string|null, width:number|null, height:number|null, byteLength:number, truncated:boolean}}
 */
export function probeImageHeader(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : (bytes instanceof Uint8Array ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null)
  const byteLength = buf ? buf.length : 0
  if (!buf || byteLength === 0) return { ok: false, mediaType: null, width: null, height: null, byteLength, truncated: false }
  const mediaType = sniffMediaType(buf)
  if (!mediaType) return { ok: false, mediaType: null, width: null, height: null, byteLength, truncated: false }
  let size = null
  try {
    if (mediaType === 'image/png') size = pngSize(buf)
    else if (mediaType === 'image/jpeg') size = jpegSize(buf)
  } catch { size = null }
  return {
    ok: true,
    mediaType,
    width: size?.width ?? null,
    height: size?.height ?? null,
    byteLength,
    truncated: size === null,
  }
}
