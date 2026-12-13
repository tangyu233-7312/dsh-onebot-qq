const CAPACITY = 80

export function createReplyTrace() {
  const recent = new Map()
  let nextId = 0

  function begin(ev, at) {
    const id = ++nextId
    recent.set(id, { id, chatType: ev.isGroup ? 'group' : 'private', at,
      stages: { received: 0 }, outcome: 'processing' })
    if (recent.size > CAPACITY) recent.delete(recent.keys().next().value)
    return id
  }

  function mark(ids, stage, outcome) {
    const now = Date.now()
    for (const id of ids || []) {
      const item = recent.get(id)
      if (!item) continue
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
    mark([id], 'ingressFinished', outcome)
  }

  return { begin, mark, finishInbound,
    snapshot: () => [...recent.values()].reverse().slice(0, 20).map(item => ({ ...item, stages: { ...item.stages } })),
  }
}
