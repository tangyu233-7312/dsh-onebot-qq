/** 每个DSH会话独立计数；只管理人设重读，不参与主动接话准入或其它插件预算。 */
export function createPersonaRefresh({ currentName, interval, prompt }) {
  const sessions = new Map()
  const every = () => Math.max(2, Math.min(60, Math.round(Number(interval()) || 15)))

  function prepareSession(sessionId, ev) {
    if (!sessionId || ev.stopped) return
    const id = String(sessionId)
    const name = currentName()
    let state = sessions.get(id)
    if (!state || state.name !== name) state = { name, replies: 0, required: true, awakeActivities: new Set() }
    sessions.delete(id)
    sessions.set(id, state)
    while (sessions.size > 256) sessions.delete(sessions.keys().next().value)
    if (state.replies >= every()) state.required = true
    if (ev._scratch.personaRefreshHint) ev.hint = ev.hint.filter(hint => hint !== ev._scratch.personaRefreshHint)
    ev._scratch.personaRefreshHint = ''
    if (state.required) {
      const hint = prompt('persona.refresh', { turns: every() })
        || '[人设复读：新会话或已满 ' + every() + ' 次成功回复；先调用 read_persona({"which":"md"}) 读取当前人设正文，再回答。]'
      ev._scratch.personaRefreshHint = hint
      ev.hint.push(hint)
    }
  }

  function required(sessionId) {
    const state = sessions.get(String(sessionId || ''))
    return !!state && (state.name !== currentName() || state.required || state.replies >= every())
  }

  function markRead(sessionId, name) {
    const state = sessions.get(String(sessionId || ''))
    if (!state) return
    state.name = name || currentName()
    state.replies = 0
    state.required = false
  }

  function onDelivered(rec) {
    const turn = rec.turnCtx
    const state = sessions.get(String(turn?.sessionId || ''))
    if (!state || state.name !== currentName() || rec.conversationReply !== true
      || String(rec.target) !== String(turn.chatKey) || turn._submissionFailed) return
    const activity = turn.awakeActivityId || turn.awakeBatchId
    if (turn.awakeEpoch && activity) {
      const key = `${turn.awakeEpoch}:${activity}`
      const counted = state.awakeActivities || (state.awakeActivities = new Set())
      if (counted.has(key)) return
      counted.add(key)
      while (counted.size > 256) counted.delete(counted.values().next().value)
    } else {
      if (turn._personaRefreshCounted) return
      turn._personaRefreshCounted = true
    }
    state.replies += 1
    if (state.replies >= every()) state.required = true
  }

  return { prepareSession, required, markRead, onDelivered }
}
