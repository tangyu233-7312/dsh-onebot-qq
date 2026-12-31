/**
 * 原创表情包独立于共享图库。只有生图插件能交付字节，只有控制台能审核。
 * 缩图异步；缩图后复查权限、读取当前索引、提交变更之间不让出执行权。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { getSharp } from '../../kernel/image-resize.js'
import { imagePixelSize } from '../../kernel/format.js'
import { atomicWriteFileSync, readJsonFile } from '../../platform/atomic.js'
import { isInsidePath } from '../../platform/paths.js'
import { ORIGINAL } from './rotation.js'
import { originalsDir } from '../file-transfer/sources.js'

const CAP = 64, PER_CHAT = 16, MAX_BYTES = 640 * 1024
const CHAT = /^(group|private):\d{1,12}$/
const TAG = /^[\p{L}\p{N}]{2,12}$/u
const validTags = tags => Array.isArray(tags) && tags.length <= 3 &&
  tags.every(t => typeof t === 'string' && TAG.test(t) && !/^\d+$/.test(t) && t !== '随机' && t !== '随便')
const weightOK = n => [0.5, 1, 2, 4].includes(n)
const digest = buf => createHash('sha256').update(buf).digest('hex')
const stamp = () => randomBytes(12).toString('hex')
const unavailable = '原创图库不可用，请检查存储空间、目录和索引。固定图库可照常使用。'
const stale = '这张图已变化，请刷新后重试。'

// 没有 sharp 时仅接受尺寸和体积受限的静态 PNG，剔除文字、定位和其他附加块。
function plainPng(buf) {
  const size = imagePixelSize(buf)
  if (!size?.w || !size.h || Math.max(size.w, size.h) > 1536 || buf.length > MAX_BYTES) return
  const out = [buf.subarray(0, 8)]
  let pixels = false, count = 0
  for (let at = 8; at + 12 <= buf.length;) {
    const end = at + 12 + buf.readUInt32BE(at)
    const kind = buf.toString('latin1', at + 4, at + 8)
    if (++count > 512 || end > buf.length || kind === 'acTL' || (kind === 'IHDR') !== (at === 8)) return
    if ((kind === 'IHDR' && end-at !== 25) || (kind === 'IEND' && end-at !== 12)) return
    if (crc32(buf.subarray(at+4, end-4)) !== buf.readUInt32BE(end-4)) return
    if (['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(kind)) out.push(buf.subarray(at, end))
    if (kind === 'IDAT') pixels = true
    if (kind === 'IEND') return pixels ? Buffer.concat(out) : null
    at = end
  }
}

async function makeCopy(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || buf.length > 12 * 1024 * 1024) return
  const png = buf.toString('hex', 0, 8) === '89504e470d0a1a0a'
  const jpeg = buf.toString('hex', 0, 3) === 'ffd8ff'
  const webp = buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP'
  if (!png && !jpeg && !webp) return
  const sharp = getSharp()
  if (!sharp) return png ? plainPng(buf) : null
  const image = sharp(buf, { limitInputPixels: 16 * 1024 * 1024 })
  const meta = await image.metadata()
  if (meta.pages > 1 || Math.max(meta.width, meta.height) > 8192) return
  return image.rotate().resize(384, 384, { fit: 'inside', withoutEnlargement: true }).png().toBuffer()
}

function validRow(row) {
  return typeof row?.id === 'string' && /^A[A-F0-9]{8}$/.test(row.id) && typeof row.chat === 'string' && CHAT.test(row.chat)
    && /^[a-f0-9]{64}$/.test(row.hash) && /^[a-f0-9]{24}$/.test(row.revision)
    && Number.isSafeInteger(row.at) && Number.isSafeInteger(row.bytes) && row.bytes > 0 && row.bytes <= MAX_BYTES
    && typeof row.approved === 'boolean' && weightOK(row.weight) && validTags(row.tags) && (!row.approved || row.tags.length)
}

export function createOriginals(bot, cfg, fixedDir) {
  const dataDir = bot.core?.dataDir
  const dir = originalsDir(dataDir)
  const index = dir && path.join(dir, 'art.json')
  const file = row => path.join(dir, row.id + '.png')
  let cache, cacheKey, working = false, stopped = false, notice = ''
  const previews = new Map()
  bot.onDispose?.(() => { stopped = true; previews.clear() })
  const enabled = () => !stopped && cfg.enabled !== false && cfg.originals === true
  const allowed = key => enabled() && CHAT.test(key) && bot.allowedInGroup?.(key, 'sticker') !== false
  const scoped = (key, turn) => key === turn?.chatKey && allowed(key)
    && (!key.startsWith('private:') || !turn.subType || turn.subType === 'friend')

  function load() {
    if (!dir) throw new Error(unavailable)
    const folder = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (folder && !folder.isDirectory()) throw new Error(unavailable)
    const stat = fs.lstatSync(index, { throwIfNoEntry: false })
    if (!stat) return []
    if (!stat.isFile() || stat.size > 64 * 1024) throw new Error(unavailable)
    const key = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
    if (cache && key === cacheKey) return cache
    const data = readJsonFile(index)
    if (data?.version !== 1 || !Array.isArray(data.items) || data.items.length > CAP || !data.items.every(validRow)
      || new Set(data.items.map(r => r.id)).size !== data.items.length) throw new Error(unavailable)
    cacheKey = key
    return cache = data.items
  }

  function save(items) {
    atomicWriteFileSync(index, JSON.stringify({ version: 1, items }), { mode: 0o600 })
    cache = null
  }

  function readImage(row) {
    const source = file(row)
    const st = fs.lstatSync(source, { throwIfNoEntry: false })
    if (!st?.isFile() || st.size !== row.bytes || st.nlink !== 1) return null
    const bytes = fs.readFileSync(source)
    return digest(bytes) === row.hash ? bytes : null
  }

  function roomFor(chat) {
    const rows = load()
    if (rows.length >= CAP || rows.filter(r => r.chat === chat).length >= PER_CHAT) {
      notice = '原创图库或当前聊天已满。删除不需要的副本后可继续收图。'
      return null
    }
    return rows
  }

  async function capture(turn, chat, image) {
    if (working || !enabled()) return
    working = true
    try {
      if (!scoped(chat, turn)) return
      if (isInsidePath(fixedDir, dir) || isInsidePath(dir, fixedDir)) throw new Error(unavailable)
      if (!roomFor(chat)) return
      const bytes = await makeCopy(image)
      if (!scoped(chat, turn)) return
      if (!bytes?.length || bytes.length > MAX_BYTES) {
        notice = '最近一张候选的格式或大小不支持，已跳过。'
        return
      }
      const rows = roomFor(chat)
      const hash = digest(bytes)
      if (!rows || rows.some(r => r.chat === chat && r.hash === hash)) return
      const row = { id: 'A' + randomBytes(4).toString('hex').toUpperCase(), revision: stamp(), hash,
        chat, at: Date.now(), bytes: bytes.length, approved: false, tags: [], weight: 1 }
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(file(row), bytes, { flag: 'wx', mode: 0o600 })
      try { save([row, ...rows]) }
      catch (error) { fs.unlinkSync(file(row)); throw error }
      notice = ''
    } catch {
      notice = '最近一张候选未能保存，请检查图片格式和存储目录。'
      bot.log.warn('[表情] 原创候选未保存，不影响已发送的成品')
    } finally { working = false }
  }

  function available(key, turn) {
    if (!scoped(key, turn)) return []
    try {
      return load().filter(row => row.approved && row.chat === key).map(({ id, revision, tags, weight }) =>
        ({ [ORIGINAL]: dir, id, revision, file: id + '.png', tags: [...tags], tagged: true, weight }))
    } catch { return [] }
  }

  // 在发往协议端前再检查一次，拒绝跨聊、审核变化和同名文件替换。
  function checkSend(key, turn, hit) {
    try {
      const row = scoped(key, turn) && load().find(r => r.id === hit.id && r.chat === key && r.approved)
      if (row && row.revision === hit.originalRevision && file(row) === hit.path && readImage(row)) return
    } catch { /* 统一失败，避免暴露磁盘路径 */ }
    throw new Error('原创表情包已失效或本聊天无权使用，未发送。')
  }

  function summary(rows) {
    return { ok: true, enabled: enabled(), notice, capacity: CAP, perChat: PER_CHAT,
      items: rows.map(({ id, revision, chat, at, approved, tags, weight }) => ({
        id, revision, scope: (chat.startsWith('group:') ? '群聊' : '私聊') + ' · 尾号 ' + chat.split(':')[1].slice(-4),
        at, approved, tags: [...tags], weight, allowed: allowed(chat),
      })) }
  }

  function update({ op, id, revision, ticket, confirm, tags, weight }) {
    const rows = load()
    if (op === 'list') return summary(rows)
    const row = rows.find(r => r.id === id)
    if (!row || row.revision !== revision) return { ok: false, error: stale }
    if (op === 'preview') {
      const bytes = readImage(row)
      if (!bytes) return { ok: false, error: '副本缺失或内容已变化，无法预览。可删除该条目。' }
      const token = stamp()
      previews.set(id, { token, revision, until: Date.now() + 10 * 60000 })
      return { ok: true, ticket: token, src: 'data:image/png;base64,' + bytes.toString('base64') }
    }
    if (confirm !== true) return { ok: false, error: '请明确确认操作。' }
    let next
    if (op === 'delete') {
      next = rows.filter(r => r !== row)
      const owned = readImage(row)
      save(next)
      try { if (owned) fs.unlinkSync(file(row)) }
      catch (error) { save(rows); throw error }
      notice = owned ? '' : '只移除了失效条目。未删除内容不符的文件。'
    } else {
      const edit = { ...row, revision: stamp() }
      if (op === 'revoke' && row.approved) edit.approved = false
      else if (op === 'approve') {
        const preview = previews.get(id)
        if (!allowed(row.chat)) return { ok: false, error: '未启用原创库，或原聊天已禁止表情包。' }
        if (!preview || preview.until < Date.now() || preview.token !== ticket || preview.revision !== revision || !readImage(row)) {
          return { ok: false, error: '请先重新预览这张图再确认。' }
        }
        if (!validTags(tags) || !tags.length || !weightOK(weight)) {
          return { ok: false, error: '请填写 1～3 个情绪标签，每个 2～12 个字，不用符号或纯数字，并选择权重。' }
        }
        Object.assign(edit, { approved: true, tags: [...new Set(tags)], weight })
      } else return { ok: false, error: '操作不可用。' }
      next = rows.map(r => r === row ? edit : r)
      save(next)
    }
    previews.delete(id)
    return summary(next)
  }

  return { available, checkSend, capture, manage(payload) {
    try { return update(payload) }
    catch { return { ok: false, error: unavailable } }
  } }
}
