// 只读关联。改时和取消以闹钟账本为准，提醒发出不能证明约定已履行。
export function memoryDeadline(args, turn, alarms, now = Date.now()) {
  const alarmId = String(args.alarmId || '').trim()
  if (alarmId) {
    if (args.dueAt || args.ttlMinutes != null) throw new Error('关联闹钟后使用闹钟的时间，请勿另填期限')
    const alarm = alarms?.list(turn, args.recipientQq).find(row => row.id === alarmId)
    const settings = alarms?.settings()
    if (!alarm || !settings.enabled || !(turn.chatKey.startsWith('group:') ? settings.groups : settings.private)
      || alarm.status !== 'scheduled' || alarm.dueAt <= now) throw new Error('当前会话没有可关联的待提醒闹钟')
    return { alarmId, dueAt: alarm.dueAt }
  }
  if (args.ttlMinutes != null) {
    const minutes = Number(args.ttlMinutes)
    if (args.dueAt || !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 525600) throw new Error('临时记忆填 1 到 525600 整分钟，不能同时指定截止时间')
    return { dueAt: now + minutes * 60000 }
  }
  if (args.dueAt == null) return {}
  const dueAt = Date.parse(args.dueAt)
  if (!/T.*(?:Z|[+-]\d\d:\d\d)$/i.test(args.dueAt) || !(dueAt > now)) throw new Error('截止时间须为含时区的未来 ISO 时间')
  return { dueAt }
}

export function resolveDeadlines(rows, alarms) {
  if (!rows.some(row => row.alarmId)) return rows
  const byId = new Map((alarms?.snapshot() || []).map(row => [row.id, row]))
  return rows.map(row => {
    if (!row.alarmId) return row
    const alarm = byId.get(row.alarmId)
    const linked = alarm?.chatKey === row.scope ? alarm : null
    const settings = alarms?.settings()
    const allowed = settings?.enabled && (row.scope.startsWith('group:') ? settings.groups : settings.private)
    const status = allowed ? linked?.status || 'unknown' : 'unknown'
    const state = row.state !== 'active' ? row.state : status === 'scheduled' ? 'active'
      : status === 'cancelled' ? 'cancelled' : 'stale'
    return { ...row, dueAt: linked?.dueAt ?? row.dueAt, state, alarmStatus: status }
  })
}
