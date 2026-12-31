import { createHash } from 'node:crypto'
import { isMasterPrivate } from '../contracts.js'
import { localDateOf } from '../platform/device-time.js'

const WINDOW = 2 * 3600000

// 只接收自主观看完成后的公开元数据，不回读私聊感想或历史聊天。
export function createProactiveContext(promptText) {
  let latest = null
  const seen = new Map()
  // 每群仅保留最近一次的摘要。新消息、实际发言或配置重载后，旧回合即使迟到也不能恢复它。
  const previous = new Map()
  function invalidate(chatKey) {
    if (chatKey == null) previous.clear()
    else previous.delete(chatKey)
  }

  function duplicate(ev, turn) {
    if (!ev.isGroup || ev.wake?.kind !== 'proactive') return false
    const history = ev._scratch.proactiveHistory
    const old = previous.get(ev.chatKey)
    if (!history || ev._scratch.historyUncertain || ev.imageParts.some(part => typeof part?.data !== 'string')) {
      invalidate(ev.chatKey)
      return false
    }
    // 只忽略这次调度自动生成的时间行、图片临时路径。保留原始消息、实际注入的增量、
    // 当天、接话类型、记忆、提示、图片来源与画面。不同内容即使措辞接近，也交给模型。
    const hash = createHash('sha256').update(JSON.stringify([
      turn.sessionId, localDateOf(ev.time), ev.wake, history, ev.historyBlock, ev.text, ev._tail,
      ev.hint.filter((_, i) => i !== ev._scratch.proactiveClockIndex),
    ]))
    for (const part of ev.imageParts) {
      hash.update(JSON.stringify([part.name, part.sourceMessageId, part.mediaType, part.data.length]))
      hash.update(part.data)
    }
    const digest = hash.digest('hex')
    if (old?.completed && old.digest === digest) return true
    const sample = { digest, completed: false }
    previous.set(ev.chatKey, sample)
    turn._proactiveSample = sample
    return false
  }

  function recordVideo({ bvid, title, channel }, metadata) {
    if (!['self', 'timer'].includes(channel) || !/^BV[0-9a-zA-Z]{10}$/.test(bvid)) return
    const name = String(title || '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
    if (!name) return
    const now = Date.now()
    for (const [id, end] of seen) if (end <= now) seen.delete(id)
    if (seen.has(bvid)) return
    if (seen.size >= 100) seen.delete(seen.keys().next().value)
    seen.set(bvid, now + WINDOW)
    latest = { title: name, bvid, owner: metadata?.owner, mid: metadata?.mid, tname: metadata?.tname,
      expires: now + WINDOW, reserved: false }
  }

  function prepare(ev, adminQq, humanMsgs) {
    const vars = { n: String(Number(humanMsgs) || 0) }
    const home = isMasterPrivate(ev.chatKey, adminQq)
    ev._scratch.ownerPrivate = home
    const group = ev.isGroup
    const body = group ? (ev.wake.reason === 'silence' ? 'groupSilence' : 'group') : (home ? 'private' : 'friend')
    const prompt = promptText('proactive.prompt.' + body, vars).trim()
    if (prompt) ev.hint.push(prompt)
    if (home && prompt) {
      const focus = promptText('proactive.prompt.ownerFocus').trim()
      if (focus) ev.hint.push(focus)
    }
    ev._tail = promptText(group ? 'proactive.tail.group' : 'proactive.tail.private', vars).trim()
  }

  // 在提交宿主前占用。并发冷场不能拿到同一条，宿主拒绝时放回。
  function offer(ev, preferences) {
    if (!ev.isGroup || ev.wake?.kind !== 'proactive' || ev.wake.reason !== 'silence') return
    const candidate = latest
    if (!candidate || candidate.reserved || Date.now() >= candidate.expires) return
    const action = preferences?.videoAction?.(ev.chatKey, candidate)
    if (action === 'off' || (action === 'less' && Math.random() < 0.75)) return
    const text = promptText('proactive.prompt.experience', { title: JSON.stringify(candidate.title) }).trim()
    if (!text) return
    // 不同视频可能重名。只要有新的分享机会，就必须让模型判断。
    invalidate(ev.chatKey)
    candidate.reserved = true
    const slot = ev.hint.push(text) - 1
    if (ev.turnCtx) ev.turnCtx.shareVideo = candidate
    if (action === 'more' && preferences.video(ev.chatKey) !== 'more') {
      const hint = promptText('chat.preference.share').trim()
      if (hint) ev.hint.push(hint)
    }
    const added = ev.hint.length - slot
    return accepted => {
      if (!accepted) {
        candidate.reserved = false
        ev.hint.splice(slot, added)
        if (ev.turnCtx) delete ev.turnCtx.shareVideo
      } else if (candidate === latest) latest = null
    }
  }

  return { recordVideo, prepare, offer, duplicate, invalidate }
}
