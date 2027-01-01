import { loadQuotedMessage } from '../../kernel/quoted-message.js'

// 只信协议段和已核实的直接原消息。原生消息号可以为负，拒绝丢精度和宽松的数字转换。
const messageId = id => /^-?[1-9]\d*$/.test(String(id)) && Number.isSafeInteger(Number(id)) ? Number(id) : null

function identify(msg, id, peer, self) {
  if (!msg || !id || !self || peer === self || msg.message_type !== 'private'
    || (msg.sub_type && msg.sub_type !== 'friend') || messageId(msg.message_id ?? msg.messageId) !== id
    || (msg.self_id != null && Number(msg.self_id) !== self)
    || (msg.peer_id != null && Number(msg.peer_id) !== peer)
    || msg.recalled || msg.deleted || (!(msg.message?.message ?? msg.message)?.length && !msg.raw_message)) return null
  const sender = Number(msg.sender?.user_id ?? msg.user_id)
  const time = Number(msg.time)
  if (![peer, self].includes(sender) || !Number.isSafeInteger(time) || time <= 0) return null
  return { id, self, sender, time }
}

export async function preparePrivateQuote(ev, bot) {
  if (bot.cfg.quotePrivate === false || ev.isGroup || ev.subType !== 'friend' || ev.wake?.kind !== 'private'
    || ev._scratch.contextBatch || ev._scratch.awakeDelta || !ev._scratch.quoteText || !ev._scratch.quotedMessage) return
  const id = messageId(ev.replyToId), request = messageId(ev.messageId)
  const replies = ev.rawSegments.filter(seg => seg?.type === 'reply')
  if (!id || !request || id === request || replies.length !== 1
    || messageId(replies[0].data?.id ?? replies[0].data?.message_id) !== id) return
  // 此时展开引用已完成，复用本条消息已经核对过的结果，不再发起查询。
  const original = await loadQuotedMessage(ev, bot.onebot)
  const quote = identify(original, id, Number(ev.sender.qq), Number(bot.selfId))
  if (quote) (ev._scratch.turnExtras ??= {}).alarmQuote = { ...quote, request }
}

export function quoteFromTurn(turn, ownerQq) {
  const quote = turn?.alarmQuote
  if (!quote || !turn._hasAnchor || !turn._turnStarted || turn._steered || turn.awakeEpoch || turn.alarmId
    || turn.wakeKind !== 'private' || turn.subType !== 'friend' || turn.chatKey !== 'private:' + ownerQq
    || String(turn.senderQq) !== ownerQq || quote.request !== messageId(turn.triggerMsgId)) return null
  return quote
}

// 到点只核验元数据，不拼接正文、下载附件、授予文件权限或使用当前轮的引用锚。
export async function verifyPrivateQuote(bot, turn, quote) {
  const self = Number(bot.selfId), peer = Number(turn.alarmOwnerQq)
  if (quote.self !== self || !peer || turn.chatKey !== 'private:' + peer) return null
  const wait = 800
  let timer
  try {
    const original = await Promise.race([
      loadQuotedMessage({ isGroup: false, replyToId: quote.id, sender: { qq: peer } },
        { selfId: self, msgById: id => bot.onebot.msgById(id, wait) }),
      new Promise(resolve => { timer = setTimeout(resolve, wait, null) }),
    ])
    const fresh = identify(original, quote.id, peer, self)
    return fresh && fresh.sender === quote.sender && fresh.time === quote.time
      && Number(bot.selfId) === self ? fresh.id : null
  } catch { return null } finally { clearTimeout(timer) }
}
