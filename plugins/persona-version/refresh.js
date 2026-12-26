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

  function required(sessionId, turn) {
    const state = sessions.get(String(sessionId || ''))
    if (!state) return false
    if (state.name !== currentName()) return true
    // 周期门槛在本轮刚送达时跨过，允许此轮把剩下的事情做完。
    // 已提示重读的输入、新人设、下一轮和自由活动仍按正常门禁处理。
    if (turn?._effects && !turn.awakeEpoch && !turn._personaHinted && state.dueTurn?.deref() === turn._effects) return false
    return state.required || state.replies >= every()
  }

  function markRead(sessionId, name) {
    const state = sessions.get(String(sessionId || ''))
    if (!state) return
    state.name = name || currentName()
    state.replies = 0
    state.required = false
    delete state.dueTurn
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
      const owner = turn._effects || turn
      if (owner._personaRefreshCounted) return
      owner._personaRefreshCounted = true
    }
    state.replies += 1
    if (!state.required && state.replies >= every()) {
      state.required = true
      // 不能让等待下次重读的会话保留整轮搜索缓存。
      if (!turn.awakeEpoch && turn._effects) state.dueTurn = new WeakRef(turn._effects)
    }
  }

  return { prepareSession, required, markRead, onDelivered }
}
