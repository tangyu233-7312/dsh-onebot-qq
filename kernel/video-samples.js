import { promises as fs } from 'node:fs'
import { frameMediaType, shouldReadMedia, videoFailureText } from './media-input.js'
import { timeoutMs } from './plugin-timeout.js'
import { withVideoQuota } from './video-quota.js'
import { mergeAdjacentFrames } from '../platform/frame-timeline.js'
import { requestSidecar } from '../platform/sidecar-client.js'

// 对应宿主单图限制和侧车 HARD_CAP_FRAMES。这里只处理侧车返回的文件，不接收模型提供的地址。
const MAX_FRAME_BYTES = 2 * 1024 * 1024
const cancelled = () => ({ error: '此次视频读取已取消或超时。' })

export async function readVideoFrame(path, signal) {
  signal?.throwIfAborted()
  if (!fs.constants.O_NOFOLLOW && (await fs.lstat(path)).isSymbolicLink()) return null
  const handle = await fs.open(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || !stat.size || stat.size > MAX_FRAME_BYTES || stat.nlink !== 1) return null
    const buf = await handle.readFile({ signal })
    return buf.length === stat.size ? buf : null
  } finally { await handle.close() }
}

export function videoHostAllowed(value, domains) {
  try {
    const url = new URL(value)
    const host = url.hostname.replace(/\.$/, '')
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      && domains.some(domain => host === domain || host.endsWith('.' + domain))
  } catch { return false }
}

// 下载、首读和追问使用同一份字幕开关与截断长度。
export function videoSubtitleSettings(cfg) {
  return { subtitle: cfg.subtitle !== false,
    subtitleMaxChars: Math.max(500, Math.min(20000, Number(cfg.subtitleMaxChars) || 6000)) }
}

// 原始入站和视频追问共用采样配置。路径只供同次采样的内部复查，不能并进模型图片或工具回执。
export async function readVideoSamples(bot, source, signal) {
  const cfg = bot.cfg || {}
  const link = source.platform === 'bilibili'
  const deadline = AbortSignal.timeout(timeoutMs(cfg.timeoutMs, link ? 240 : 180))
  const guard = signal ? AbortSignal.any([signal, deadline]) : deadline
  let data
  try {
    guard.throwIfAborted()
    const res = await requestSidecar(bot, String(cfg.sidecarUrl).trim().replace(/\/+$/, '') + '/read', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: source.url, platform: source.platform,
        ...(link ? videoSubtitleSettings(cfg) : {}),
        frames: Number(cfg.frames) || 8, framesLong: Number(cfg.framesLong) || 11,
        framesSplitSec: Number(cfg.framesSplitSec) || 600,
        maxSide: Number(cfg.maxSide) || 1024, maxSeconds: Number(cfg.maxSeconds) || 600,
      }),
      signal: guard,
    })
    data = await res.json()
  } catch {
    return { failure: 'sidecarDown', error: guard.aborted ? cancelled().error : '视频读取服务暂时不可用。' }
  }
  if (!data?.ok) return { failure: 'rejected', error: videoFailureText(data?.code) }
  const samples = []
  const byPath = new Map()
  for (const frame of Array.isArray(data.frames) ? data.frames.slice(0, 24) : []) {
    if (guard.aborted) return cancelled()
    const path = String(frame?.path || '')
    try {
      if (!byPath.has(path)) {
        const buf = await readVideoFrame(path, guard)
        byPath.set(path, buf && { path, mediaType: frameMediaType(buf), data: buf.toString('base64') })
      }
      const sample = byPath.get(path)
      if (sample) samples.push({ ...sample, sec: Number(frame.sec) || 0 })
    } catch {
      if (guard.aborted) return cancelled()
      bot.log.warn('[看视频] 未能读取一张采样画面，继续处理其他帧')
    }
  }
  if (guard.aborted) return cancelled()
  if (!samples.length) return { failure: 'noFrames', error: '没有取得可用的视频画面。' }
  return { data, duration: Number(data.durationSec) || 0, samples: link ? samples : mergeAdjacentFrames(samples) }
}

// 调用方已核实原消息的会话和作者。按当前入口设置重新识别来源，不接受上次保存的网址或路径。
export function registerVideoReader(bot, kind, { parse, resolve, allowed = () => true }) {
  if (!bot.shared) return
  const readers = bot.shared.videoReaders ??= {}
  const enabled = () => bot.cfg?.enabled !== false && Boolean(String(bot.cfg?.sidecarUrl || '').trim()) && allowed()
  async function read(ev, original, signal) {
    if (!enabled() || !shouldReadMedia(ev, bot.cfg) || !original) return { error: '当前不能回看这条视频。' }
    if (signal?.aborted) return cancelled()
    return withVideoQuota(bot, ev, q => ({ error: (q.why === 'user' ? '个人' : '本群') + '最近一小时的视频额度已用完。' }),
      async commit => {
        const parsed = parse(original)
        const source = parsed && resolve ? await resolve(ev, parsed, signal) : parsed
        if (!enabled() || signal?.aborted) return cancelled()
        if (!source) return { error: '未能从原消息核实可读取的视频。' }
        const { samples, duration, error } = await readVideoSamples(bot, source, signal)
        if (!enabled() || signal?.aborted) return cancelled()
        if (error) return { error }
        commit()
        return { duration, samples }
      })
  }
  const reader = { enabled, matches: original => Boolean(parse(original)), read }
  readers[kind] = reader
  bot.onDispose?.(() => { if (readers[kind] === reader) delete readers[kind] })
}
