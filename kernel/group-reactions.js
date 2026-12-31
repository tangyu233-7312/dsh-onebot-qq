import { validId } from './group-behavior.js'

// 不是 face 段。协议只接收受支持的表情编号，绝不透传工具或通知中的自由文本。
const emojis = new Map(Object.entries({
  赞: '128077', 笑哭: '128514', 鼓掌: '128079', 爱心: '10084', 捂脸: '264', 抱拳: '118', 玫瑰: '63',
}))
const labels = new Map([...emojis].map(([name, id]) => [id, name]))
const idOf = id => (typeof id === 'string' || typeof id === 'number')
  && /^-?[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) ? String(id) : ''
const recent = (map, key, value) => {
  map.delete(key)
  map.set(key, value)
  if (map.size > 256) map.delete(map.keys().next().value)
}
const validWake = kind => ['at', 'quote', 'keyword', 'followup'].includes(kind)
const blocked = reason => ({ ok: false, blocked: true, reason })
const maxAge = 30 * 60000

// 来源在宿主接收前装配，但只从 user/message 已消费的对应输入取用。不读提示词中的号码。
// 自由时间每次推入新批次或空闲事件都会替换上一批。主动轮只认群历史中独立出现的原消息。
function reactionBatch(chat, events, reason, self) {
  const group = /^group:([1-9]\d*)$/.exec(chat)?.[1]
  const friend = /^private:([1-9]\d*)$/.exec(chat)?.[1]
  if ((!group && !friend) || !events?.length) return null
  const authors = new Map()
  for (const event of events) {
    const history = reason != null
    const id = idOf(history ? event.message_id ?? event.messageId : event.messageId)
    if (!id) continue
    const author = history ? event.sender?.user_id ?? event.user_id : event.sender?.qq
    const at = Number(event.time) * (history ? 1000 : 1)
    let same
    if (history) {
      same = group && String(event.group_id ?? event.groupId) === group && event.message_type === 'group'
        && (event.post_type == null || event.post_type === 'message')
        && (event.user_id == null || String(event.user_id) === String(author))
    } else {
      same = event.chatKey === chat && !event._scratch?.notice && (friend
        ? !event.isGroup && String(author) === friend && event.subType === 'friend'
          && ['private', 'awake'].includes(event.wake?.kind)
        : event.isGroup && String(event.groupId) === group && event.subType !== 'anonymous'
          && (validWake(event.wake?.kind) || event.wake?.kind === 'awake'))
    }
    // 同一 ID 的重复行一概不猜归属。
    authors.set(id, same && !authors.has(id) && validId(author) && Number.isFinite(at) && at > 0 ? { author, at } : null)
  }
  return { chat, authors, reason, self }
}

