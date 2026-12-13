export function createTurnLifecycle(kernel) {
  const { state, dsh, log, replyTrace } = kernel
  // ── 轮次上下文：绑定到 DSH 的 turn/start → turn/end ─────────
  // ⚠️ `sessionController.prompt()` 只是 **admission**（内部选择 followup 或 steer），模型真正
  //    开始跑是之后的事。所以：
  //    · prompt 提交后先放 pendingTurns（等 turn/start 或 user/message 实际读取）；
  //    · user/message 实际读取后挂到 turnBySession / activeTurns（工具执行时按它认轮）；
  //    · turn/end 才清上下文 + 消费引用锚（旧桥接 consumeTrigger 的语义）。
  //    以前在 runTurn.finally（admission 时）就 pop 锚/清映射，回复发出时只能猜"最后一轮"，
  //    这正是引用引错人的根因。
  const ACTIVE_TURN_TTL_MS = 5 * 60000
  const activeTurnTimers = new Map()
  // 会话 id → TurnContext：工具 execute 拿到的 exec.agent.session.id 就是它。
  const turnSessionTimers = new Map()
  const holdTurnSession = (sessionId, turnCtx) => {
    if (!sessionId) return
    const key = String(sessionId)
    kernel.turnBySession.set(key, turnCtx)
    const old = turnSessionTimers.get(key)
    if (old) clearTimeout(old)
    if (kernel.awake?.isActive(key)) { turnSessionTimers.delete(key); return }
    const timer = setTimeout(() => {
      if (kernel.turnBySession.get(key) === turnCtx) kernel.turnBySession.delete(key)
      turnSessionTimers.delete(key)
    }, ACTIVE_TURN_TTL_MS)
    timer.unref?.()
    turnSessionTimers.set(key, timer)
  }
  const holdActiveTurn = (chatKey, turnCtx) => {
    if (turnCtx.alarmId && dsh.sessions.get(chatKey) !== turnCtx.sessionId) return
    kernel.activeTurns.set(chatKey, turnCtx)
    const old = activeTurnTimers.get(chatKey)
    if (old) clearTimeout(old)
    if (kernel.awake?.isActive(chatKey)) { activeTurnTimers.delete(chatKey); return }
    const timer = setTimeout(() => {
      if (kernel.activeTurns.get(chatKey) === turnCtx) kernel.activeTurns.delete(chatKey)
      activeTurnTimers.delete(chatKey)
    }, ACTIVE_TURN_TTL_MS)
    timer.unref?.()
    activeTurnTimers.set(chatKey, timer)
  }

  // ── DSH 回合与引用锚的绑定 ──────────────────────────────────
  const boundTurnHooks = new Set()
  const runningSessions = new Set()
  const pushPendingTurn = (sessionId, turnCtx) => {
    const key = String(sessionId || '')
    if (!key) return
    const q = kernel.pendingTurns.get(key) || []
    q.push(turnCtx)
    kernel.pendingTurns.set(key, q)
  }
  const removePendingTurn = (sessionId, turnCtx) => {
    const key = String(sessionId || '')
    const q = kernel.pendingTurns.get(key)
    if (!q) return
    const i = q.indexOf(turnCtx)
    if (i >= 0) q.splice(i, 1)
    if (!q.length) kernel.pendingTurns.delete(key)
  }
  /**
   * 这条线上有没有"已提交、还没开始"的回合。
   *
   * ⚠️ 必须带超时（2026-10-30 线上教训）：
   *   prompt 提交成功 ≠ turn/start 会来。模型那轮要是被取消/超时，turn/start 永远不到，
   *   这个 turnCtx 就**永久**留在 pendingTurns 里 —— 而 hasPendingTurn 是「主动接话」的
   *   busy 判据，一旦卡住，那条线**再也不会主动开口**（线上表现：私聊 15:17 说过一次，
   *   之后三个多小时一声不响，群里照常接话）。
   *   activeTurns 早就有 5 分钟 TTL，pendingTurns 之前没有，这是漏的一边。
   */
  const hasPendingTurn = (chatKey) => {
    const now = Date.now()
    let found = false
    for (const [sid, q] of kernel.pendingTurns) {
      const alive = []
      for (const t of q) {
        const born = Number(t?.startedAt || 0)
        if (born && now - born > ACTIVE_TURN_TTL_MS && !kernel.awake?.current(t)) {
          t._finished = true
          replyTrace.mark(t._traceIds, 'pendingExpired', 'consumption_unknown')
          if (t._hasAnchor) state.consumeTurnAnchor(t.chatKey, t.triggerMsgId)
          continue
        }
        alive.push(t)
      }
      if (alive.length !== q.length) {
        if (alive.length) kernel.pendingTurns.set(sid, alive)
        else kernel.pendingTurns.delete(sid)
        log.warn(`[回合] 清理 ${q.length - alive.length} 个超时未开始的 pending 回合（${sid}）`
          + '—— 不清理的话这条线会永远被判 busy，主动接话再也不触发')
      }
      for (const t of alive) if (String(t.chatKey) === String(chatKey)) found = true
    }
    return found
  }
  function bindTurnHooks(sessionId) {
    const key = String(sessionId || '')
    if (!key || boundTurnHooks.has(key)) return
    boundTurnHooks.add(key)
    dsh.onTurnStart(key, () => startPendingTurn(key))
    dsh.onTurnEnd(key, () => finishRunningTurn(key))
    dsh.onInput(key, (requestId) => consumeInput(key, requestId))
  }
  function startPendingTurn(sessionId) {
    const key = String(sessionId || '')
    // The first claimed batch can contain steers before a queued input.
    // Bind attribution only when the durable user/message event names its request.
    runningSessions.add(key)
  }

  function finishRunningTurn(sessionId) {
    const key = String(sessionId || '')
    runningSessions.delete(key)
    const turnCtx = kernel.turnBySession.get(key) || null
    if (turnCtx) {
      if (kernel.turnBySession.get(key) === turnCtx) kernel.turnBySession.delete(key)
      if (kernel.activeTurns.get(turnCtx.chatKey) === turnCtx) kernel.activeTurns.delete(turnCtx.chatKey)
      // 一轮真正结束才消费锚：一轮发多条也只消费一次
      for (const input of turnCtx._inputs || [turnCtx]) {
        input._finished = true
        replyTrace.mark(input._traceIds, 'ended', 'ended_without_confirmed_send')
        if (input._hasAnchor) state.consumeTurnAnchor(input.chatKey, input.triggerMsgId)
      }
      turnCtx._finished = true
      log.debug(`turn/end 清理 ${key} → ${turnCtx.chatKey}#${turnCtx.triggerMsgId ?? '-'}`)
    }
    const st = turnSessionTimers.get(key)
    if (st) { clearTimeout(st); turnSessionTimers.delete(key) }
    if (turnCtx) {
      const at = activeTurnTimers.get(turnCtx.chatKey)
      if (at) { clearTimeout(at); activeTurnTimers.delete(turnCtx.chatKey) }
    }
  }
  // Attribution snapshots differ per input; effects belong to the whole DSH turn.
  // Accessors also retain late updates from an async tool using an earlier snapshot.
  function bindTurnEffects(turn, previous) {
    const effects = previous?._effects || {
      stickersSent: turn.stickersSent || 0,
      imagegenUsed: turn.imagegenUsed || 0,
      stickerNudged: turn.stickerNudged || 0,
      voiceSpoke: turn.voiceSpoke || 0,
      voiceSang: turn.voiceSang || 0,
    }
    turn._effects = effects
    for (const key of Object.keys(effects)) Object.defineProperty(turn, key, {
      enumerable: true, configurable: true,
      get: () => effects[key], set: (value) => { effects[key] = value },
    })
  }
  function consumeInput(sessionId, requestId) {
    if (!requestId) return
    const input = kernel.pendingTurns.get(sessionId)?.find((t) => t.requestId === requestId)
    if (!input) return
    removePendingTurn(sessionId, input)
    input._turnStarted = true
    replyTrace.mark(input._traceIds, 'consumed', 'consumed')
    kernel.awake?.onConsumed(input)
    const previous = kernel.turnBySession.get(sessionId)
    if (!previous) {
      bindTurnEffects(input)
      holdTurnSession(sessionId, input)
      holdActiveTurn(input.chatKey, input)
      return
    }
    const inputs = input.awakeEpoch
      ? [...(previous?._inputs || [previous]).filter(item => item._hasAnchor), input]
      : [...(previous?._inputs || (previous ? [previous] : [])), input]
    // 正式准入把闹钟与其它输入分轮；若宿主/人工控制台仍强行合并，宁可停止副作用，
    // 也不能丢掉alarmId后把已取消提醒冒充普通回复发出去。
    const alarmInputs = inputs.filter(t => t.alarmId)
    const alarmConflict = alarmInputs.length > 0 && inputs.some(t =>
      !t.alarmId || t.alarmId !== alarmInputs[0].alarmId || t.alarmVersion !== alarmInputs[0].alarmVersion)
    if (alarmConflict || previous._alarmConflict) {
      previous._alarmConflict = true
      for (const t of inputs) t._alarmConflict = true
    }
    // A consumed steer is part of the current turn, not another pending turn.
    // Use a fresh snapshot so an already executing send keeps its original attribution.
    const combined = { ...input, _inputs: inputs, _steered: true,
      _alarmConflict: previous._alarmConflict || alarmConflict,
      // Renew only the newest consumed input, not everybody in this turn.
      participants: input.participants,
      _triggeredBy: inputs.every((t) => t._triggeredBy === 'master') ? 'master' : 'other',
    }
    bindTurnEffects(combined, previous)
    if (combined._alarmConflict) log.error('[闹钟] 宿主混合消费了独立提醒与其它输入，已拦截本轮副作用')
    if (inputs.some((t) => ['at', 'quote', 'keyword', 'private'].includes(t.wakeKind))) {
      combined.wakeKind = inputs.findLast((t) => t.wakeKind !== 'followup')?.wakeKind || input.wakeKind
    }
    holdTurnSession(sessionId, combined)
    holdActiveTurn(combined.chatKey, combined)
    log.debug(`插话已读取 ${combined.chatKey}#${input.triggerMsgId}`)
  }

  function close() {
    for (const timers of [turnSessionTimers, activeTurnTimers]) {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
    runningSessions.clear()
    boundTurnHooks.clear()
    kernel.activeTurns.clear()
    kernel.turnBySession.clear()
    kernel.pendingTurns.clear()
  }

  return { holdTurnSession, holdActiveTurn, bindTurnHooks, pushPendingTurn, removePendingTurn,
    hasPendingTurn, runningSessions, close }
}
