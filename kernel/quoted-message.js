import { clipChars, extractText, promptMessageBody, promptSpeakerName, senderNameOf } from './format.js'
import { renderPromptText } from './prompt-texts.js'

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

// 有些协议只返回消息类型和发送者。群号缺失时用当前群历史中的同一条消息，
// 不把“没查到”当成同一会话，也不把裸 get_msg 的其他附件拼进已核实的历史。
function ownership(ev, message, onebot) {
  if (!message) return 'unknown'
  const id = message.message_id ?? message.messageId
  if (id != null && String(id) !== String(ev.replyToId)) return 'conflict'
  if (message.message_type && message.message_type !== (ev.isGroup ? 'group' : 'private')) return 'conflict'
  const group = message.group_id ?? message.groupId
  if (ev.isGroup) {
    if (group == null) return 'unknown'
    return String(group) === String(ev.groupId) ? 'same' : 'conflict'
  }
  if (group != null && Number(group) !== 0) return 'conflict'
  const self = String(onebot?.selfId || '')
  const peer = String(ev.sender?.qq || '')
  const sender = String(message.sender?.user_id ?? message.user_id ?? '')
  const user = String(message.user_id ?? '')
  if (!peer || !self || !sender || message.message_type !== 'private') return 'unknown'
  if (sender !== peer && sender !== self || user && user !== peer && user !== self) return 'conflict'
  if (sender === peer) {
    if (message.target_id != null && String(message.target_id) !== self) return 'conflict'
    return 'same'
  }
  const to = String(message.target_id ?? message.peer_id ?? '')
  if (to) return to === peer ? 'same' : 'conflict'
  return user === peer ? 'same' : 'unknown'
}

export async function loadQuotedMessage(ev, onebot) {
  if (!/^-?[1-9]\d*$/.test(String(ev.replyToId ?? ''))) return null
  const scratch = ev._scratch ??= {}
  const cache = scratch.contextBatch?.quotes ?? scratch.awakeMemoryState?.quotes
  const key = String(ev.replyToId)
  const result = scratch.quotedMessage ?? cache?.get(key) ?? scratch.lookupQuote?.(ev, query) ?? query()
  scratch.quotedMessage = result
  cache?.set(key, result)
  const message = await result
  return ownership(ev, message, onebot) === 'same' ? message : null

  async function query() {
    let hit
    try { hit = await onebot?.msgById?.(ev.replyToId) } catch { /* 尝试同群历史 */ }
    const match = ownership(ev, hit, onebot)
    if (match !== 'unknown') return match === 'same' ? hit : null
    if (!ev.isGroup || !ev.groupId || !onebot?.groupHistory) return null
    const batch = scratch.contextBatch
    const context = (batch ?? scratch).groupContext
    if (context) await context
    const recent = (batch?.snapshot?._scratch ?? scratch)['media:historyMessages']
    const find = list => list?.find(item => String(item?.message_id ?? item?.messageId) === key)
    let m = find(recent)
    // 有命中但缺群号，或唤醒判定早于历史准备时，才扩大反查窗口。
    if (!m && (hit || !context)) m = find(await onebot.groupHistory(ev.groupId, 50))
    if (!m || ownership(ev, m, onebot) === 'conflict') return null
    return { ...m, message_type: 'group', group_id: ev.groupId }
  }
}

// 只取上层文字，不递归装配引用，也不把它作为附件、权限、记忆或工具调用的来源。
async function appendParentText(ev, parsed, onebot, promptText, limit) {
  const id = parsed.quotes[0]
  const batch = ev._scratch.contextBatch
  const scope = batch ?? ev._scratch
  if (!(limit > 0) || scope.parentQuoteUsed || parsed.quotes.length !== 1
    || !/^-?[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))
    || !ev.rawSegments?.some(seg => seg.type === 'reply' && String(seg.data?.id ?? seg.data?.message_id) === String(ev.replyToId))
    || (batch?.events ?? [ev]).some(row => [String(row.messageId), String(row.replyToId)].includes(id))) return
  if (!promptText('quote.parent').trim()) return
  await scope.groupContext
  const history = batch?.snapshot?._scratch ?? ev._scratch
  if (ev.stopped || history.historyTextIds?.has(id)) return
  scope.parentQuoteUsed = true
  const row = history['media:historyMessages']?.find(m => String(m.message_id ?? m.messageId) === id)
  // 群历史来自当前群；单独反查时要求协议返回完整的消息号与归属，不再扩大查询窗口。
  const parent = row && ev.isGroup ? { ...row, group_id: row.group_id ?? row.groupId ?? ev.groupId }
    : await onebot.msgById(id, 600)
  if (ev.stopped || String(parent?.message_id ?? parent?.messageId) !== id
    || ownership({ ...ev, replyToId: id }, parent, onebot) !== 'same') return
  const source = extractText(parent.message ?? parent.raw_message ?? '', onebot.selfId)
  if (source.quotes.some(q => [id, String(ev.messageId), String(ev.replyToId)].includes(q))) return
  const text = source.rawSegments.filter(s => s?.type === 'text')
    .map(s => s.data?.text ?? s.text ?? '').join('').trim()
  if (!text) return
  const name = promptSpeakerName(clipChars(senderNameOf(parent.sender, parent.user_id), 24))
  const snippet = clipChars(text, Math.min(120, Math.trunc(limit)))
  const hint = promptText('quote.parent', { reply: ev.replyToId, name,
    text: promptMessageBody(snippet) + (snippet.length < text.length ? '…' : '') })
  if (hint) ev.hint.push(hint)
}

export async function appendQuotedMessage(ev, { onebot, promptText = renderPromptText, parentQuoteChars = 80 }) {
  if (!ev.replyToId || ev._scratch.quoteText) return
  let message
  try { message = await loadQuotedMessage(ev, onebot) } catch { /* 与找不到原消息同样处理 */ }
  const body = message?.message?.message ?? message?.message
  if (!body?.length && !message?.raw_message) {
    const msgId = /^-?\d+$/.test(String(ev.messageId)) ? ev.messageId : '-'
    const hint = promptText('quote.unavailable', { msgId })
    if (hint) ev.hint?.push(hint)
    return
  }

  let parsed = extractText(message.message ?? message.raw_message ?? '', onebot.selfId)
  if (!parsed.text && !parsed.images.length && !parsed.files.length && !parsed.forwards.length && message.raw_message) {
    parsed = extractText(message.raw_message, onebot.selfId)
  }
  ev._scratch.quotedBody = parsed.text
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
  ev._scratch.replyRawSegments = parsed.rawSegments
  ev._scratch.replyAuthorQq = qq
  ev._scratch.replyForwards = parsed.forwards
  if (parsed.quotes.length) {
    try { await appendParentText(ev, parsed, onebot, promptText, parentQuoteChars) }
    catch { /* 可选的上层原话取不到，保留直接引用 */ }
  }
}
