/** 普通图、被引图与转发图共享下载/缩图路径；转发图另外限制数量、字节及耗时。 */
import fs from 'node:fs/promises'
import { detectImageMediaType } from './format.js'
import { renderPromptText } from './prompt-texts.js'
import { appendForwardStatus } from './forward-context.js'
import { mediaSource } from './media-cache.js'
import { beijingTime } from '../platform/device-time.js'

const FORWARD_IMAGE_LIMITS = Object.freeze({
  perImageBytes: 10 * 1024 * 1024, totalBytes: 24 * 1024 * 1024,
  downloadMs: 15000, totalMs: 45000,
})

function failure(reason) { return Object.assign(new Error(reason), { imageReason: reason }) }
function knownImage(buf) {
  return (buf[0] === 0xff && buf[1] === 0xd8)
    || (buf[0] === 0x89 && buf.slice(1, 4).toString() === 'PNG')
    || /^GIF8[79]a/.test(buf.slice(0, 6).toString())
    || (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP')
}

async function download(url, maxBytes, timeoutMs, fetchImpl) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))) })
  if (!response.ok) { await response.body?.cancel?.(); throw failure('图片下载失败') }
  const length = Number(response.headers?.get?.('content-length'))
  if (length > maxBytes) { await response.body?.cancel?.(); throw failure('图片体积超限') }
  if (!response.body?.getReader) {
    const buf = Buffer.from(await response.arrayBuffer())
    if (buf.length > maxBytes) throw failure('图片体积超限')
    return buf
  }
  const reader = response.body.getReader(), chunks = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) { await reader.cancel(); throw failure('图片体积超限') }
      chunks.push(Buffer.from(value))
    }
  } finally { reader.releaseLock() }
  return Buffer.concat(chunks, bytes)
}

/** 当前图、历史图和后台缓存只使用这一份溯源/下载逻辑。 */
export async function readIncomingImage(im, { onebot, ev, maxBytes = 10 * 1048576, timeoutMs = 15000,
  deadline = Infinity, validOnly = false, fetchImpl = fetch, now = Date.now } = {}) {
  const file = String(im.file || ''), url = String(im.url || '')
  let buf = null, reason = '图片下载失败或文件不可用'
  const attempt = async (fn) => {
    if (buf) return
    if (now() >= deadline) { reason = '图片处理超时'; return }
    try {
      const value = await fn()
      if (value?.length) {
        if (value.length > maxBytes) throw failure('图片体积超限')
        if (validOnly && !knownImage(value)) throw failure('下载内容不是有效图片')
        buf = value
      }
    } catch (error) {
      if (error.imageReason) reason = error.imageReason
      else if (/Timeout|Abort/.test(error.name || '')) reason = '图片下载超时'
    }
  }
  const readLocal = async (local) => {
    if (!local) return null
    const stat = await fs.stat(local)
    if (!stat.isFile()) return null
    if (stat.size > maxBytes) throw failure('图片体积超限')
    return fs.readFile(local)
  }
  const readUrl = (link) => /^https?:\/\//.test(String(link || ''))
    ? download(link, maxBytes, Math.min(timeoutMs, deadline - now()), fetchImpl) : null
  await attempt(() => readLocal(file))
  if (!buf && file && typeof onebot?.getFile === 'function') {
    let info = null
    await attempt(async () => {
      info = await onebot.getFile(file, { deadline })
      return now() < deadline ? readLocal(info?.file) : null
    })
    if (info?.url) await attempt(() => readUrl(info.url))
    if (!buf && typeof onebot?.getFileUrl === 'function') await attempt(async () => {
      const link = await onebot.getFileUrl(file, { groupId: ev?.isGroup ? ev.groupId : null, userId: ev?.sender?.qq ?? null, deadline })
      return now() < deadline ? readUrl(link) : null
    })
  }
  if (!buf) await attempt(() => readUrl(url))
  if (!buf?.length) throw failure(reason)
  return buf
}