export function createGroupReactions({ onebot, settings, allowed, canInteract, allowProactive, preparePoke, claimFreeTime, promptText, now = Date.now }) {
  const own = new Map(), attempts = new Map(), cooldown = new Map()
  const enabled = chat => /^group:[1-9]\d*$/.test(chat) && validId(onebot.selfId)
    && settings()?.groupReactions !== false && allowed(chat)
  const eligible = (chat, qq) => validId(qq) && Number(qq) !== Number(onebot.selfId)
    && canInteract(chat.startsWith('group:') ? chat.slice(6) : null, Number(qq)) === true

  async function react(turn, args, signal) {
    const chat = turn?.chatKey
    const id = idOf(args.reply_to)
    const poke = args.poke === true
    if (signal?.aborted || !turn || turn.alarmId || turn._finished || turn._alarmConflict || turn._effects?.closed
      || chat !== args.target || !id || !validId(onebot.selfId) || (!poke && !enabled(chat))) {
      return blocked('只能用本聊天本轮已读的原消息，检查开关和消息号。')
    }
    if (args.text !== '' || args.face || args.sticker || (poke && args.reaction != null))
      return blocked('贴回应或戳一戳须单独使用，正文留空。')
    if (poke && args.request_id != null && idOf(args.request_id) !== id) return blocked('戳一戳的消息号不一致。')
    const at = now()
    const awake = !!turn.awakeEpoch
    const proactive = !awake && turn.wakeKind === 'proactive'
    const batch = turn._reactionBatch
    let author
    if (proactive || (awake && turn.awakeBatchId)) {
      const row = batch?.authors.get(id)
      const sourceOk = proactive
        ? turn.isGroup && ['topic', 'silence'].includes(batch?.reason) && allowProactive?.(turn.groupId, batch.reason)
        : !batch?.reason && (args.request_id == null || idOf(args.request_id) === id)
      if (sourceOk && row && batch.chat === chat && batch.self === onebot.selfId
        && at >= row.at && at - row.at < maxAge) author = row.author
    } else if (poke) {
      // 插话独立归属，合批和跨批均拒绝重复 ID。不能从聊天记录或被引用的文字借目标。
      for (const input of turn._inputs || [turn]) {
        const source = input._reactionBatch
        if (!input._hasAnchor || !source?.authors.has(id)) continue
        const row = source.authors.get(id)
        if (author || !row || source.reason || source.chat !== chat || source.self !== onebot.selfId
          || row.at > at || at - row.at >= maxAge) return blocked('该消息已过期或来源不明确，不能戳人。')
        author = row.author
      }
    } else if (turn.isGroup && turn._hasAnchor && (validWake(turn.wakeKind) || awake)
      && (!awake || (at - turn._receivedAt < maxAge && (args.request_id == null || idOf(args.request_id) === id)))) {
      author = turn._replyAuthors?.get(id)
    }
    if (!eligible(chat, author)) return blocked('没有可互动的已读原消息，不能使用引用或其他会话的消息号。')
    const emoji = emojis.get(args.reaction)
    if (!poke && !emoji) return blocked('请检查贴回应的表情名。')
    const key = chat + '/' + id
    const effects = awake && turn.awakeBatchId ? batch : turn._effects ?? turn
    if (attempts.get(key) > at || attempts.get('*/' + id) > at) return blocked('已互动或已撤回，不要重试。')
    const reserve = poke && preparePoke?.(chat, Number(author))
    if (poke && (!reserve || effects?.poked)) return blocked('未开放主动戳人、本轮已戳或正在冷却，不要重试。')
    const interval = !poke && Math.max(10, Math.min(600, Number(settings()?.reactionCooldownSec) || 60)) * 1000
    if (!poke && (effects.reacted || at - cooldown.get(chat) < interval)) {
      return blocked('本轮已尝试、同群冷却中或刚回应过这条消息。')
    }
    if (awake) {
      const budget = claimFreeTime?.(turn)
      if (!budget?.ok) return blocked(budget?.reason || '自由时间表情额度不可用')
    }
    // 在异步请求前占位。未知结果不放回名额，插话与并发调用共用本轮额度。
    recent(attempts, key, at + 600000)
    if (poke) {
      effects.poked = true
      reserve()
      const ok = await onebot.poke(chat, Number(author))
      return ok ? { ok: true, mode: 'poke', target: chat, reply_to: Number(id), qqDelivery: '戳一戳已确认' }
        : { ok: false, unknown: true, qqDelivery: '戳一戳未确认，不要重试或补发。' }
    }
    effects.reacted = true
    recent(cooldown, chat, at)
    const result = await onebot.react(Number(id), emoji)
    if (result.ok) return { ok: true, mode: 'reaction', target: chat, reply_to: Number(id), qqDelivery: '贴回应已确认' }
    return { ...result, qqDelivery: result.rejected ? '贴回应被拒绝' : '贴回应投递未确认' }
  }

  function sent(rec) {
    const id = idOf(rec.messageId)
    if (rec.deliveryOutcome !== 'acknowledged' || !id || !enabled(rec.target)) return
    recent(own, rec.target + '/' + id, { chat: rec.target, id, self: onebot.selfId, at: now() })
  }

  function notice(raw) {
    const chat = 'group:' + raw.group_id
    const row = own.get(chat + '/' + idOf(raw.message_id))
    const uid = raw.operator_id ?? raw.user_id
    if (!row || row.self !== onebot.selfId || now() - row.at >= 300000 || !enabled(chat)
      || !eligible(chat, uid) || !Array.isArray(raw.likes) || !['add', 'remove'].includes(raw.sub_type)) return
    // 按操作人去重，不把协议提供的总数再累加，也不把操作人身份交给模型。
    for (const item of raw.likes.slice(0, 8)) {
      const name = labels.get(String(item?.emoji_id))
      if (!name) continue
      const users = (row.likes ??= new Map())
      const key = uid + '/' + name
      if (raw.sub_type === 'remove') users.delete(key)
      else if (users.size < 32) users.set(key, name)
    }
  }

  function feedback(ev) {
    if (!ev.isGroup || !validWake(ev.wake?.kind) || !enabled(ev.chatKey)) return
    const changed = []
    for (const row of own.values()) {
      if (!row.likes || row.chat !== ev.chatKey || row.self !== onebot.selfId || now() - row.at >= 300000) continue
      const counts = new Map()
      for (const name of row.likes.values()) counts.set(name, (counts.get(name) || 0) + 1)
      const summary = [...counts].map(([name, n]) => n > 1 ? name + '×' + n : name).sort().join('、')
      if (summary !== (row.seen || '')) changed.push({ row, summary })
    }
    if (!changed.length) return
    const hint = promptText('stickers.feedback', { summary: changed.slice(-3)
      .map(({ row, summary }) => '#' + row.id + ' ' + (summary || '已取消')).join('；') })
    if (hint) ev.hint.push(hint)
    ;(ev._scratch.onConsumed ??= []).push(() => {
      for (const { row, summary } of changed) row.seen = summary
    })
  }

  function forget(chat, messageId) {
    for (const [key, row] of own) {
      if ((!chat || row.chat === chat) && (messageId == null || row.id === String(messageId))) own.delete(key)
    }
    if (idOf(messageId)) recent(attempts, (chat || '*') + '/' + messageId, now() + maxAge)
  }
  const batch = (chat, events, reason) => reactionBatch(chat, events, reason, onebot.selfId)
  return { react, sent, notice, feedback, forget, batch }
}
