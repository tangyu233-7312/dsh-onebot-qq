import { createHash } from 'node:crypto'
import { loadQuotedMessage } from '../../kernel/quoted-message.js'
import { readVideoFrame } from '../../kernel/video-samples.js'
import { mediaValue } from '../../kernel/media-settings.js'
import { frameTimeLabel } from '../../platform/frame-timeline.js'

const failed = reason => ({ ok: false, reason, visualStatus: 'unavailable' })
const hash = (data, encoding) => createHash('sha256').update(data, encoding).digest('hex')
const messageId = id => /^-?[1-9]\d*$/.test(String(id ?? ''))
const ordinary = kind => ['at', 'keyword', 'quote', 'private', 'followup'].includes(kind)

// 正文、链接和图片字节不进索引。路径只能来自首读时侧车实际返回的帧，不接受工具传入的路径。
function references(samples) {
  return samples.map(({ path, sec, sampleSecs, mediaType, data }) => ({
    path, sec, sampleSecs, mediaType, digest: hash(data, 'base64'),
  }))
}

async function savedFrame(ref, signal) {
  if (!ref.path) return null
  try {
    const data = await readVideoFrame(ref.path, signal)
    return data && hash(data) === ref.digest ? data.toString('base64') : null
  } catch { return null }
}

function choose(samples, args, remaining) {
  if (args.frame != null) return args.frame > samples.length ? [] : [args.frame - 1]
  if (args.at_sec != null) {
    let best = 0, distance = Infinity
    for (const [i, frame] of samples.entries()) {
      for (const sec of frame.sampleSecs ?? [frame.sec]) {
        const delta = Math.abs(sec - args.at_sec)
        if (delta < distance) { distance = delta; best = i }
      }
    }
    return [best]
  }
  const n = Math.min(remaining, samples.length)
  return Array.from({ length: n }, (_, i) => n === 1 ? Math.floor(samples.length / 2)
    : Math.round(i * (samples.length - 1) / (n - 1)))
}

