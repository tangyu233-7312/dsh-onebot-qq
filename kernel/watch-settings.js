// 定时、主动接话和普通点看分别计数。点看上限为零表示不限。
export const WATCH_DEFAULTS = Object.freeze({ everyMinutes: 240, maxPerDay: 6, chatMaxPerDay: 6, masterMaxPerDay: 20 })

export function watchSettings(cfg) {
  const value = key => Number.isFinite(Number(cfg[key])) ? Number(cfg[key]) : WATCH_DEFAULTS[key]
  const enabled = cfg.enabled !== false
  const maxPerDay = Math.max(0, value('maxPerDay'))
  return {
    enabled,
    timer: enabled && cfg.autoEnabled === true && maxPerDay > 0,
    everyMinutes: Math.max(1, value('everyMinutes')),
    maxPerDay,
    chatMaxPerDay: Math.max(0, value('chatMaxPerDay')),
    masterMaxPerDay: Math.max(0, value('masterMaxPerDay')),
  }
}
