import { createAwakeCoordinator } from './awake-coordinator.js'
import { beginAwakeInputState, buildAwakePrompt } from './awake-input.js'
import { createAwakeActivity } from './awake-activity.js'

const FREE_TIME = '自由时间已开启。可以随兴趣观察、翻群、阅读、观看、唱歌、创作或发话，没有必须完成的任务或汇报。'
  + '发完QQ可以继续做自己的事。只写内部正文或留空会进入休息，想安排下次醒来的时间可用wait_for_events，不填时间就只等新消息。'
  + '决定结束整段自由时间才单独调用end_awake。环境消息不必逐条回应。执行具体人类请求时，工具request_id可填写已看到的消息ID，不填按自主行动处理。'

const IDLE_EVENT = '[自由时间内部计时] 休息了一会儿，没有新的QQ请求。可以按兴趣做自己的事、继续休息或结束。无需回复或汇报。'

/** The host keeps running one turn; this layer controls only QQ message admission. */
export function createAwakeRuntime({ ctx, kernel, state, pipeline, config, enabled,
  admit, replay, retain, releasePending, log = console }) {
  const steps = new Map()
  const finishes = new Map()
  const liveAgents = new Map()
  const ended = new Set()
  const activity = createAwakeActivity()
  const idleLimit = () => Math.min(6, Math.max(0, Math.trunc(config().idleWakeLimit ?? 3)))
  const coordinator = createAwakeCoordinator({ dataDir: kernel.dataDir, log,
    onCapture(context, ev, wake) {
      // 查询只在当前活动的待处理队列中暂存，不随消息缓冲写盘。
      if (ev.replyToId && ev._scratch?.quotedMessage) {
        const pending = context.pendingQuotes ??= new Map()
        pending.set(String(ev.replyToId), ev._scratch.quotedMessage)
        if (pending.size > 20) pending.delete(pending.keys().next().value)
      }
      // 只打断同一活动的自主观看。沿用工具收尾的 steer 顺序和消费后的请求授权。
      if (!ev.sender?.isMaster || Number(ev.sender.qq) !== Number(kernel.adminQq)) return
      if (ev.isGroup ? !ev.mentionedSelf && wake?.kind !== 'quote' : wake?.kind !== 'private') return
      context.inputState?.autonomousWatch?.abort()
    },
    onFinish(entry, reason) {
      entry.context.pendingQuotes?.clear()
      entry.context.inputState?.autonomousWatch?.abort()
      activity.finish(entry, reason)
    },
    onExpire: sid => kernel.dsh.cancel(sid, 'expired'),
    submitBatch: async (events, meta) => {
      const context = coordinator.state(meta.sessionId)
      if (!context) throw new Error('自由时间状态已失效')
      if (!events.length) {
        meta.signal.throwIfAborted()
        if (!enabled(meta.chatKey) || !(context.idleWakes < idleLimit())) return { ok: true, skipped: true }
        await admit([], meta, IDLE_EVENT)
        context.idleWakes++
        log.info?.(`[自由时间] 空闲自动唤醒 ${meta.chatKey}（第 ${context.idleWakes} 次）`)
        return { ok: true }
      }
      const tx = beginAwakeInputState(context.inputState || (context.inputState = {}))
      for (const event of events) {
        const key = String(event.replyToId || '')
        if (context.pendingQuotes?.has(key)) {
          tx.quotes.set(key, context.pendingQuotes.get(key))
          context.pendingQuotes.delete(key)
        }
      }
      try {
        const prepared = []
        for (const event of events) {
          meta.signal.throwIfAborted()
          event.wake = event._scratch.awakeNormalWake || { kind: 'awake', reason: '自由时间新消息' }
          event._scratch.awakeDelta = true
          event._scratch.awakeMemoryState = tx
          event._scratch.turnExtras = { awakeEpoch: meta.epoch, awakeBatchId: meta.batchId }
          await pipeline.prepare(event, { deltaState: tx, dedupeProviders: ['kernel:self-log', 'kernel:owner-visit'],
            filter: id => id !== 'stickers' })
          if (!event.stopped) prepared.push(event)
        }
        meta.signal.throwIfAborted()
        if (!prepared.length) return { ok: true, skipped: true }
        kernel.shared.personaRefresh?.prepareSession(meta.sessionId, prepared.at(-1))
        const text = buildAwakePrompt(prepared, { chatKey: meta.chatKey, batchId: meta.batchId })
        // Preparation may span the deadline before the timer gets a chance to run.
        if (!coordinator.isActive(meta.sessionId) || coordinator.epoch(meta.sessionId) !== meta.epoch || !enabled(meta.chatKey)) {
          throw new DOMException('自由时间已结束', 'AbortError')
        }
        await admit(prepared, meta, text)
        tx.commit()
        return { ok: true }
      } catch (error) { tx.rollback(); throw error }
    },
    replay: async (events, meta) => {
      if (['reset', 'unload'].includes(meta.reason)) return { ok: true }
      return replay(events, meta)
    },
  })

  const current = turn => Boolean(turn && coordinator.isActive(turn.sessionId)
    && coordinator.epoch(turn.sessionId) === turn.awakeEpoch && enabled(turn.chatKey))

  function observeInput(turn, events) {
    const context = coordinator.state(turn.sessionId)
    if (!context) return
    if (events.length) context.idleWakes = 0
    const requests = context.requests || (context.requests = new Map())
    for (const event of events) {
      if (event.messageId == null) continue
      requests.set(String(event.messageId), { id: String(event.messageId), at: Date.now(),
        sender: { ...event.sender }, text: event.rawText || event.text || '', wake: event._scratch?.awakeNormalWake || event.wake,
        grants: (event._scratch?.turnExtras?.fileReadGrants || []).map(grant => ({ ...grant, expiresAt: Date.now() + 10 * 60000 })) })
    }
    while (requests.size > 100) requests.delete(requests.keys().next().value)
  }

  function toolTurn(turn, args, exec) {
    if (!turn?.awakeEpoch) return turn
    if (!current(turn)) throw new Error('这段自由时间已结束，请等待新的会话输入')
    const context = coordinator.state(turn.sessionId)
    const request = args?.request_id ? context.requests?.get(String(args.request_id)) : null
    if (args?.request_id && (!request || Date.now() - request.at > 30 * 60000)) throw new Error('请求ID不在近期已消费消息中，不能借用身份')
    const action = { ...turn, awakeActivityId: steps.get(turn.sessionId)?.key || turn.awakeBatchId || 'start',
      isMaster: request?.sender?.isMaster === true, senderQq: Number(request?.sender?.qq) || 0,
      participants: request ? [String(request.sender.qq)] : [],
      triggerMsgId: request ? Number(request.id) : null, awakeReplyTo: request ? Number(request.id) : null,
      wakeKind: request?.wake?.kind || 'free-time', _wakeKind: 'free-time',
      _triggeredBy: request?.sender?.isMaster === true ? 'master' : 'self', fileReadGrants: [],
      awakeInputState: context.inputState,
      memoryRecallTurn: { ...(turn.memoryRecallTurn || {}), text: request?.text || '' },
    }
    for (const key of Object.keys(turn._effects || {})) Object.defineProperty(action, key, {
      enumerable: true, configurable: true, get: () => turn._effects[key], set: value => { turn._effects[key] = value },
    })
    // A file task can paginate its exact authorized attachment; ambient messages confer no file permission.
    const name = String(exec?.name || '').replace(/^.*__/, '')
    if (name === 'read_file') {
      if (request) context.fileTask = request.grants
      action.fileReadGrants = (context.fileTask || []).filter(grant => grant.expiresAt > Date.now())
    }
    return action
  }

  async function start(turn, exec, { minutes } = {}) {
    if (!enabled(turn?.chatKey) || config().enabled === false) return { ok: false, reason: '本会话的自由时间已关闭' }
    if (minutes != null && (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)) {
      return { ok: false, reason: 'minutes 应为 1 至 1440 的整数，留空表示不限时' }
    }
    if (!turn?.chatKey || turn.alarmId || kernel.scopedSessions.has(turn.sessionId)) {
      return { ok: false, reason: '只能在普通QQ聊天会话开启' }
    }
    const agent = exec?.agent
    const presets = (() => { try { return ctx.get('agentPresets') } catch { return null } })()
    if (presets?.composedPreset && agent?.ctx && presets.composedPreset(agent.ctx) !== 'qq-chat') {
      return { ok: false, reason: '自由时间只提供给qq-chat预设' }
    }
    const snapshot = coordinator.start({ chatKey: turn.chatKey, sessionId: turn.sessionId, turn, minutes })
    ended.delete(turn.sessionId)
    if (agent) liveAgents.set(turn.sessionId, agent)
    // Switching collection is synchronous; drain old admission before reporting activation.
    await state.serialize(turn.chatKey, async () => {})
    if (!current(turn)) return { ok: false, reason: '这段自由时间已结束' }
    coordinator.bindTurn(kernel.turnBySession.get(turn.sessionId))
    const context = coordinator.state(turn.sessionId)
    if (!context.inputState) {
      context.idleWakes = 0
      const sources = turn._awakeSourceEvents || []
      context.inputState = {
        shown: new Map([...(turn.awakeRecallShown || []), ...sources.flatMap(event => event._scratch?.turnExtras?.awakeRecallShown || [])]),
        reinforced: new Set([...(turn.awakeRecallReinforced || []), ...sources.flatMap(event => event._scratch?.turnExtras?.awakeRecallReinforced || [])]),
        hints: new Map(),
      }
    }
    if (turn._awakeSourceEvents) { observeInput(turn, turn._awakeSourceEvents); delete turn._awakeSourceEvents }
    retain(turn.sessionId)
    return { ok: true, epoch: snapshot.epoch, expiresAt: snapshot.expiresAt, note: FREE_TIME }
  }

  async function end(turn, exec) {
    if (!current(turn)) return { ok: false, reason: '当前没有进行中的自由时间' }
    // 只收回本活动尚未消费的插话。模型正常收工由宿主完成，不取消正在执行的工具。
    await cancel(turn.sessionId, 'final')
    exec?.concludeTurn?.()
    return { ok: true, note: '自由时间已结束，恢复普通唤醒。无需再次汇报。' }
  }

  async function stopActivity(chatKey, epoch) {
    const row = coordinator.snapshot(chatKey)
    if (!row?.active || row.chatKey !== chatKey || row.epoch !== epoch || !coordinator.isActive(row.sessionId)) {
      return { ok: false, error: '这段自由时间已结束或已更新' }
    }
    if (kernel.dsh.sessions.get(chatKey) !== row.sessionId) return { ok: false, error: '原聊天绑定已变化' }
    const cancelled = await kernel.dsh.cancel(row.sessionId, 'owner')
    return cancelled ? { ok: true, message: '已结束本会话的自由时间' }
      : { ok: false, error: '本地已停止接收，宿主未确认中止' }
  }

  async function wait(turn, args = {}, exec) {
    if (!current(turn)) return { ok: false, reason: '先用start_awake开启自由时间' }
    if (args.seconds != null && args.until != null) return { ok: false, reason: 'seconds和until只能选一个' }
    if (args.seconds != null && (!Number.isFinite(Number(args.seconds)) || Number(args.seconds) < 1 || Number(args.seconds) > 86400)) {
      return { ok: false, reason: 'seconds应为1至86400秒' }
    }
    if (args.until != null && (!/(Z|[+-]\d{2}:\d{2})$/i.test(args.until) || !Number.isFinite(Date.parse(args.until)))) {
      return { ok: false, reason: 'until必须是带时区的ISO时间' }
    }
    return coordinator.wait(turn.sessionId, { signal: exec?.signal,
      timeoutMs: args.seconds == null ? undefined : Number(args.seconds) * 1000, until: args.until,
      step: steps.get(turn.sessionId)?.key })
  }

  async function postExecute(exec, result, next) {
    const decision = await next()
    const sid = String(exec.agent?.session?.id || '')
    if (!coordinator.isActive(sid) || exec.parent || (exec.rootCallId && exec.rootCallId !== exec.callId)
      || exec.signal?.aborted || result?.concludesTurn || decision?.concludesTurn) return decision
    try { await coordinator.flush(sid, { step: steps.get(sid)?.key, signal: exec.signal }) }
    catch (error) {
      if (error.name !== 'AbortError') log.error?.('[自由时间] 新消息提交失败，保留缓冲：' + error.message)
    }
    return decision
  }

  async function stopping({ agent, signal }) {
    const sid = String(agent?.session?.id || '')
    if (!coordinator.isActive(sid)) return
    const last = steps.get(sid)
    if (last?.failed || last?.concluded) {
      await coordinator.finish(sid, { reason: last.failed ? 'error' : 'turn-end' })
      return
    }
    const context = coordinator.state(sid)
    const { epoch, expiresAt } = coordinator.snapshot(sid)
    const options = { signal, step: last?.key }
    const next = Date.now() + Math.min(context.idleWakes + 1, 3) * 5 * 60000
    if (context.idleWakes < idleLimit() && (expiresAt == null || next < expiresAt)) {
      context.idleWakeAt = next
    }
    try {
      while (coordinator.epoch(sid) === epoch && coordinator.isActive(sid)) {
        const result = await coordinator.wait(sid, { ...options, until: context.idleWakeAt })
        if (!result.ok || result.count || result.reason === 'step-delivered') return
        // 被门禁过滤的消息不应放行宿主停轮，也不重置原来的等待期限。
        if (result.reason !== 'timeout') continue
        delete context.idleWakeAt
        if (coordinator.epoch(sid) !== epoch) return
        try {
          const wake = await coordinator.flush(sid, { ...options, idle: true })
          if (wake.reason !== 'skipped') return
        } catch (error) {
          if (error.name === 'AbortError') throw error
          log.warn?.('[自由时间] 自动唤醒提交失败，改为等待新消息：' + error.message)
        }
      }
    } catch (error) {
      if (error.name !== 'AbortError') throw error
    } finally { delete context.idleWakeAt }
  }

  function sessionEvent(session, event) {
    const sid = String(session?.id || '')
    if (!kernel.turnBySession.has(sid) && !coordinator.snapshot(sid)) return
    if (event.type === 'step/start') {
      steps.set(sid, { key: `${event.data?.turn}:${event.data?.step}` })
    } else if (event.type === 'assistant/message') {
      const previous = steps.get(sid) || { key: `${event.data?.turn}:${event.data?.step}` }
      const finish = finishes.get(sid)
      steps.set(sid, { ...previous,
        failed: Boolean(event.data?.interrupted || ['max-tokens', 'error', 'aborted'].includes(finish)),
      })
    } else if (event.type === 'tool/result' && event.data?.concludesTurn) {
      const last = steps.get(sid); if (last) last.concluded = true
    } else if (event.type === 'turn/end') {
      ended.add(sid)
      while (ended.size > 1000) ended.delete(ended.values().next().value)
      void coordinator.turnEnd(sid).catch(error => log.error?.('[自由时间] 收尾失败：' + error.message))
      steps.delete(sid); finishes.delete(sid); liveAgents.delete(sid)
    }
  }

  function stream({ agent, frame }) {
    const sid = String(agent?.session?.id || '')
    if (!coordinator.isActive(sid)) return
    if (frame?.type === 'start') finishes.delete(sid)
    if (frame?.type === 'chunk' && frame.chunk?.type === 'finish') finishes.set(sid, frame.chunk.reason?.kind)
  }

  async function cancel(sid, reason = 'cancelled') {
    const snap = coordinator.snapshot(sid)
    if (!snap) return
    await coordinator.finish(sid, { reason })
    const ids = new Set(coordinator.snapshot(sid)?.pendingRequestIds || [])
    if (!ids.size) return
    let queue
    if (typeof ctx.sessionController.state === 'function') queue = (await ctx.sessionController.state({ sessionId: sid }, new AbortController().signal)).queue
    else queue = liveAgents.get(sid)?.inbox?.nextStep?.map(message => ({ id: message.id, rpcId: message.source?.rpcId }))
    for (const item of queue || []) {
      if (!ids.has(item.rpcId)) continue
      try {
        await ctx.sessionController.updateQueue({ sessionId: sid, itemId: item.id, action: { kind: 'remove' } })
        await coordinator.discardAdmission?.(sid, item.rpcId)
        releasePending(sid, item.rpcId)
      } catch (error) {
        if (error.code !== 'session/queue-item-not-found') throw error
      }
    }
    if (ended.has(sid)) await coordinator.turnEnd(sid)
  }

  return { start, wait, end, current, toolTurn, postExecute, stopping, sessionEvent, stream,
    isActive: coordinator.isActive, isWaiting: coordinator.isWaiting, snapshot: coordinator.snapshot, state: coordinator.state,
    stopActivity, trackTool: activity.trackTool,
    dashboard: () => activity.dashboard(coordinator.snapshot(), kernel.shared.freeTime.snapshot()),
    cancel, close: () => coordinator.close(),
    capture: ev => coordinator.capture(ev, { normalWake: ev._scratch?.awakeNormalWake ?? (ev.wake?.kind === 'awake' ? null : ev.wake) }),
    onConsumed: turn => {
      coordinator.acknowledge(turn.sessionId, turn.requestId)
      coordinator.bindTurn(turn)
      if (turn.awakeEpoch && turn._awakeSourceEvents) {
        observeInput(turn, turn._awakeSourceEvents)
        delete turn._awakeSourceEvents
      }
    },
  }
}
