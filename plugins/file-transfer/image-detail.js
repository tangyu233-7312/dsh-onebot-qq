import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { getSharp } from '../../kernel/image-resize.js'
import { cqImage } from '../../platform/cq-file.js'
import { fileReadIdentity } from './read-consent.js'

const section = { group: '文件与图片', section: '局部看图与圈图' }
export const detailSchema = {
  zoomPerTurn: { ...section, type: 'int', default: 2, min: 0, max: 4, unit: '次', label: '每轮最多放大查看',
    hint: '画面不清时才按需裁切，局部通过宿主附件只给当前模型。与视频回看共用整轮画面预算。0 关闭，不影响圈图。' },
  zoomSide: { ...section, type: 'int', default: 1024, min: 384, max: 1600, unit: '像素', label: '局部预览长边上限',
    hint: '只影响模型看到的局部。调小更省视觉输入，过低可能看不清小字。不会凭空补出原图没有的细节。' },
  markEnabled: { ...section, type: 'bool', default: true, label: '允许在原图上圈出位置发回',
    hint: '仅限本轮可核实的静图。每轮最多一张，只发回本聊天，群内沿用生图权限。标记会保留整幅画面，不是打码。' },
}
function setting(cfg, key) {
  const field = detailSchema[key]
  const n = Number(cfg[key] ?? field.default)
  return Number.isInteger(n) && n >= field.min && n <= field.max ? n : field.default
}
const invalid = () => { throw new Error('位置须为九宫格 1–9 或原图千分比 x,y,宽,高，不能越界') }
function region(text) {
  if (/^[1-9]$/.test(text)) {
    const i = Number(text) - 1
    return [i % 3, Math.floor(i / 3), 1, 1].map(n => n / 3)
  }
  if (!/^\d{1,4}(?:\s*[,，]\s*\d{1,4}){3}$/.test(text)) invalid()
  const [x, y, w, h] = text.split(/[,，]/).map(Number)
  if (!w || !h || x + w > 1000 || y + h > 1000) invalid()
  return [x, y, w, h].map(n => n / 1000)
}

// SVG 只由已验证的数值生成，模型不能注入样式、标记或外部资源。
function rings(width, height, regions) {
  const weight = Math.max(2, Math.round(Math.min(width, height) / 210))
  const shapes = regions.map(([x, y, w, h]) => {
    const shape = 'cx="' + (x + w / 2) * width + '" cy="' + (y + h / 2) * height
      + '" rx="' + w * width / 2 + '" ry="' + h * height / 2 + '"'
    return '<ellipse ' + shape + ' stroke="white" stroke-width="' + (weight + 2) + '"/>'
      + '<ellipse ' + shape + ' stroke="#ef2132" stroke-width="' + weight + '"/>'
  }).join('')
  return Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" fill="none">' + shapes + '</svg>')
}

const MAX_PIXELS = 20000000
async function render(bytes, regions, mark, maxSide) {
  const sharp = getSharp()
  if (!sharp) throw new Error('宿主未提供图片处理能力，未查看或发图')
  const image = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'error' })
  const m = await image.metadata()
  if (!['jpeg', 'png', 'webp'].includes(m.format) || m.pages > 1 || !m.width || !m.height
      || Math.max(m.width, m.height) > 24000 || m.width * m.height > MAX_PIXELS) invalid()
  const [width, height] = m.orientation >= 5 ? [m.height, m.width] : [m.width, m.height]
  image.rotate().timeout({ seconds: 6 }).flatten({ background: '#ffffff' })
  if (mark) {
    const scale = Math.min(1, 4096 / Math.max(width, height))
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale))
    image.resize(w, h, { fit: 'fill' }).composite([{ input: rings(w, h, regions) }])
  } else {
    const [x, y, w, h] = regions[0]
    const left = Math.floor(x * width), top = Math.floor(y * height)
    const box = { left, top, width: Math.min(width, Math.ceil((x + w) * width)) - left,
      height: Math.min(height, Math.ceil((y + h) * height)) - top }
    const side = Math.min(maxSide, 2 * Math.max(box.width, box.height))
    image.extract(box).resize(side, side, { fit: 'inside' })
  }
  const data = await image.jpeg({ quality: mark ? 90 : 88, chromaSubsampling: '4:4:4' }).toBuffer()
  if (!data.length || data.length > (mark ? 6 : 2) * 1048576) throw new Error('处理结果过大')
  return data
}

// 不按用户输入的任意路径读图。严格复核本次落盘文件和字节，超长图有未过期原件时可用原件。
async function readVerified(file, hash, signal) {
  const handle = await fs.open(file, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || !stat.size || stat.size > 12 * 1048576) throw new Error('图片过大')
    const bytes = Buffer.allocUnsafe(stat.size)
    const { bytesRead } = await handle.read(bytes)
    signal.throwIfAborted()
    if (bytesRead !== stat.size || createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error('素材变更')
    return bytes
  } finally { await handle.close() }
}

