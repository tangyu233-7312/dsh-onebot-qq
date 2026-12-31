import { promptMessageBody, sanitizeSensitive } from '../../kernel/format.js'
import { isConfirmedMessageId } from '../../kernel/onebot-adapter.js'

/** 只保留合成时的可读台词。授权绑定本轮实际引用的那条回执，不能传任意历史消息号。 */
export function createVoiceLines(bot) {
  const lines = new Map()
  const lifetime = chat => bot.cfg.ttsEnabled === true && bot.allowedInGroup?.(chat, 'tts') !== false
    ? Math.max(0, Math.min(30, Number(bot.cfg.ttsQuoteMinutes ?? 5))) * 60000 : 0
  function drop(key) {
    clearTimeout(lines.get(key)?.timer)
    lines.delete(key)
  }
  function forget(chat, id) {
    for (const [key, row] of lines) {
      if ((!chat || chat === row.chat) && (id == null || String(id) === row.id)) drop(key)
    }
  }
  function remember(rec, text) {
    if (!bot.selfId || rec?.deliveryOutcome !== 'acknowledged' || !isConfirmedMessageId(rec.messageId)) return
    const chat = rec.target, id = String(rec.messageId)
    const key = chat + '/' + id
    drop(key)
    const ttl = lifetime(chat)
    if (!ttl || !text || text.length > 600 || sanitizeSensitive(text).hits.length) return
    const timer = setTimeout(() => drop(key), ttl)
    timer.unref?.()
    lines.set(key, { chat, id, self: bot.selfId, at: Date.now(), timer, text, token: Symbol() })
    if (lines.size > 128) drop(lines.keys().next().value)
  }
  function find(chat, id) {
    const row = lines.get(chat + '/' + id)
    if (row && row.self === bot.selfId && Date.now() - row.at < lifetime(chat)) return row
  }
  function describe(ev) {
    const id = String(ev.replyToId)
    if (!ev.wake || !ev.replyToId || ev._scratch.awakeDelta || ev.wake.kind === 'awake'
      || String(ev._scratch.replyAuthorQq) !== String(bot.selfId)
      || !ev.rawSegments?.some(s => s.type === 'reply' && String(s.data?.id ?? s.data?.message_id) === id)
      || !ev._scratch.replyRawSegments?.some(s => s.type === 'record')) return
    const row = find(ev.chatKey, id)
    if (!row) return
    const hint = bot.prompt('quote.voice', { id, text: promptMessageBody(row.text) })
    if (!hint) return
    ev.hint.push(hint)
    ev._scratch.voiceQuote = row.token
  }
  function replay(turn, id, style) {
    if (!isConfirmedMessageId(id)) return null
    const row = find(turn.chatKey, id)
    if (!row || turn.awakeEpoch || turn.alarmId || turn._alarmConflict || turn._effects?.closed
      || !(turn._inputs ?? [turn]).some(input => input.voiceQuotes?.includes(row.token))) return null
    const prefix = String(style ?? '').trim()
    if (prefix && !/^(?:\([^\s()]{1,8}\)|（[^\s（）]{1,8}）|\[[^\s\[\]]{1,8}\])$/u.test(prefix)) return null
    return prefix + row.text
  }
  return { remember, describe, replay, forget }
}
