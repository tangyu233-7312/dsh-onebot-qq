/** 普通图、被引图与转发图共享下载/缩图路径；转发图另外限制数量、字节及耗时。 */
import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { detectImageMediaType, promptSpeakerName } from './format.js'
import { renderPromptText } from './prompt-texts.js'
import { appendForwardStatus } from './forward-context.js'
import { imageSlots, mediaSource } from './media-cache.js'
import { mediaValue } from './media-settings.js'
import { beijingTime } from '../platform/device-time.js'

function describeSources(ev, images, selfId, promptText) {
  const current = imageSlots(ev.rawSegments)
  const quoted = imageSlots(ev._scratch.replyRawSegments)
  const notes = []
  for (const n of current.missing) notes.push(`本条第${n}张缺少地址，未读`)
  for (const n of quoted.missing) notes.push(`引用第${n}张缺少地址，未读`)
  function record(image, index, result) {
    const source = image._mediaSource
    if (image._forwardLabels && !source && index >= current.positions.length) return
    const n = source ? quoted.positions[source.index] || (source.index ?? 0) + 1 : current.positions[index] || index + 1
    const kind = image._followupLabel || (source
      ? (selfId && String(source.qq) === String(selfId) ? '引用机器人发的图' : '引用')
      : '本条')
    if (!source && images.length === 1 && !notes.length && result.ok && ev.imageParts.length === 1) return
    const from = source && /^-?\d+$/.test(String(source.messageId)) ? '消息' + source.messageId : ''
    const label = image._followupLabel ? kind : `${kind}${from}第${n}张`
    notes.push(label + (result.ok ? `已加载，路径序号${ev.imagePaths.length}` : '未读，' + result.reason))
  }
  function finish() {
    if (!notes.length) return
    const hint = promptText('incoming.sourceStatus', { msgId: ev.messageId ?? '-', notes: notes.join('；') })
    if (hint) ev.hint.push(hint)
  }
  return { record, finish }
}

function failure(reason) { return Object.assign(new Error(reason), { imageReason: reason }) }
// 入站预取早于唤醒判定。只随本条事件保留失败的下载进度，前台接续，不能另起一轮重试。
const failedReads = new WeakMap()
const transientCodes = new Set(['EAI_AGAIN', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])
function transient(error) {
  const code = error?.cause?.code || error?.code
  return error?.retryable === true || error?.name === 'TimeoutError' || transientCodes.has(code)
    || (!code && error instanceof TypeError && error.message === 'fetch failed')
}

function knownImage(buf) {
  return (buf[0] === 0xff && buf[1] === 0xd8)
    || (buf[0] === 0x89 && buf.slice(1, 4).toString() === 'PNG')
    || /^GIF8[79]a/.test(buf.slice(0, 6).toString())
    || (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP')
}

async function download(url, maxBytes, timeoutMs, fetchImpl) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))) })
  const length = Number(response.headers?.get?.('content-length'))
  if (!response.ok || length > maxBytes) {
    const error = failure(response.ok ? '图片体积超限' : '图片下载失败')
    error.retryable = [408, 500, 502, 503, 504].includes(response.status) && !response.headers?.get?.('retry-after')
    try { await response.body?.cancel?.() } catch { /* 释放连接失败不能改变拒绝或超限的判定 */ }
    throw error
  }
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
      if (bytes > maxBytes) {
        try { await reader.cancel() } catch { /* 体积超限优先 */ }
        throw failure('图片体积超限')
      }
      chunks.push(Buffer.from(value))
    }
  } finally { reader.releaseLock() }
  return Buffer.concat(chunks, bytes)
}

