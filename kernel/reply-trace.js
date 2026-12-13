import { createDailyStats } from './reply-daily.js'

const CAPACITY = 80

export function createReplyTrace(file, log) {
  const stats = createDailyStats(file, log)
  const recent = new Map()
  let nextId = 0

  function begin(ev, at) {
    const id = ++nextId
    const proactive = ev.wake?.kind === 'proactive'
    stats.add(at, proactive ? 'proactive' : 'incoming')
    const source = proactive ? (ev.wake.reason === 'topic' ? 'topic' : 'silence') : 'incoming'
    recent.set(id, { id, chatType: ev.isGroup ? 'group' : 'private', source, at,
      stages: proactive ? { candidate: 0 } : { received: 0 }, outcome: 'processing' })
    if (recent.size > CAPACITY) recent.delete(recent.keys().next().value)
    return id
  }

  // 合批的每条轨迹展示整批装配量，只保留计数，不持有图片、正文、账号或记忆编号。
  function context(ids, events, images = []) {
    if (!ids?.length) return
    const parts = images.filter(image => image?.data && image.mediaType)
    const counts = { messages: events.length, images: parts.length,
      historyImages: parts.filter(image => image.name?.startsWith('qq-history:')).length,
      memories: events.reduce((sum, ev) => sum + (ev._scratch?.memoryCount || 0), 0) }
    for (const id of ids) {
      const row = recent.get(id)
      if (row) row.context = counts
    }
  }

  // Parallel tools contribute their own elapsed time, independent of wall time to the first reply.
  async function runTool(ids, execute) {
    const rows = (ids || []).map(id => recent.get(id)).filter(Boolean)
    if (!rows.length) return execute()
    const started = Date.now()
    stats.add(started, 'tools')
    for (const row of rows) {
      row.tools ??= { calls: 0, running: 0, failed: 0, elapsedMs: 0 }
      row.tools.calls++
      row.tools.running++
    }
    let failed = true
    try {
      const value = await execute()
      failed = value?.ok === false || value?.isError === true
      return value
    } finally {
      const elapsed = Math.max(0, Date.now() - started)
      if (failed) stats.add(started, 'failedTools')
      for (const { tools } of rows) {
        tools.running--
        tools.elapsedMs += elapsed
        if (failed) tools.failed++
      }
    }
  }

  function mark(ids, stage, outcome) {
    const now = Date.now()
    for (const id of ids || []) {
      const item = recent.get(id)
      if (!item) continue
      if (outcome === 'sent' && item.outcome !== 'sent') {
        stats.add(item.at, 'sent')
        stats.add(item.at, 'elapsedMs', Math.max(0, now - item.at))
      }
      item.stages[stage] ??= Math.max(0, now - item.at)
      if (outcome && item.outcome !== 'sent'
        && !(outcome === 'ended_without_confirmed_send' && item.outcome === 'send_unconfirmed')) item.outcome = outcome
    }
  }

  function finishInbound(ev) {
    const id = ev._scratch.traceId
    const item = recent.get(id)
    if (!item || item.outcome !== 'processing') return
    const reason = String(ev.stopReason || '')
    let outcome = 'not_woken'
    if (reason === 'gate-wake:keyword-cooldown') outcome = 'cooldown'
    else if (reason.startsWith('private-friend-gate:') || reason.startsWith('pre-gate ')
      || ['blocklist', 'ignore-group', 'group-allowlist', 'allowed-users'].some(name => reason === `gate-wake:${name}`)) outcome = 'gated'
    else if (reason !== 'gate-wake:not-woken' && ev.stopped) outcome = 'handled_or_blocked'
    if (outcome === 'not_woken') stats.add(item.at, 'notWoken')
    if (outcome === 'gated') stats.add(item.at, 'gated')
    mark([id], 'ingressFinished', outcome)
  }

  return { begin, mark, context, finishInbound, runTool, daily: stats.snapshot, flush: stats.flush,
    snapshot: () => [...recent.values()].reverse().slice(0, 20).map(item => ({ ...item, stages: { ...item.stages },
      ...(item.context ? { context: { ...item.context } } : {}),
      ...(item.tools ? { tools: { ...item.tools } } : {}) })),
  }
}
