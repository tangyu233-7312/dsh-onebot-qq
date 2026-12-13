import { extractText, promptMessageBody, promptSpeakerName, senderNameOf } from './format.js'

export function loadQuotedMessage(ev, onebot, cache = ev._scratch) {
  if (!ev.replyToId) return Promise.resolve(null)
  if (ev._scratch.quotedMessage) return ev._scratch.quotedMessage
  if (cache instanceof Map) {
    const key = String(ev.replyToId)
    if (!cache.has(key)) cache.set(key, query())
    return cache.get(key)
  }
  return (ev._scratch.quotedMessage = query())

  async function query() {
    return await onebot.msgById?.(ev.replyToId) || null
  }
}

export async function appendQuotedMessage(ev, { onebot, promptText, cache }) {
  if (!ev.replyToId || ev._scratch.quoteText) return
  let message
  try { message = await loadQuotedMessage(ev, onebot, cache) } catch { return }
  if (!message) return

  let parsed = extractText(message.message ?? message.raw_message ?? '', onebot.selfId)
  if (!parsed.text && !parsed.images.length && !parsed.files.length && !parsed.forwards.length && message.raw_message) {
    parsed = extractText(message.raw_message, onebot.selfId)
  }
  const qq = message.sender?.user_id ?? message.user_id
  const name = senderNameOf(message.sender, qq)
  const imageTag = parsed.images.length ? ` [被引图×${parsed.images.length}]` : ''
  ev._scratch.quoteText = `[${promptSpeakerName(name)}(QQ:${Number(qq) || '?'})]: ${promptMessageBody(parsed.text) || '[媒体/富文本]'}${imageTag}`
  ev.images.push(...parsed.images.map((image, index) => ({ ...image,
    _mediaSource: { messageId: ev.replyToId, index, at: Number(message.time) * 1000 || ev.time, who: name, qq: qq ?? '' },
  })))

  if (parsed.files.length) {
    const sameChat = ev.isGroup
      ? message.message_type === 'group' && message.group_id != null && String(message.group_id) === String(ev.groupId)
      : message.message_type === 'private' && String(message.user_id ?? qq ?? '') === String(ev.sender?.qq)
    if (sameChat) {
      ev._scratch.replyFiles = parsed.files
      ev._scratch.replyFileSender = qq
    } else {
      ev.hint.push(promptText('file.failed', { name: '引用文件', error: '无法核实附件属于当前会话，请在当前会话重新发送文件' }))
    }
  }
  ev._scratch.replyRawSegments = Array.isArray(message.message) ? message.message : []
  ev._scratch.replyForwards = parsed.forwards
}
