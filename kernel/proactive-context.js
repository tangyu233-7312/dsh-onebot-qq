import { isMasterPrivate } from '../contracts.js'

const WINDOW = 2 * 3600000

// 只接收自主观看完成后的公开元数据，不回读私聊感想或历史聊天。
export function createProactiveContext(promptText) {
  let latest = null
  const seen = new Map()

  function recordVideo({ bvid, title, channel }) {
    if (!['self', 'timer'].includes(channel) || !/^BV[0-9a-zA-Z]{10}$/.test(bvid)) return
    const name = String(title || '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
    if (!name) return
    const now = Date.now()
    for (const [id, end] of seen) if (end <= now) seen.delete(id)
    if (seen.has(bvid)) return
    if (seen.size >= 100) seen.delete(seen.keys().next().value)
    seen.set(bvid, now + WINDOW)
    latest = { title: name, expires: now + WINDOW, reserved: false }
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
  function offer(ev) {
    if (!ev.isGroup || ev.wake?.kind !== 'proactive' || ev.wake.reason !== 'silence') return
    const candidate = latest
    if (!candidate || candidate.reserved || Date.now() >= candidate.expires) return
    const text = promptText('proactive.prompt.experience', { title: JSON.stringify(candidate.title) }).trim()
    if (!text) return
    candidate.reserved = true
    const slot = ev.hint.push(text) - 1
    return accepted => {
      if (!accepted) {
        candidate.reserved = false
        ev.hint.splice(slot, 1)
      } else if (candidate === latest) latest = null
    }
  }

  return { recordVideo, prepare, offer }
}