/** 当前图、历史图和后台缓存只使用这一份溯源/下载逻辑。 */
export async function readIncomingImage(im, { onebot, ev, config, maxBytes = 10 * 1048576,
  timeoutMs = mediaValue(config, 'imageDownloadSec') * 1000, deadline = Infinity,
  validOnly = false, fetchImpl = fetch, now = Date.now, prefetch = false } = {}) {
  const file = String(im.file || ''), url = String(im.url || '')
  const key = JSON.stringify([file, url])
  const previous = failedReads.get(ev)?.get(key)
  // 预取为磁盘缓存设置了体积上限，正常收图有更大的额度时仍按本轮许可读取。
  const prior = previous?.reason === '图片体积超限' && maxBytes > previous.maxBytes ? null : previous
  deadline = Math.min(deadline, previous?.deadline ?? now() + timeoutMs)
  const seen = new Set()
  let buf = null, reason = prior?.reason || '图片下载失败或文件不可用'
  let retry = prior?.retry, used = previous?.used || 0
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
      if (error?.imageReason) reason = error.imageReason
      else if (/Timeout|Abort/.test(error?.name || '')) reason = '图片下载超时'
    }
  }
  const readLocal = async (local) => {
    if (!local) return null
    const stat = await fs.stat(local)
    if (!stat.isFile()) return null
    if (stat.size > maxBytes) throw failure('图片体积超限')
    return fs.readFile(local)
  }
  const readUrl = async (link, repeat = false) => {
    if (!/^https?:\/\//.test(String(link || '')) || (!repeat && seen.has(link))) return null
    seen.add(link)
    retry = null
    if (now() >= deadline) throw failure('图片下载超时')
    try {
      return await download(link, maxBytes, deadline - now(), fetchImpl)
    } catch (error) {
      if (transient(error)) retry = { link, at: now() }
      throw error
    }
  }
  if (!prior) await attempt(() => readLocal(file))
  if (!prior && !buf && file && typeof onebot?.getFile === 'function') {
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
  if (!prior && !buf && url) await attempt(() => readUrl(url))
  // 先走不同的可用来源，再补试临时失败的直链。重试不会再请求协议接口或重复保存附件。
  const retries = prefetch ? 0 : mediaValue(config, 'imageDownloadRetries')
  while (!buf && retry && used < retries && !ev?.stopped) {
    const ready = retry.at + mediaValue(config, 'imageRetryDelayMs')
    if (ready >= deadline || now() >= deadline) break
    const wait = ready - now()
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
    if (ev?.stopped || now() >= deadline) break
    used++
    await attempt(() => readUrl(retry.link, true))
  }
  if (!buf?.length) {
    if (ev && (file || url)) {
      if (!failedReads.has(ev)) failedReads.set(ev, new Map())
      failedReads.get(ev).set(key, { reason, retry, used, deadline, maxBytes })
    }
    throw failure(reason)
  }
  if (previous) failedReads.get(ev).delete(key)
  return buf
}

export async function loadIncomingImages(ev, { onebot, tmp, shrink = async (buf) => buf, log = console, config,
  readGif, cache, images = ev.images || [], history, limits = {}, fetchImpl = fetch, now = Date.now,
  // 提示词渲染器（控制台「提示词」页可改）；不传就按出厂文案 —— 见 kernel/prompt-texts.js
  promptText = renderPromptText } = {}) {
  if (!images.length && !history && !ev._scratch.forwardContext &&
      !ev.rawSegments?.some(seg => seg?.type === 'image') && !ev._scratch.replyRawSegments?.some(seg => seg?.type === 'image')) {
    return { candidates: 0, media: 0, frames: 0, skipped: 0 }
  }
  const cap = {
    perImageBytes: mediaValue(config, history ? 'historyImageMb' : 'forwardImageMb') * 1048576,
    totalBytes: mediaValue(config, history ? 'historyTotalMb' : 'forwardTotalMb') * 1048576,
    downloadMs: mediaValue(config, history ? 'historyDownloadSec' : 'imageDownloadSec') * 1000,
    totalMs: mediaValue(config, history ? 'historyImageSec' : 'forwardImageSec') * 1000, ...limits,
  }
  const report = history ? null : describeSources(ev, images, onebot?.selfId, promptText)
  const deadline = now() + cap.totalMs
  // 所有图片的预取、协议反查及下载共用单图时限。历史和转发图的抽帧、缩图另受整批时限约束。
  // 超时只让本轮停止等待，不取消其他消息仍在使用的缓存任务。
  async function bounded(work, end = timed ? deadline : Infinity) {
    if (end === Infinity) return work()
    const remaining = end - now()
    if (remaining <= 0) throw failure('图片处理超时')
    let timer
    try {
      const value = await Promise.race([
        work(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(failure('图片处理超时')), remaining) }),
      ])
      if (now() >= end) throw failure('图片处理超时')
      return value
    } finally { clearTimeout(timer) }
  }
  let usedBytes = 0, timed
  const hashes = (ev._scratch['media:currentHashes'] ||= new Set())
  const historySeen = new Map()
  let historyMedia = 0, historyFrames = 0, skipped = 0, failed = 0
  for (const [index, im] of images.entries()) {
    const forwarded = !!im._forwardLabels?.length
    timed = !!history || forwarded
    // 视频帧、当前图和引用图各有来源。不能因为先读到了视频就跳过用户指定的图片。
    if (timed && now() >= deadline) {
      if (history) { skipped++; failed++ } else im._forwardResult = { reason: '图片处理超时' }
      continue
    }
    const maxBytes = timed ? Math.min(cap.perImageBytes, cap.totalBytes - usedBytes) : Infinity
    if (maxBytes <= 0) {
      if (history) skipped++
      else im._forwardResult = { reason: '图片总量超限' }
      continue
    }
    try {
      const end = Math.min(now() + cap.downloadMs, timed ? deadline : Infinity)
      const loader = () => readIncomingImage(im, { onebot, ev, maxBytes, fetchImpl, now, config,
        timeoutMs: cap.downloadMs, deadline: end, validOnly: true })
      const stored = cache ? await bounded(() => cache.load(ev, im, index, loader), end) : { bytes: await bounded(loader, end) }
      let buf = stored.bytes
      if (buf.length > maxBytes) throw failure('图片体积超限')
      // 按下载原始字节计预算，压缩后变小也不返还；不重复下载大图绕过总量上限。
      if (timed) usedBytes += buf.length
      const source = history || im._mediaSource ? mediaSource(ev, im, index) : null
      const sourceMessageId = source ? source.messageId || ev.messageId : forwarded ? undefined : ev.messageId
      let name = forwarded ? 'qq-forward:' + im._forwardLabels.join('、') : 'qq-image'
      if (history) {
        const origin = promptSpeakerName(source.who) + '(QQ:' + source.qq + ') 消息' + source.messageId + ' ' + beijingTime(source.at)
        if (stored.hash && (hashes.has(stored.hash) || historySeen.has(stored.hash))) {
          ev.hint.push(promptText('incoming.duplicate', {
            origin, sharedWith: historySeen.get(stored.hash) || '本轮当前图片',
          }))
          continue
        }
        if (historyMedia >= history.maxMedia || historyFrames >= history.maxFrames) { skipped++; continue }
        name = 'qq-history:H' + (historyMedia + 1) + ' ' + origin
      }
      let tmpPath, frames
      if (/^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1')) && typeof readGif === 'function') {
        // QQ 即使把 GIF 叫作 .jpg，也以真实文件头为准；在任何缩图/转码前保存原图。
        // 持久缓存不一定在侧车本地文件白名单内，始终在已放行的入站临时目录暂存。
        tmpPath = tmp.file('incoming', '.gif')
        await bounded(() => fs.writeFile(tmpPath, buf))
        // 迟到的侧车回调不能再修改已经交给宿主的提示。
        const target = timed ? { ...ev, hint: [], _scratch: { ...ev._scratch } } : ev
        try {
          frames = await bounded(() => readGif(target, { file: tmpPath, bytes: buf, name, cache, hash: stored.hash,
            history: history ? { ...history, timeoutMs: Math.max(1, deadline - now()) } : undefined,
            frameLimit: history ? Math.max(0, history.maxFrames - historyFrames) : undefined }))
          if (timed) {
            ev.hint.push(...target.hint)
            if (target._scratch.historyUncertain) ev._scratch.historyUncertain = true
            const countKey = history ? 'gif-read:history-count' : 'gif-read:count'
            ev._scratch[countKey] = target._scratch[countKey]
          }
        } catch (error) {
          if (timed && error.imageReason === '图片处理超时') throw error
          if (history) ev._scratch.historyUncertain = true
          log.warn?.('入站 GIF 抽帧异常，保留原图')
          ev.hint.push(promptText('incoming.gifFramesFailed'))
        }
      }
      if (!frames?.length) {
        buf = await bounded(() => shrink(buf))
        const mediaType = detectImageMediaType(buf)
        if (!tmpPath) {
          const ext = mediaType === 'image/png' ? 'png' : mediaType === 'image/gif' ? 'gif' : mediaType === 'image/webp' ? 'webp' : 'jpg'
          tmpPath = tmp.file('incoming', '.' + ext)
          await bounded(() => fs.writeFile(tmpPath, buf))
        }
        frames = [{ mediaType, data: buf.toString('base64'), name }]
      }
      // 一个原件可能有多张采样画面。路径、来源、计数和成功提示只登记一次。
      if (timed && now() >= deadline) throw failure('图片处理超时')
      for (const frame of frames) ev.imageParts.push({ ...frame, sourceMessageId })
      if (history) { historyMedia++; historyFrames += frames.length; if (stored.hash) historySeen.set(stored.hash, name) }
      else if (stored.hash) hashes.add(stored.hash)
      ev.imagePaths.push(tmpPath)
      // 只登记本次确实附上的直发、直接引用或已核实追问静图。不给历史、转发、表情和视频帧派生权限。
      if (!history && !forwarded && !im.isSticker && !tmpPath.endsWith('.gif') && !ev._scratch.awakeDelta
          && ev.sender?.qq && /^-?[1-9]\d*$/.test(ev.messageId) && /^-?[1-9]\d*$/.test(sourceMessageId)
          && stored.bytes.length <= 12 * 1048576) {
        const shrunk = buf !== stored.bytes
        const grants = ev._scratch.imageDetails ??= []
        const { chatKey, messageId, index: slot } = source || mediaSource(ev, im, index)
        grants.push({ path: tmpPath, source: { chatKey, messageId, index: slot },
          requestId: String(ev.messageId), requester: String(ev.sender.qq),
          hash: (!shrunk && stored.hash) || createHash('sha256').update(buf).digest('hex'),
          originalHash: shrunk ? stored.hash : undefined })
      }
      if (forwarded) im._forwardResult = { ok: true }
      report?.record(im, index, { ok: true })
    } catch (error) {
      if (history) { skipped++; failed++; ev.hint.push(promptText('incoming.historyFailed', { reason: error.imageReason || '文件不可用' })) }
      if (forwarded) im._forwardResult = { reason: error.imageReason || '图片处理失败' }
      report?.record(im, index, { reason: error.imageReason || '图片处理失败' })
      // 不把带签名的图片直链或文件内容写入日志。
      log.warn?.(`入站图片处理失败：${error.imageReason || '图片处理失败'}`)
    }
  }
  report?.finish()
  if (!history) appendForwardStatus(ev, promptText)
  return { candidates: images.length, media: historyMedia, frames: historyFrames, skipped, ...(failed ? { failed } : {}) }
}
