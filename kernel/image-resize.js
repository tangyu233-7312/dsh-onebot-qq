import path from 'node:path'
import { createRequire } from 'node:module'
import { imagePixelSize } from './format.js'

const require = createRequire(new URL('../index.js', import.meta.url))

/** 优先使用当前宿主提供的 sharp。 */
let sharpMod
export function getSharp() {
  if (sharpMod !== undefined) return sharpMod
  const candidates = []
  const configured = String(process.env.DSH_QQ_SHARP || '').trim()
  if (configured) candidates.push(configured)
  candidates.push('sharp')
  // DSH 自己装了一份 sharp（dsh 安装目录/node_modules/sharp）：从 dsh 可执行文件路径反推，
  // 避免硬编码安装路径（Linux / Windows / 自定义 prefix 都适用）。
  try {
    const argv1 = process.argv[1] ? path.resolve(process.argv[1]) : ''
    const marker = `${path.sep}@deepseek-ai${path.sep}dsh${path.sep}`
    const at = argv1.indexOf(marker)
    if (at >= 0) {
      candidates.push(path.join(argv1.slice(0, at + marker.length - 1), 'node_modules', 'sharp'))
      // npm 扁平安装时 sharp 也可能在宿主的同级 node_modules 下。
      candidates.push(createRequire(argv1).resolve('sharp'))
    }
  } catch { /* 推不出来就只试包名 */ }
  for (const cand of candidates) {
    try { sharpMod = require(cand); break } catch { /* 试下一个 */ }
  }
  if (sharpMod === undefined) sharpMod = null
  return sharpMod
}

// 普通入站沿用原来的尽力缩图。成品预览有明确的尺寸预算，无法确认尺寸时宁可跳过。
export async function shrinkImageForModel(buf, previewSide) {
  const maxSide = previewSide || 8000
  const fallback = () => {
    if (!previewSide) return buf
    const size = imagePixelSize(buf)
    return size?.w && size.h && Math.max(size.w, size.h) <= maxSide ? buf : null
  }
  const sharp = getSharp()
  if (!sharp) return fallback()
  try {
    const image = sharp(buf, previewSide ? {} : { limitInputPixels: false })
    const meta = await image.metadata()
    const side = Math.max(Number(meta.width) || 0, Number(meta.height) || 0)
    if (side <= maxSide) return buf
    const wide = (Number(meta.width) || 0) >= (Number(meta.height) || 0)
    const out = await image
      .resize(wide ? { width: maxSide } : { height: maxSide })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 88 })
      .toBuffer()
    return out.length && (previewSide || out.length < buf.length) ? out : fallback()
  } catch {
    return fallback()
  }
}
