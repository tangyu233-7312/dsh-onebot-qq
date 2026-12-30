import { createDailyStats } from './reply-daily.js'
import { createToolTrace } from './tool-trace.js'

const CAPACITY = 80
const gateReasons = new Set(['gate-wake:blocklist', 'gate-wake:ignore-group', 'gate-wake:group-allowlist', 'gate-wake:allowed-users'])

function inboundOutcome(ev) {
  const reason = String(ev.stopReason || '')
  if (reason === 'gate-wake:not-woken') return 'not_woken'
  if (reason === 'gate-wake:keyword-cooldown') return 'cooldown'
  if (reason.startsWith('private-friend-gate:') || reason.startsWith('pre-gate ') || gateReasons.has(reason)) return 'gated'
  return ev.stopped ? 'handled_or_blocked' : 'not_woken'
}

export function createReplyTrace(file, log, getRuntime) {
  const stats = createDailyStats(file, log)
  const recent = new Map()
  const toolTrace = createToolTrace(recent, getRuntime)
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

  // 群消息先判唤醒。提前占位再删除会挤掉仍在等待回执的记录。
  function trackInbound(ev, at) {
    return ev._scratch.traceId ??= begin(ev, at)
  }

  function finishInbound(ev, at, countUnwokenGroups = false) {
    const id = ev._scratch.traceId
    if (id && recent.get(id)?.outcome !== 'processing') return
    const outcome = inboundOutcome(ev)
    if (ev.isGroup && outcome === 'not_woken') {
      if (countUnwokenGroups && !ev._scratch.notice) {
        stats.add(at, 'incoming')
        stats.add(at, 'notWoken')
      }
      return
    }
    const traceId = trackInbound(ev, at)
    if (outcome === 'not_woken') stats.add(at, 'notWoken')
    if (outcome === 'gated') stats.add(at, 'gated')
    mark([traceId], 'ingressFinished', outcome)
  }

  return { begin, mark, context, trackInbound, finishInbound, runTool, daily: stats.snapshot, flush: stats.flush,
    toolTrace, catalog: toolTrace.catalog, toolResult: toolTrace.toolResult,
    snapshot: () => [...recent.values()].reverse().slice(0, 20).map(item => ({ ...item, stages: { ...item.stages },
      ...(item.context ? { context: { ...item.context } } : {}),
      ...toolTrace.snapshot(item),
      ...(item.tools ? { tools: { ...item.tools } } : {}) })),
  }
}
