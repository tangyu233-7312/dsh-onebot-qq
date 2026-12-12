import { readJsonFile, writeJsonFileSync } from '../platform/atomic.js'

const DEFAULTS = {
  sticker: [['stickerPerMinute', 8, 60000]], tts: [['ttsPerMinute', 6, 60000]],
  image: [['imagePerHour', 12, 3600000], ['imagePerDay', 40, 86400000]],
  video: [['videoPerHour', 12, 3600000], ['videoPerDay', 40, 86400000]],
  sing: [['singPerHour', 6, 3600000], ['singPerDay', 20, 86400000]],
  qzone: [['qzonePerDay', 3, 86400000]],
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validState = value => record(value) && value.version === 1 && record(value.uses)
  && Object.values(value.uses).every(rows => Array.isArray(rows)
    && rows.every(time => Number.isFinite(time) && time >= 0))

/** Shared rolling allowances survive restarts and cannot be renewed by reopening a session. */
export function createFreeTimeBudget({ file, config = () => ({}), active = () => false, now = Date.now }) {
  let state = { version: 1, uses: {} }
  let unavailable = ''
  try {
    const loaded = readJsonFile(file)
    if (validState(loaded)) state = loaded
    else unavailable = '自由时间额度账本格式无效，请修复账本后重启机器人'
  } catch (error) {
    if (error.code !== 'ENOENT') unavailable = '自由时间额度账本无法读取，请修复账本后重启机器人'
  }
  const status = () => unavailable ? { ok: false, blocked: true, unavailable: true, reason: unavailable } : { ok: true }
  const windows = kind => (Object.hasOwn(DEFAULTS, kind) ? DEFAULTS[kind] : []).map(([key, fallback, span]) => ({
    key, span, cap: Math.max(0, Math.min(10000, Math.floor(Number(config()[key] ?? fallback) || 0))),
  }))
  return {
    status,
    active: turn => Boolean(turn?.awakeEpoch && active(turn)),
    limit: kind => windows(kind).at(-1)?.cap ?? 0,
    claim(turn, kind) {
      if (!turn?.awakeEpoch || !active(turn)) return { ok: false, reason: '自由时间已结束' }
      if (config().enabled === false) return { ok: false, blocked: true, reason: '自由时间功能已关闭' }
      if (unavailable) return status()
      const at = now(), rules = windows(kind)
      if (!rules.length) return { ok: false, reason: '未知自由时间额度' }
      const rows = (state.uses[kind] || []).filter(time => time > at - 86400000).sort((a, b) => a - b)
      let retryAfterMs = 0
      for (const rule of rules) {
        if (!rule.cap) return { ok: false, blocked: true, reason: '自由时间中的这项能力已关闭' }
        const recent = rows.filter(time => time > at - rule.span)
        if (recent.length >= rule.cap) retryAfterMs = Math.max(retryAfterMs, recent[recent.length - rule.cap] + rule.span - at)
      }
      if (retryAfterMs > 0) return { ok: false, blocked: true, retryAfterMs,
        retryAt: at + retryAfterMs, reason: '这项自由时间额度暂时用完，可以做别的事或等待恢复' }
      const next = { version: 1, uses: { ...state.uses, [kind]: [...rows, at].sort((a, b) => a - b) } }
      try { writeJsonFileSync(file, next, { mode: 0o600 }) } catch {
        unavailable = '自由时间额度账本无法保存，已暂停自由时间能力；请修复账本后重启机器人'
        return status()
      }
      state = next
      return { ok: true }
    },
  }
}
