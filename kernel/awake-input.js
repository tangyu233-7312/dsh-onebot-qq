import { senderNameOf, toWellFormedText, promptSpeakerName, promptMessageBody } from './format.js'
import { beijingTime } from '../platform/device-time.js'
import { batchQuoteText } from './quoted-message.js'

/** A batch can prepare hints and recall bookkeeping before prompt admission commits. */
export function beginAwakeInputState(previous = {}) {
  const state = {
    quotes: new Map(),
    shown: new Map(previous.shown || []),
    reinforced: new Set(previous.reinforced || []),
    hints: new Map(previous.hints || []),
  }
  const effects = []
  let settled = false
  return Object.assign(state, {
    defer(effect) {
      if (settled) throw new Error('本批增量状态已结束')
      if (typeof effect === 'function') effects.push(effect)
    },
    commit() {
      if (settled) return previous
      settled = true
      previous.shown = state.shown
      previous.reinforced = state.reinforced
      previous.hints = state.hints
      for (const effect of effects) effect()
      effects.length = 0
      return previous
    },
    rollback() {
      settled = true
      effects.length = 0
    },
  })
}

function messageBody(ev, quotes) {
  const rows = []
  const id = ev.messageId == null ? '-' : String(ev.messageId)
  const time = beijingTime(Number(ev.time) || Date.now())
  const qq = Number(ev.sender?.qq) || 0
  const name = promptSpeakerName(senderNameOf(ev.sender, qq))
  const speaker = qq ? `${name}(QQ:${qq})` : '内部事件'
  const flags = [ev.mentionedSelf ? '@机器人' : '', ev.replyToId ? `引用:${ev.replyToId}` : ''].filter(Boolean)
  rows.push(`[消息 ${id} | ${time}${flags.length ? ' | ' + flags.join(' | ') : ''}]`)
  rows.push(`[${speaker}]: ${promptMessageBody(ev.text) || '[媒体/事件]'}`)
  const scratch = ev._scratch || {}
  if (scratch.quoteText) rows.push(`[引用内容]\n${batchQuoteText(ev, quotes)}`)
  if (scratch.fileHint) rows.push(String(scratch.fileHint))
  if (ev.cards?.length) rows.push(`[卡片] ${ev.cards.join(' ')}`)
  if (ev.imagePaths?.length) rows.push(`[本条图片路径] ${ev.imagePaths.join(', ')}`)
  if (ev.imageParts?.length) rows.push(`[本条已附图片] ${ev.imageParts.length} 张`)
  else if (ev.images?.length && !ev.imagePaths?.length) rows.push(`[本条图片] ${ev.images.length} 张；识图状态以处理提示为准`)
  if (ev.files?.length && !scratch.fileHint) {
    rows.push(`[本条文件] ${ev.files.map(file => String(file.name || file.fileId || '未命名文件')).join('、')}；读取仍需满足引用授权`)
  }
  if (ev.hint?.length) rows.push(...ev.hint.filter(Boolean).map(String))
  return rows.join('\n')
}

/** Only material belonging to these new messages is appended; the session already owns its history. */
export function buildAwakePrompt(events, { chatKey, batchId = '' } = {}) {
  const items = Array.isArray(events) ? events : []
  const key = String(chatKey || items[0]?.chatKey || '')
  if (!items.length) return ''
  if (items.some(ev => String(ev.chatKey) !== key)) throw new Error('持续模式消息批次不能混合不同会话')
  const tag = `[QQ会话 ${key} | 新消息${batchId ? ' 批次:' + batchId : ''}]`
  const quotes = items.length > 1 ? new Map() : null
  return toWellFormedText([tag, ...items.map(item => messageBody(item, quotes))].join('\n\n'))
}
