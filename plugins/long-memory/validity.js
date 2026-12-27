// 使用和 QQ 消息时间一致的北京时间。日界线按自然日算，半衰期仍按实际经过时长算。
const DAY = 86400000
const OFFSET = 8 * 3600000
export const dayOf = ms => Math.floor((Number(ms) + OFFSET) / DAY)
export const referenceAt = m => Number(m.sourceAt) || (['corrected', 'edited'].includes(m.sourceKind) && Number(m.updatedAt)) || Number(m.createdAt) || 0
export function dateOf(ms) {
  const date = new Date(Number(ms) + OFFSET)
  return ms && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '日期未知'
}

export function parseDeadline(value) {
  if (typeof value === 'number' || /^\d+$/.test(value)) {
    const ms = Number(value)
    return ms > 0 && Number.isFinite(new Date(ms).getTime()) ? ms : 0
  }
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:\d{2})?)?$/i.exec(String(value || '').trim())
  if (!match) return 0
  const midnight = Date.parse(`${match[1]}T00:00:00+08:00`)
  if (dateOf(midnight) !== match[1]) return 0
  // 只说日期时，该日结束才失效。独立整理模型漏写时区时不依赖宿主时区。
  return match[2] ? Date.parse(`${match[1]}T${match[2]}${match[3] || '+08:00'}`) || 0 : midnight + DAY
}

const daily = /每天|每日|每晚|每周|每月|每逢|平时|通常|长期|一直以来|习惯|固定时间|从今(?:天|晚)起|从(?:今天|明天)开始/
const relativeDays = { 前天: -2, 昨天: -1, 昨晚: -1, 今天: 0, 今晚: 0, 今早: 0, 今夜: 0, 明天: 1, 明早: 1, 明晚: 1, 后天: 2 }
const endOfDay = (at, delta) => (dayOf(at) + delta + 1) * DAY - OFFSET

// 旧约定只写星期时，从原消息起找最近一次，不能按每次查询的日期往后滚动。
function scheduledEnd(text, at) {
  const local = new Date(at + OFFSET)
  const ends = []
  for (const [, year, month, day] of text.matchAll(/(?:(\d{4})年\s*)?(\d{1,2})月\s*(\d{1,2})[日号]/g)) {
    const y = local.getUTCFullYear()
    const dates = (year ? [year] : [y - 1, y, y + 1]).map(n => parseDeadline(`${n}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`)).filter(Boolean)
    if (dates.length) ends.push(dates.sort((a, b) => Math.abs(a - at) - Math.abs(b - at))[0])
  }
  for (const [, week, day] of text.matchAll(/([上下这本])?(?:周|星期|礼拜)([一二三四五六日天])/g)) {
    const weekday = '一二三四五六日'.indexOf(day === '天' ? '日' : day)
    const delta = weekday - (local.getUTCDay() + 6) % 7
    const offset = week === '上' ? -7 : week === '下' || (!week && delta < 0) ? 7 : 0
    ends.push(endOfDay(at, offset + delta))
  }
  for (const [, month, day] of text.matchAll(/(下月|下个月|本月|这个月|上月|上个月)\s*(\d{1,2})[日号]/g)) {
    const delta = month.startsWith('下') ? 1 : month.startsWith('上') ? -1 : 0
    const start = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + delta, 1))
    ends.push(parseDeadline(`${start.toISOString().slice(0, 7)}-${day.padStart(2, '0')}`))
  }
  return Math.max(0, ...ends)
}

// 回读旧库时只计算自动引用的边界，不改原记录，不把推测的时间写成真实截止时间。
function autoWindow(m, options) {
  const at = referenceAt(m)
  if (!at) return null
  const text = String(m.text || '')
  const plan = ['plan', 'commitment'].includes(m.memoryType)
  // 周期描述可能只是背景。明确指向某一周的安排按原周计算，保留“从下周一起”等周期起点。
  const datedWeek = plan && /[上下这本](?:周|星期|礼拜)[一二三四五六日天](?!\s*(?:起|开始))/.test(text)
  const recurring = daily.test(text) && !datedWeek
  if (!recurring && (plan || m.lifetime !== 'durable')) {
    const dates = text.match(/\b\d{4}-\d{2}-\d{2}\b/g) || []
    const days = text.match(/前天|昨天|昨晚|今天|今晚|今早|今夜|明天|明早|明晚|后天/g) || []
    const end = Math.max(0, ...days.map(day => endOfDay(at, relativeDays[day])), ...dates.map(parseDeadline),
      plan || m.lifetime === 'temporary' || /(?:要去|约好|安排|截止|需要|临时|原定|打算)/.test(text) ? scheduledEnd(text, at) : 0)
    if (end > 0) return [end, '记录日期已过']
    if (/刚刚|一会儿|待会|等下|此刻|这会儿|刚才/.test(text)) return [endOfDay(at, 0), '当日状态']
  }
  if (m.lifetime === 'durable' && !plan) return null
  if (m.lifetime !== 'temporary' && (m.origin !== 'organize' || ['corrected', 'edited', 'moved'].includes(m.sourceKind))) return null
  if (recurring && m.lifetime !== 'temporary' && !['event', 'emotion'].includes(m.memoryType)) return null
  if (!plan && /正在|临时/.test(text)) return [endOfDay(at, 0), '当日状态']
  if (plan) return [Math.max(at, Number(m.stateUpdatedAt) || 0) + (options.planReviewDays ?? 14) * DAY, '计划未确认']
  if (m.lifetime === 'temporary' || ['event', 'emotion'].includes(m.memoryType) ||
      (m.memoryType === 'fact' && Number(m.importance) < 0.6)) {
    return [at + (options.episodeDays ?? 3) * DAY, '短期记录']
  }
  return null
}

export function validity(m, options = {}) {
  const now = options.now ?? Date.now()
  if (m.viewState === 'current') return { history: false }
  if (m.viewState === 'history') return { history: true, reason: '手动设为仅历史' }
  const closed = { completed: '已完成', cancelled: '已取消', superseded: '已被替代', expired: '已过期', stale: '状态待确认' }[m.state]
  if (closed) return { history: true, reason: closed }
  const window = Number(m.dueAt) > 0 ? [Number(m.dueAt), '已过截止时间'] : autoWindow(m, options)
  if (!window) return { history: false }
  const [until, reason] = window
  return { history: until <= now, until, reason: until <= now ? reason : '' }
}