export function setupVideoReview(bot, { allowed, remember, recent }) {
  const value = key => mediaValue(bot.cfg, key)
  const ttl = () => value('videoFollowUpMin') * 60000
  const valid = (chat, row) => allowed(chat) && Date.now() - row.at < ttl()
    && row.video.session === bot.dsh.sessionOf(chat) && bot.shared.videoReaders?.[row.video.kind]?.enabled()

  bot.shared.offerVideoSamples = (ev, input) => {
    const chat = ev.chatKey, qq = String(ev.sender.qq)
    if (!ttl() || !allowed(chat) || ev._scratch.awakeDelta || !ordinary(ev.wake?.kind)
      || !messageId(input.messageId) || !/^[1-9]\d*$/.test(String(input.author)) || !input.samples?.length) return
    const { kind, messageId: id, author, duration } = input
    const refs = references(input.samples)
    const epoch = bot.state.get(chat).replyEpoch
    const effects = ev._scratch.onConsumed ??= []
    effects.push(session => {
      if (!session || session !== bot.dsh.sessionOf(chat) || epoch !== bot.state.get(chat).replyEpoch || !ttl()) return
      remember(chat, qq, 'video', id, author, refs.length, { kind, session, duration, refs })
    })
  }

  // 一个 DSH 回合的并行工具共用剩余帧数；长时间任务不能把结果交给已重置的会话。
  const budgets = new WeakMap()
  // 局部放大和聊天视频回看共用整轮画面额度，并行调用不重复领用。
  function frames(turn) {
    const key = turn._effects ?? turn
    const budget = budgets.get(key) ?? { used: 0, zooms: 0, busy: false }
    budgets.set(key, budget)
    const used = (turn._inputs || [turn]).reduce((n, input) => n + (input._inputFrames || 0), 0)
    return { budget, left: (Number(bot.cfg.turnMaxFrames) || 12) - used - budget.used - budget.zooms }
  }
  bot.shared.claimZoomFrame = turn => {
    const { budget, left } = frames(turn)
    if (budget.busy || left <= 0) return false
    budget.zooms++
    return true
  }
  bot.shared.readChatVideo = async (args, exec) => {
    const turn = bot.currentTurn()
    if (!turn?.sessionId || !turn._hasAnchor || !ordinary(turn.wakeKind) || !turn.senderQq || turn.awakeEpoch || turn.alarmId)
      return failed('请在当前普通聊天中回看本人已读的视频')
    if (!messageId(args.message_id) || args.bvid || args.query || args.days || args.offset
      || (args.frame != null && (!Number.isSafeInteger(args.frame) || args.frame <= 0 || args.at_sec != null))
      || (args.at_sec != null && (!Number.isFinite(args.at_sec) || args.at_sec < 0)))
      return failed('须指定原视频消息号。可选正整数帧号或非负秒数，不与观看档案检索混用')
    const chat = turn.chatKey, qq = String(turn.senderQq)
    const row = recent(chat, qq).find(r => r.kind === 'video' && r.messageId === String(args.message_id))
    // recent 每次都重新校验时效、权限和来源，并剔除重置后已移除的条目。
    const stale = () => !row || turn._finished || turn._effects?.closed || row.video.session !== turn.sessionId
      || !recent(chat, qq).includes(row)
    if (stale()) return failed('当前聊天没有可核实的近期视频，请原提问者重新引用原视频或发送链接')
    const video = row.video
    if (args.at_sec != null && video.duration > 0 && args.at_sec > video.duration) return failed('指定时间超出视频时长')
    const textOnly = /^(0|false|no|否)$/i.test(String(args.frames ?? '1').trim())
    if (textOnly) return { ok: true, message_id: row.messageId, duration: video.duration, sampleTimes: video.refs.map(frameTimeLabel),
      visualStatus: 'not_requested', note: '仅列采样时间。看图时沿用 message_id，省略 frames。' }
    const { budget, left } = frames(turn)
    if (budget.busy) return failed('本轮正在回看视频，请等待已有的工具结果')
    const limit = Math.min(value('videoFollowUpFrames') - budget.used, left)
    if (limit <= 0) return failed('本轮可补充的画面已达上限，请利用现有内容')
    const signal = AbortSignal.any([AbortSignal.timeout(value('videoFollowUpTimeoutSec') * 1000), ...(exec?.signal ? [exec.signal] : [])])
    const ev = { chatKey: chat, groupId: turn.groupId, isGroup: turn.isGroup, sender: { qq: turn.senderQq },
      wake: { kind: turn.wakeKind }, replyToId: row.messageId, _scratch: {} }
    async function lookup() {
      const original = await loadQuotedMessage(ev, bot.onebot)
      if (signal.aborted || stale() || !original || String(original.sender?.user_id ?? original.user_id) !== row.author
        || !bot.shared.videoReaders[video.kind].matches(original))
        return failed('未能核实原视频消息或发言人，请重新引用')
      let samples = video.refs
      let indices = choose(samples, args, limit)
      if (!indices.length) return failed('没有这个序号的采样画面')
      let bytes = args.resample ? [] : await Promise.all(indices.map(i => savedFrame(samples[i], signal)))
      const resampled = !bytes.length || bytes.some(x => !x)
      if (resampled) {
        if (signal.aborted || stale() || !value('videoFollowUpResample'))
          return failed('无法重抽，请核对已有画面或重新引用原视频')
        const result = await bot.shared.videoReaders[video.kind].read(ev, original, signal)
        if (signal.aborted || stale()) return failed('回看已结束或已失效')
        if (!result?.samples?.length) return failed(result?.error || '重新抽帧未取得画面')
        samples = result.samples
        indices = choose(samples, args, limit)
        if (!indices.length) return failed('重新抽取的画面中没有该序号')
        bytes = indices.map(i => samples[i].data)
        video.refs = references(samples)
        video.duration = result.duration
      }
      if (signal.aborted || stale()) return failed('回看已结束或已失效')
      const images = indices.map((i, n) => ({ mediaType: samples[i].mediaType, data: bytes[n],
        name: '消息' + row.messageId + ' 第' + (i + 1) + '张 @' + frameTimeLabel(samples[i]) }))
      budget.used += images.length
      return { ok: true, message_id: row.messageId, duration: video.duration, resampled, frames: images.length, images,
        note: args.at_sec == null ? '仅是采样画面，不代表连续视频。' : '返回最接近目标时间的实际采样，不保证恰好是指定秒。' }
    }
    if (signal.aborted) return failed('回看已取消')
    budget.busy = true
    let abort
    try {
      const timeout = new Promise(resolve => {
        abort = () => resolve(failed('回看已取消或超过等待时间，未取得画面'))
        signal.addEventListener('abort', abort, { once: true })
      })
      return await Promise.race([lookup(), timeout])
    } catch {
      return failed('未能读取聊天视频画面，请重新引用或稍后再试')
    } finally {
      signal.removeEventListener('abort', abort)
      budget.busy = false
    }
  }
  return { valid, ttl }
}