export async function loadIncomingImages(ev, { onebot, tmp, shrink = async (buf) => buf, log = console,
  readGif, cache, images = ev.images || [], history, limits = {}, fetchImpl = fetch, now = Date.now,
  // 提示词渲染器（控制台「提示词」页可改）；不传就按出厂文案 —— 见 kernel/prompt-texts.js
  promptText = renderPromptText } = {}) {
  const cap = { ...FORWARD_IMAGE_LIMITS, ...limits }
  const deadline = now() + cap.totalMs
  // 历史图是可选材料。等待共享预取、协议查询、抽帧和缩图共用同一个截止点。
  // 超时只让本轮停止等待，不取消其他消息仍在使用的缓存任务。
  async function bounded(work) {
    if (!history) return work()
    const remaining = deadline - now()
    if (remaining <= 0) throw failure('图片处理超时')
    let timer
    try {
      const value = await Promise.race([
        work(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(failure('图片处理超时')), remaining) }),
      ])
      if (now() >= deadline) throw failure('图片处理超时')
      return value
    } finally { clearTimeout(timer) }
  }
  let usedBytes = 0
  const hashes = (ev._scratch['media:currentHashes'] ||= new Set())
  const historySeen = new Map()
  let historyMedia = 0, historyFrames = 0, skipped = 0, failed = 0
  for (const [index, im] of images.entries()) {
    const forwarded = !!im._forwardLabels?.length
    // 视频帧、当前图和引用图各有来源。不能因为先读到了视频就跳过用户指定的图片。
    if ((forwarded || history) && now() >= deadline) { im._forwardResult = { reason: '图片处理超时' }; if (history) { skipped++; failed++ } continue }
    const maxBytes = forwarded || history ? Math.min(cap.perImageBytes, cap.totalBytes - usedBytes) : Infinity
    if (maxBytes <= 0) { im._forwardResult = { reason: '图片总量超限' }; if (history) skipped++; continue }
    try {
      const loader = () => readIncomingImage(im, { onebot, ev, maxBytes, fetchImpl, now,
        timeoutMs: cap.downloadMs, deadline: forwarded || history ? deadline : Infinity, validOnly: forwarded || !!history })
      const stored = cache ? await bounded(() => cache.load(ev, im, index, loader)) : { bytes: await bounded(loader) }
      let buf = stored.bytes
      if (buf.length > maxBytes) throw failure('图片体积超限')
      // 按下载原始字节计预算，压缩后变小也不返还；不重复下载大图绕过总量上限。
      if (forwarded || history) usedBytes += buf.length
      const source = mediaSource(ev, im, index)
      const sourceMessageId = history || im._mediaSource ? source.messageId || ev.messageId : forwarded ? undefined : ev.messageId
      const origin = source.who + '(QQ:' + source.qq + ') 消息' + source.messageId + ' ' + beijingTime(source.at)
      let name = forwarded ? 'qq-forward:' + im._forwardLabels.join('、') : 'qq-image'
      if (history) {
        if (stored.hash && (hashes.has(stored.hash) || historySeen.has(stored.hash))) {
          ev.hint.push(promptText('incoming.duplicate', {
            origin, sharedWith: historySeen.get(stored.hash) || '本轮当前图片',
          }))
          continue
        }
        if (historyMedia >= history.maxMedia || historyFrames >= history.maxFrames) { skipped++; continue }
        name = 'qq-history:H' + (historyMedia + 1) + ' ' + origin
      }
      let gifPath = ''
      if (/^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1')) && typeof readGif === 'function') {
        // QQ 即使把 GIF 叫作 .jpg，也以真实文件头为准；在任何缩图/转码前保存原图。
        // 持久缓存不一定在侧车本地文件白名单内，始终在已放行的入站临时目录暂存。
        gifPath = tmp.file('incoming', '.gif')
        await bounded(() => fs.writeFile(gifPath, buf))
        let frames
        // 迟到的侧车回调不能再修改已经交给宿主的提示。
        const target = history ? { ...ev, hint: [], _scratch: { ...ev._scratch } } : ev
        try {
          frames = await bounded(() => readGif(target, { file: gifPath, bytes: buf, name, cache, hash: stored.hash,
            history: history ? { ...history, timeoutMs: Math.max(1, deadline - now()) } : undefined,
            frameLimit: history ? Math.max(0, history.maxFrames - historyFrames) : undefined }))
          if (history) {
            ev.hint.push(...target.hint)
            if (target._scratch.historyUncertain) ev._scratch.historyUncertain = true
            ev._scratch['gif-read:history-count'] = target._scratch['gif-read:history-count']
          }
        } catch (error) {
          if (history && error.imageReason === '图片处理超时') throw error
          if (history) ev._scratch.historyUncertain = true
          log.warn?.('入站 GIF 抽帧异常，保留原图')
          ev.hint.push(promptText('incoming.gifFramesFailed'))
        }
        if (forwarded && now() >= deadline) throw failure('图片处理超时')
        if (frames?.length) {
          ev.imagePaths.push(gifPath)
          ev.imageParts.push(...frames.map((part) => ({ ...part,
            sourceMessageId })))
          if (history) { historyMedia++; historyFrames += frames.length; if (stored.hash) historySeen.set(stored.hash, name) }
          else if (stored.hash) hashes.add(stored.hash)
          if (forwarded) im._forwardResult = { ok: true }
          continue
        }
      }
      buf = await bounded(() => shrink(buf))
      if (forwarded && now() >= deadline) throw failure('图片处理超时')
      const mediaType = detectImageMediaType(buf)
      const ext = mediaType === 'image/png' ? 'png' : mediaType === 'image/gif' ? 'gif' : mediaType === 'image/webp' ? 'webp' : 'jpg'
      const tmpPath = gifPath || tmp.file('incoming', '.' + ext)
      if (!gifPath) await bounded(() => fs.writeFile(tmpPath, buf))
      ev.imageParts.push({ mediaType, data: buf.toString('base64'), name,
        sourceMessageId })
      if (history) { historyMedia++; historyFrames++; if (stored.hash) historySeen.set(stored.hash, name) }
      else if (stored.hash) hashes.add(stored.hash)
      ev.imagePaths.push(tmpPath)
      if (forwarded) im._forwardResult = { ok: true }
    } catch (error) {
      if (history) { skipped++; failed++; ev.hint.push(promptText('incoming.historyFailed', { reason: error.imageReason || '文件不可用' })) }
      if (forwarded) im._forwardResult = { reason: error.imageReason || '图片处理失败' }
      // 不把带签名的图片直链或文件内容写入日志。
      log.warn?.(`入站图片处理失败：${error.imageReason || '图片处理失败'}`)
    }
  }
  if (!history) appendForwardStatus(ev, promptText)
  return { candidates: images.length, media: historyMedia, frames: historyFrames, skipped, ...(failed ? { failed } : {}) }
}
