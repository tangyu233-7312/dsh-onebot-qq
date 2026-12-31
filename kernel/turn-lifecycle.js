import { privateInputSettled } from './inbound-batch.js'

const PROGRESS_EVENTS = new Set(['step/start', 'step/end', 'llm/retry', 'tool/call', 'tool/result', 'assistant/message'])

// 插话和自由时间的各次请求独立归属，共用本轮的工具额度与人设读取记录。
export function shareTurnEffects(turn, effects = {
  personaReadKinds: turn.personaReadKinds || new Set(),
  stickersSent: turn.stickersSent || 0,
  imagegenUsed: turn.imagegenUsed || 0,
  stickerNudged: turn.stickerNudged || 0,
  voiceSpoke: turn.voiceSpoke || 0,
  voiceSang: turn.voiceSang || 0,
}) {
  turn._effects = effects
  for (const key of Object.keys(effects)) Object.defineProperty(turn, key, {
    enumerable: true, configurable: true,
    get: () => effects[key], set: value => { effects[key] = value },
  })
}

export function createTurnLifecycle(kernel, prefix, getRuntime) {
  const { state, dsh, log, replyTrace } = kernel
  const { toolTrace } = replyTrace
  // ── 轮次上下文：绑定到 DSH 的 turn/start → turn/end ─────────
  // ⚠️ `sessionController.prompt()` 只是 **admission**（内部选择 followup 或 steer），模型真正
  //    开始跑是之后的事。所以：
  //    · prompt 提交后先放 pendingTurns（等 turn/start 或 user/message 实际读取）；
  //    · user/message 实际读取后挂到 turnBySession / activeTurns（工具执行时按它认轮）；
  //    · turn/end 才清上下文 + 消费引用锚（旧桥接 consumeTrigger 的语义）。
  //    以前在 runTurn.finally（admission 时）就 pop 锚/清映射，回复发出时只能猜"最后一轮"，
  //    这正是引用引错人的根因。
  const CHECK_MS = 5 * 60000
  const turnSessionTimers = new Map()
  // 复用在途回合表。资格不依赖工具诊断或近期明细，随 turn/end 一并释放。
  const runningSessions = new Map()
  // 五分钟仅作失联检查。会话映射、活跃标记和引用锚由同一个收尾函数一起释放。
  function watch(key, misses = 0) {
    clearTimeout(turnSessionTimers.get(key))
    const timer = setTimeout(() => {
      if (turnSessionTimers.get(key) !== timer) return
      const status = dsh.agentStatus?.(key)
      if (kernel.awake?.isActive(key) || status === 'running') return watch(key)
      // 旧宿主可能没有 agents。若能持续看到步骤、重试或工具进展，也不会走到这里。
      if (status !== 'idle' && misses < 2) return watch(key, misses + 1)
      log.warn('[回合] 长时间未收到结束事件，宿主已空闲或连续无法确认运行，释放本轮上下文')
      finishRunningTurn(key)
    }, CHECK_MS)
    timer.unref?.()
    turnSessionTimers.set(key, timer)
  }
  // 允许首步门禁读人设，之后每步只能独立发送一条。前一条必须同时有 QQ 确认
  // 和匹配的宿主成功回执。任何异常都使本轮失去资格，不中断实际工具执行。
  function observeSequence(flow, turn, type, data) {
    if (!flow || flow.phase === 'blocked') return
    if (flow.turn != null && data.turn != null && data.turn !== flow.turn) return
    if (type === 'step/start') {
      if (flow.phase !== 'ready' || (data.step != null && data.step !== flow.step + 1)) flow.phase = 'blocked'
      return
    }
    if (type === 'assistant/message') {
      const parts = data.message?.content
      const calls = Array.isArray(parts) ? parts.filter(p => p?.type === 'tool-call') : []
      const sole = calls.length === 1 ? calls[0] : null
      if (flow.phase !== 'ready' || !sole?.id || (data.step != null && data.step !== flow.step + 1)) {
        flow.phase = 'blocked'
        return
      }
      flow.id = sole.id
      flow.step++
      if (sole.name === prefix + 'send_message') flow.phase = 'send'
      else if (flow.step === 1 && turn._personaHinted && sole.name === prefix + 'read_persona') flow.phase = 'persona'
      else flow.phase = 'blocked'
      return
    }
    if (type === 'tool/call') {
      if (!flow.id || data.callId !== flow.id || (data.step != null && data.step !== flow.step)
        || data.name !== prefix + (flow.phase === 'persona' ? 'read_persona' : 'send_message')) flow.phase = 'blocked'
      return
    }
    if (type === 'tool/result') {
      const msg = data.message
      const ok = flow.id && msg?.toolCallId === flow.id && msg.isError === false
        && (data.step == null || data.step === flow.step)
      if (ok && flow.phase === 'receipt') {
        flow.hasSent = true
        flow.phase = 'ready'
      } else if (ok && flow.phase === 'persona' && turn.personaReadKinds?.has('md') === true) {
        flow.phase = 'ready'
      } else flow.phase = 'blocked'
      flow.id = undefined
    }
  }

  function noteEvent(sessionId, event, session) {
    if (!PROGRESS_EVENTS.has(event.type) && event.type !== 'request/header') return
    const key = String(sessionId)
    toolTrace.observe(key, event, session)
    if (event.type === 'request/header') return
    if (turnSessionTimers.has(key)) watch(key)
    const turn = kernel.turnBySession.get(key)
    if (!turn || turn._finished) return
    if (event.type === 'assistant/message') replyTrace.mark(turn._traceIds, 'modelOutput')
    if (turn.wakeKind !== 'private' || turn._steered || turn.awakeEpoch || turn.alarmId) return
    observeSequence(runningSessions.get(key), turn, event.type, event.data || {})
  }

  function privateEndGate(turn, exec, sid, flow) {
    const policy = getRuntime?.()?.toolPolicy
    if (policy?.privateFinal === false) return 'disabled'
    if (flow?.foreignInput || turn._steered || turn.arrivedDuringTurn || kernel.pendingTurns.get(sid)?.length) return 'input'
    if (turn._finished || turn._submissionFailed || kernel.turnBySession.get(sid) !== turn
      || kernel.scopedSessions.has(sid) || kernel.awake?.isActive(sid) || exec?.signal?.aborted) return 'inactive'
    if (flow?.phase !== 'send' || flow.id !== exec?.callId || exec.parent
      || (exec.rootCallId && exec.rootCallId !== exec.callId)) return 'sequence'
    if (flow.hasSent && policy?.privateSeries === false) return 'series_off'
    return typeof exec.concludeTurn === 'function' ? 'eligible' : 'unsupported'
  }

  // 只观察当前私聊已确认的投递。资格与模型声明分开，省略或 false 均正常继续。
  function concludePrivateReply(turn, exec, final, blocked, receipt) {
    if (turn.wakeKind !== 'private' || turn.isGroup || turn.awakeEpoch || turn.alarmId) return
    const sid = String(turn.sessionId)
    const flow = runningSessions.get(sid)
    const gate = blocked || privateEndGate(turn, exec, sid, flow)
    // 前序省略或 false 只表示允许继续。true 一旦提出，不得在同一轮重新取得资格。
    if (flow && kernel.turnBySession.get(sid) === turn) {
      flow.phase = gate === 'eligible' && (final === undefined || final === false) ? 'receipt' : 'blocked'
    }
    // 查询后的发送在原路径上始终是 sequence。观察结论绝不反写 gate 或恢复 flow。
    const safe = gate === 'sequence' && !exec?.parent && (!exec?.rootCallId || exec.rootCallId === exec.callId)
      && typeof exec?.concludeTurn === 'function' && receipt?.messageId != null && receipt.target === turn.chatKey
      && privateInputSettled(turn, state.get(turn.chatKey))
    toolTrace.privateReply(sid, exec?.callId, final, gate, flow?.hasSent, { safe, split: !!receipt?.messageIds })
    if (final === true && gate === 'eligible') {
      try {
        exec.concludeTurn()
        toolTrace.requestedEnd(sid, exec.callId)
      } catch { log.warn('[收尾] 宿主未接受提前结束，按普通回合继续') }
    }
  }
  const holdTurnSession = (sessionId, turnCtx) => {
    if (!sessionId) return
    const key = String(sessionId)
    kernel.turnBySession.set(key, turnCtx)
    watch(key)
  }
  const holdActiveTurn = (chatKey, turnCtx) => {
    if (turnCtx.alarmId && dsh.sessions.get(chatKey) !== turnCtx.sessionId) return
    kernel.activeTurns.set(chatKey, turnCtx)
  }

  // ── DSH 回合与引用锚的绑定 ──────────────────────────────────
  const boundTurnHooks = new Set()
  const pushPendingTurn = (sessionId, turnCtx) => {
    const key = String(sessionId || '')
    if (!key) return
    const q = kernel.pendingTurns.get(key) || []
    turnCtx._queuedAt = Date.now()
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
  function pendingExpired(sid, t, now) {
    const born = t._queuedAt ?? t.startedAt
    return born != null && now - born > CHECK_MS && !runningSessions.has(sid) && !kernel.turnBySession.has(sid)
      && !kernel.awake?.current(t) && dsh.agentStatus?.(sid) !== 'running'
  }
  function workCounts() {
    const now = Date.now()
    let pending = 0
    for (const [sid, q] of kernel.pendingTurns) {
      for (const t of q) if (!pendingExpired(sid, t, now)) pending++
    }
    return { running: new Set([...runningSessions.keys(), ...kernel.turnBySession.keys()]).size, pending }
  }
  /**
   * 这条线上有没有"已提交、还没开始"的回合。
   *
   * ⚠️ 必须带超时（2026-10-30 线上教训）：
   *   prompt 提交成功 ≠ turn/start 会来。模型那轮要是被取消/超时，turn/start 永远不到，
   *   这个 turnCtx 就**永久**留在 pendingTurns 里 —— 而 hasPendingTurn 是「主动接话」的
   *   busy 判据，一旦卡住，那条线**再也不会主动开口**（线上表现：私聊 15:17 说过一次，
   *   之后三个多小时一声不响，群里照常接话）。
   *   前一轮仍在运行时，排在后面的输入要等它结束后才开始计算失联时间。
   */
  const hasPendingTurn = (chatKey) => {
    const now = Date.now()
    let found = false
    for (const [sid, q] of kernel.pendingTurns) {
      const alive = []
      for (const t of q) {
        if (pendingExpired(sid, t, now)) {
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
    dsh.onTurnStart(key, event => startPendingTurn(key, event))
    dsh.onTurnEnd(key, event => finishRunningTurn(key, event))
    dsh.onInput(key, (requestId, kind) => consumeInput(key, requestId, kind))
  }
  function startPendingTurn(sessionId, event) {
    const key = String(sessionId || '')
    // The first claimed batch can contain steers before a queued input.
    // Bind attribution only when the durable user/message event names its request.
    runningSessions.set(key, { turn: event?.data?.turn, phase: 'ready', step: 0, hasSent: false })
    toolTrace.start(key, event?.data?.turn, prefix)
    watch(key)
  }

  function finishRunningTurn(sessionId, event) {
    const key = String(sessionId || '')
    toolTrace.finish(key, event?.data?.reason?.kind, event?.time)
    runningSessions.delete(key)
    clearTimeout(turnSessionTimers.get(key))
    turnSessionTimers.delete(key)
    for (const t of kernel.pendingTurns.get(key) || []) t._queuedAt = Date.now()
    const turnCtx = kernel.turnBySession.get(key) || null
    if (turnCtx) {
      if (turnCtx._proactiveSample && !turnCtx._steered && !turnCtx._submissionFailed && event?.data?.reason?.kind === 'completed') {
        turnCtx._proactiveSample.completed = true
      }
      if (kernel.turnBySession.get(key) === turnCtx) kernel.turnBySession.delete(key)
      if (kernel.activeTurns.get(turnCtx.chatKey) === turnCtx) kernel.activeTurns.delete(turnCtx.chatKey)
      // 一轮真正结束才消费锚：一轮发多条也只消费一次
      for (const input of turnCtx._inputs || [turnCtx]) {
        input._finished = true
        replyTrace.mark(input._traceIds, 'ended', 'ended_without_confirmed_send')
        if (input._hasAnchor) state.consumeTurnAnchor(input.chatKey, input.triggerMsgId)
      }
      turnCtx._finished = true
      if (turnCtx._effects) turnCtx._effects.closed = true
      log.debug(`turn/end 清理 ${key} → ${turnCtx.chatKey}#${turnCtx.triggerMsgId ?? '-'}`)
    }
  }
  function consumeInput(sessionId, requestId, kind) {
    const input = requestId && kernel.pendingTurns.get(sessionId)?.find((t) => t.requestId === requestId)
    if (!input) {
      // 同一宿主会话也可能由网页插话。只标记真实用户输入，不绑定 QQ 身份或运行时上下文。
      if (kind === 'user') {
        const flow = runningSessions.get(sessionId)
        if (flow) flow.foreignInput = true
        toolTrace.consumed(sessionId)
      } else if (kind !== 'runtime-context' && kind !== 'time-context') {
        toolTrace.additionalContext(sessionId)
      }
      return
    }
    removePendingTurn(sessionId, input)
    input._turnStarted = true
    toolTrace.consumed(sessionId, input._traceIds, input)
    replyTrace.mark(input._traceIds, 'consumed', 'consumed')
    const effects = input._onConsumed || []
    delete input._onConsumed
    for (const effect of effects) {
      try { effect() } catch { log.warn('[回合] 消费记账失败，继续处理当前消息') }
    }
    kernel.awake?.onConsumed(input)
    const previous = kernel.turnBySession.get(sessionId)
    if (!previous) {
      shareTurnEffects(input)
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
      isMaster: inputs.every(t => t.isMaster === true),
      _replyAuthors: input.awakeEpoch ? undefined : new Map([...(previous._replyAuthors || []), ...(input._replyAuthors || [])]),
    }
    shareTurnEffects(combined, previous._effects)
    if (combined._alarmConflict) log.error('[闹钟] 宿主混合消费了独立提醒与其它输入，已拦截本轮副作用')
    if (inputs.some((t) => ['at', 'quote', 'keyword', 'private'].includes(t.wakeKind))) {
      combined.wakeKind = inputs.findLast((t) => t.wakeKind !== 'followup')?.wakeKind || input.wakeKind
    }
    holdTurnSession(sessionId, combined)
    holdActiveTurn(combined.chatKey, combined)
    log.debug(`插话已读取 ${combined.chatKey}#${input.triggerMsgId}`)
  }

  function close() {
    toolTrace.clear()
    for (const timer of turnSessionTimers.values()) clearTimeout(timer)
    turnSessionTimers.clear()
    runningSessions.clear()
    boundTurnHooks.clear()
    for (const turn of kernel.turnBySession.values()) {
      turn._finished = true
      if (turn._effects) turn._effects.closed = true
    }
    kernel.activeTurns.clear()
    kernel.turnBySession.clear()
    kernel.pendingTurns.clear()
  }

  return { holdTurnSession, holdActiveTurn, bindTurnHooks, pushPendingTurn, removePendingTurn,
    hasPendingTurn, runningSessions, noteEvent, concludePrivateReply, workCounts, close }
}
