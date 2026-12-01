import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../index.js', import.meta.url))

/** 借用 DSH 自带的 sharp 将超长截图（单边 > 8000px）缩到附件限额内；拿不到 sharp 时原样返回。 */
let sharpMod
function getSharp() {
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
    if (at >= 0) candidates.push(path.join(argv1.slice(0, at + marker.length - 1), 'node_modules', 'sharp'))
  } catch { /* 推不出来就只试包名 */ }
  for (const cand of candidates) {
    try { sharpMod = require(cand); break } catch { /* 试下一个 */ }
  }
  if (sharpMod === undefined) sharpMod = null
  return sharpMod
}

export async function shrinkImageForModel(buf) {
  const MAX_SIDE = 8000
  const sharp = getSharp()
  if (!sharp) return buf
  try {
    const meta = await sharp(buf, { limitInputPixels: false }).metadata()
    const side = Math.max(Number(meta.width) || 0, Number(meta.height) || 0)
    if (side <= MAX_SIDE) return buf
    const wide = (Number(meta.width) || 0) >= (Number(meta.height) || 0)
    const out = await sharp(buf, { limitInputPixels: false })
      .resize(wide ? { width: MAX_SIDE } : { height: MAX_SIDE })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 88 })
      .toBuffer()
    return out.length && out.length < buf.length ? out : buf
  } catch {
    return buf
  }
}
