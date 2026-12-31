import { clipChars, extractText, promptMessageBody, promptSpeakerName, senderNameOf } from './format.js'
import { beijingTime } from '../platform/device-time.js'

const field = { group: '群聊', section: '群聊上文与总结' }
const number = (label, value, min, max, unit) => ({
  ...field, type: 'int', label, default: value, min, max, step: 1, unit,
})
export const historySchema = {
  groupContextMinutes: { ...number('普通上文回看时长', 30, 1, 1440, '分钟'),
    hint: '每次只补这段时间内的新群消息。/history 显式指定的历史不受此时长限制。' },
  groupContextChars: { ...number('普通上文每条最多字数', 120, 20, 1000, '字'),
    hint: '普通群聊附带的每条消息正文长度。被引用的原文摘要另算。' },
  historyShowTime: { ...field, type: 'bool', default: true, label: '在群历史中显示消息时间（北京时间）',
    hint: '为普通群上文和 /history 的每条历史消息提供日期和时间，方便区分不同时间的话题。' },
  historyReplyDepth: { ...number('群历史回复关系层数', 1, 0, 3, '层'),
    hint: '仅在本次读到的同群记录中标明回复对象，0 关闭。不额外拉取消息。' },
  historyReplyChars: { ...number('被回复消息的摘要长度', 32, 0, 120, '字'),
    hint: '0 只显示回复对象和消息号。找不到原消息时只标消息号。' },
  historyDefaultCount: { ...number('/history 默认条数', 50, 1, 500, '条'),
    hint: '省略条数时取最近多少条，仍受最多条数限制。' },
  historyMaxCount: { ...number('/history 最多条数', 500, 1, 500, '条'),
    hint: '限制一次手动总结能读取的群消息条数，数量越大可能消耗越多上下文。' },
  historyLineChars: { ...number('/history 每条最多字数', 500, 20, 2000, '字'),
    hint: '仅影响手动总结时提供给模型的单条正文，不截断原聊天记录。' },
}

export function historyNumber(cfg, key) {
  const spec = historySchema[key]
  const n = Number(cfg?.[key] ?? spec.default)
  return Number.isFinite(n) ? Math.max(spec.min, Math.min(spec.max, Math.trunc(n))) : spec.default
}

const messageId = value => /^-?[1-9]\d*$/.test(String(value)) ? String(value) : ''
const idOf = row => messageId(row.message_id ?? row.messageId)
const speaker = row => {
  const id = Number(row.sender?.user_id ?? row.user_id) || '?'
  const name = promptSpeakerName(clipChars(senderNameOf(row, id), 36))
  return `[${name}(QQ:${id})]`
}

/** 只采用同群接口给出的本次窗口，保留原始段供图片和附件按原规则独立核实。 */
export function groupHistoryWindow(list, { groupId, exclude, count, since, previous, cfg, manual = false, primary }) {
  const depth = historyNumber(cfg, 'historyReplyDepth')
  const quoteChars = historyNumber(cfg, 'historyReplyChars')
  const lineChars = historyNumber(cfg, manual ? 'historyLineChars' : 'groupContextChars')
  const rows = list.filter(m => m && (!m.message_type || m.message_type === 'group')
    && String(m.group_id ?? m.groupId ?? groupId) === String(groupId))
  const start = previous == null ? 0 : rows.findIndex(m => idOf(m) === String(previous)) + 1
  const window = []
  for (let i = rows.length - 1; i >= 0 && window.length < count; i--) {
    const m = rows[i]
    const time = Number(m.time) * 1000
    const id = idOf(m)
    if ((id && exclude.has(id)) || (since != null && !(time >= since))) continue
    // 历史里的 @ 本机也应保留，不能像当前唤醒消息那样剥掉。
    const parsed = extractText(m.message ?? m.raw_message, null)
    const text = parsed.text.trim() || (parsed.files.length ? '[文件]' : '')
    window.push({ m, id, time, text, reply: messageId(parsed.quotes[0]), fresh: i >= start })
  }
  window.reverse()
  const byId = new Map(window.filter(row => row.id).map(row => [row.id, row]))
  const lines = []
  const visibleText = new Set()
  for (const row of window) {
    if (!row.fresh || !row.text) continue
    // 主动接话只可回应真正写入本次增量的主消息，回复链中的转述和旧窗口不授权。
    if (row.id) primary?.push(row.m)
    if (row.id) visibleText.add(row.id)
    const stamp = cfg?.historyShowTime !== false && row.time > 0 && Number.isFinite(new Date(row.time).getTime())
      ? beijingTime(row.time).slice(0, 16) + ' ' : ''
    let line = stamp + (row.id ? '#' + row.id + ' ' : '')
    const seen = new Set([row.id])
    let reply = row.reply
    for (let level = 0; level < depth && reply && !seen.has(reply); level++) {
      seen.add(reply)
      line += '[回复 #' + reply
      const target = byId.get(reply)
      if (!target) { line += '] '; break }
      line += ' ' + speaker(target.m)
      if (quoteChars && target.text) {
        visibleText.add(reply)
        line += ' ' + JSON.stringify(clipChars(target.text, quoteChars)).replace(/[\u2028\u2029]/g, ' ')
      }
      line += '] '
      reply = target.reply
    }
    lines.push(line + speaker(row.m) + ': ' + promptMessageBody(clipChars(row.text, lineChars)))
  }
  return { lines, visibleText, messages: window.map(row => row.m), next: rows.at(-1)?.message_id }
}
