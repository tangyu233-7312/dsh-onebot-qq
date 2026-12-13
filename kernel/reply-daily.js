import { atomicWriteFile, readJsonFile } from '../platform/atomic.js'

const dayOf = at => new Date(at + 8 * 3600000).toISOString().slice(0, 10)
const fields = ['incoming', 'proactive', 'sent', 'elapsedMs', 'tools', 'failedTools', 'gated', 'notWoken']
const empty = day => ({ day, ...Object.fromEntries(fields.map(key => [key, 0])) })

export function createDailyStats(file, log = console) {
  const days = new Map()
  let timer, writing = Promise.resolve(), dirty = false, disabled = false
  if (file) try {
    for (const row of readJsonFile(file).slice(-30)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(row.day)) continue
      const saved = empty(row.day)
      for (const key of fields) if (Number.isSafeInteger(row[key]) && row[key] > 0) saved[key] = row[key]
      days.set(row.day, saved)
    }
  } catch (error) {
    if (error.code !== 'ENOENT') { disabled = true; log.warn('回复日统计不可读，仅统计本次运行') }
  }
  function snapshot() {
    const today = dayOf(Date.now())
    return [days.get(today) || empty(today), ...[...days.values()].filter(row => row.day !== today)
      .sort((a,b) => b.day.localeCompare(a.day))].slice(0, 30).map(row => ({ ...row }))
  }
  function flush() {
    clearTimeout(timer)
    timer = null
    if (!dirty || !file || disabled) return writing
    dirty = false
    const data = JSON.stringify(snapshot().reverse())
    writing = writing.then(() => atomicWriteFile(file, data)).catch(() => {
      dirty = true
      log.warn('回复日统计保存失败，下次变化时重试')
    })
    return writing
  }
  function add(at, key, count = 1) {
    const day = dayOf(at)
    if (!days.has(day)) days.set(day, empty(day))
    days.get(day)[key] += count
    if (days.size > 30) days.delete([...days.keys()].sort()[0])
    dirty = true
    if (file && !disabled && !timer) timer = setTimeout(flush, 15000).unref()
  }
  return { add, flush, snapshot }
}
