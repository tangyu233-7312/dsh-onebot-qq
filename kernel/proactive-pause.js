import path from 'node:path'
import { readJsonFile, writeJsonFileSync } from '../platform/atomic.js'

const chat = /^(group|private):\d{1,12}$/
const day = 86400000
const zone = 8 * 3600000

export function createProactivePause({ dataDir, now, log }) {
  const file = dataDir && path.join(dataDir, 'state', 'proactive-pause.json')
  let deadlines = new Map()
  let unavailable = false
  if (file) {
    try {
      const saved = readJsonFile(file)
      if (saved?.version !== 1 || !saved.until || typeof saved.until !== 'object' || Array.isArray(saved.until)) throw new Error()
      for (const [key, until] of Object.entries(saved.until)) {
        if (!chat.test(key) || !Number.isSafeInteger(until)) throw new Error()
        if (until > now()) deadlines.set(key, until)
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        unavailable = true
        log.warn('临时安静状态无法读取，已暂停主动接话，请核对状态文件后重启')
      }
    }
  }

  function until(key) {
    const at = deadlines.get(key)
    return at > now() ? at : null
  }
  function active() {
    return [...deadlines].filter(([, end]) => end > now()).map(([chatKey, until]) => ({ chatKey, until }))
  }
  function set(key, duration) {
    if (unavailable) throw new Error('临时安静状态无法读取，请检查状态文件')
    if (!chat.test(key)) throw new Error('聊天标识无效')
    const at = now()
    const next = new Map([...deadlines].filter(([, end]) => end > at))
    if (duration === 'off') next.delete(key)
    else if (duration === 'today') next.set(key, (Math.floor((at + zone) / day) + 1) * day - zone)
    else if (Number.isInteger(duration) && duration >= 1 && duration <= 10080) next.set(key, at + duration * 60000)
    else throw new Error('安静时长需要 1 至 10080 分钟')
    if (file) {
      try { writeJsonFileSync(file, { version: 1, until: Object.fromEntries(next) }, { mode: 0o600 }) }
      catch { throw new Error('临时安静设置保存失败，原状态未变') }
    }
    deadlines = next
    return until(key)
  }
  return { set, until, paused: key => unavailable || until(key) != null, status: () => ({ unavailable, active: active() }) }
}
