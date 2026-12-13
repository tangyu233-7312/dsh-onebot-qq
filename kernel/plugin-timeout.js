// 旧版 timeoutMs 混用秒和毫秒。仅在配置边界还原旧版的实际时长。
export function migrateTimeoutConfig(raw) {
  return migrateSecondFields(raw, ['timeoutMs'])
}

export function migrateSecondFields(raw, fields) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const next = { ...raw }
  for (const key of fields) {
    const unit = key.replace(/Ms$/, 'Unit')
    const n = Number(raw[key])
    if (raw[unit] === '秒' || !Number.isFinite(n) || n <= 0) continue
    next[key] = n >= 1000 ? n / 1000 : n
    next[unit] = '秒'
  }
  return next
}

// 定时器以有符号 32 位毫秒计，新值不允许溢出后立即超时。
export const timeoutField = { type: 'int', unit: '秒', unitKey: 'timeoutUnit', min: 1, max: Math.floor(0x7fffffff / 1000) }

export function timeoutMs(seconds, fallbackSeconds) {
  const n = Number(seconds)
  return Math.round((Number.isFinite(n) && n > 0 ? n : fallbackSeconds) * 1000)
}
