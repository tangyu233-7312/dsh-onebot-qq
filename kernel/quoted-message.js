import { extractText, promptMessageBody, promptSpeakerName, senderNameOf } from './format.js'

// 两条引用可能在第一条完成唤醒判定前同时到达。只共享正在进行的请求。
export function createQuoteLookup() {
  const inflight = new Map()
  return (ev, read) => {
    const key = `${ev.chatKey}/${ev.replyToId}`
    if (!inflight.has(key)) inflight.set(key, read().finally(() => inflight.delete(key)))
    return inflight.get(key)
  }
}

export function batchQuoteText(ev, seen) {
  const text = ev._scratch?.quoteText
  const id = String(ev.replyToId || '')
  if (!seen || !text || !/^-?\d+$/.test(id)) return text
  if (seen.get(id) === text) return `同上文引用的消息 ${id}`
  seen.set(id, text)
  return `消息 ${id}\n${text}`
}

export function loadQuotedMessage(ev, onebot) {
  if (!ev.replyToId) return Promise.resolve(null)
  const scratch = ev._scratch ??= {}
  const cache = scratch.contextBatch?.quotes ?? scratch.awakeMemoryState?.quotes
  const key = String(ev.replyToId)
  // 唤醒阶段可能已查过。共享查询结果，授权仍由各条消息分别检查。
  const result = scratch.quotedMessage ?? cache?.get(key) ?? scratch.lookupQuote?.(ev, query) ?? query()
  scratch.quotedMessage = result
  cache?.set(key, result)
  return result

  async function query() {
    return await onebot?.msgById?.(ev.replyToId) || null
  }
}

export async function appendQuotedMessage(ev, { onebot, promptText }) {
  if (!ev.replyToId || ev._scratch.quoteText) return
  let message
  try { message = await loadQuotedMessage(ev, onebot) } catch { return }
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