const refused = reason => ({ ok: false, visualStatus: 'unavailable', reason, sent: false })
export function setupImageDetails(bot, { resolve, revoked }) {
  const budgets = new WeakMap()
  let working = false
  return async (args, turn, exec) => {
    const mark = args.mark !== undefined
    const spec = mark ? args.mark : args.zoom
    if (mark && args.zoom !== undefined || typeof spec !== 'string' || spec.length > 120 || !mark && args.text)
      return refused('zoom 只查看局部，不与 mark 或 text 同用。圈图发回用 mark。')
    const slots = spec.split(/[;；]/)
    if (slots.length > (mark ? 3 : 1)) return refused('每次只查看一个局部，圈图最多三个位置')
    const regions = slots.map(s => region(s.trim()))
    const target = turn.chatKey
    const file = String(args.file || '')
    const request = String(turn.senderQq || '')
    const inputs = turn._inputs || [turn]
    const item = inputs.flatMap(input => input.imageDetails || []).find(row =>
      row.path === file && row.source.chatKey === target && request && row.requester === request)
    if (!item || target !== args.target || !turn._hasAnchor || !turn.sessionId || turn.awakeEpoch || turn.alarmId
        || !['at', 'keyword', 'quote', 'private', 'followup'].includes(turn.wakeKind))
      return refused('只限本聊天当前提问者本轮已读的直发或引用静图，请重新引用需要查看的图片。')
    const key = turn._effects ?? turn
    const budget = budgets.get(key) ?? { zooms: 0, marked: false }
    budgets.set(key, budget)
    const signal = AbortSignal.any([AbortSignal.timeout(8000), ...(exec?.signal ? [exec.signal] : [])])
    const side = setting(bot.cfg, 'zoomSide')
    const active = () => !signal.aborted && !turn._finished && !turn._effects?.closed
      && bot.currentTurn() === turn && bot.dsh.sessionOf(target) === turn.sessionId && bot.cfg.enabled !== false
      && !revoked(target, item.requestId) && !revoked(target, item.source.messageId)
      && (mark ? bot.cfg.markEnabled !== false && bot.allowedInGroup(target, 'image')
        : setting(bot.cfg, 'zoomPerTurn') > 0 && budget.zooms <= setting(bot.cfg, 'zoomPerTurn') && side <= setting(bot.cfg, 'zoomSide'))
    if (!active()) return refused('图片已失效或本聊天关闭了该能力')
    if (working) return refused('图片处理暂忙，请先使用已有信息')
    if (mark) {
      if (budget.marked) return refused('本轮已尝试过圈图，不重复发送')
    } else {
      if (budget.zooms >= setting(bot.cfg, 'zoomPerTurn') || bot.shared.claimZoomFrame?.(turn) === false)
        return refused('本轮画面额度不足或正在回看视频')
      budget.zooms++
    }
    working = true
    let before, original, output, written
    function unchanged(file, identity) {
      const now = fileReadIdentity(resolve(file))
      return now.path === identity.path && now.bytes === identity.bytes && now.mtime === identity.mtime && now.ctime === identity.ctime
    }
    const stillValid = () => {
      try {
        return active() && unchanged(file, before) && (!output || unchanged(output, written))
          && (!original || bot.shared.mediaCache.originalFor(item.source, item.originalHash) === original && resolve(original) === original)
      } catch { return false }
    }
    const prepare = async () => {
      before = fileReadIdentity(resolve(file))
      const shown = await readVerified(before.path, item.hash, signal)
      if (item.originalHash) original = bot.shared.mediaCache?.originalFor(item.source, item.originalHash)
      const bytes = original ? await readVerified(resolve(original), item.originalHash, signal) : shown
      const data = await render(bytes, regions, mark, side)
      if (!stillValid()) return null
      if (mark) return { data }
      const preview = await bot.llm.prepareImage(turn.sessionId, { name: '图片局部', mediaType: 'image/jpeg', data }, signal)
      const ref = preview?.attachment
      if (!ref?.attachmentId || !(ref.width > 0 && ref.height > 0 && ref.width <= side && ref.height <= side)) return null
      return { preview: ref }
    }
    let ready
    try {
      let abort
      try {
        const stop = new Promise(resolve => {
          abort = () => resolve(null)
          signal.addEventListener('abort', abort, { once: true })
        })
        ready = await Promise.race([prepare(), stop])
      } finally { signal.removeEventListener('abort', abort) }
      if (!ready || !stillValid()) return refused('未取得有效画面，可能已取消、超时或宿主不支持。未发图。')
      if (!mark) return { ok: true, visualStatus: 'available', sent: false, preview: ready.preview,
        note: '此局部仅供查看，未发给 QQ。圈图请按整张原图定位。' }
      output = bot.core.tmp.file('incoming', '.jpg')
      await fs.writeFile(output, ready.data, { flag: 'wx', mode: 0o600, signal })
      written = fileReadIdentity(output)
    } catch (error) {
      if (output && error.code !== 'EEXIST') await fs.unlink(output).catch(() => {})
      return refused('未能安全处理该静图，请核对来源、原图尺寸和宿主图片能力。未发图。')
    } finally { working = false }
    try {
      if (budget.marked || !stillValid()) return refused('图片已失效，未发图')
      budget.marked = true
      const result = await bot.sendMedia(target, cqImage(output), String(args.text || '').trim(), {
        groupCapability: 'image', turnCtx: turn,
        onSending() { if (!stillValid()) throw new Error('圈图已取消，未发送') },
      })
      return { ok: true, sent: true, messageId: result.messageId }
    } finally { await fs.unlink(output).catch(() => {}) }
  }
}
