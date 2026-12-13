// 旧版 timeoutMs 混用秒和毫秒。仅在配置边界还原旧版的实际时长。
export function migrateTimeoutConfig(raw) {
  if (!raw || raw.timeoutUnit === '秒') return raw
  const n = Number(raw.timeoutMs)
  if (!Number.isFinite(n) || n <= 0) return raw
  return { ...raw, timeoutMs: n >= 1000 ? n / 1000 : n, timeoutUnit: '秒' }
}

// 定时器以有符号 32 位毫秒计，新值不允许溢出后立即超时。
export const timeoutField = { type: 'int', unit: '秒', unitKey: 'timeoutUnit', min: 1, max: Math.floor(0x7fffffff / 1000) }

export function timeoutMs(seconds, fallbackSeconds) {
  const n = Number(seconds)
  return Math.round((Number.isFinite(n) && n > 0 ? n : fallbackSeconds) * 1000)
}
