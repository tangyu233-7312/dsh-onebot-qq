import { PrivateObservation, observationCounters, privateObservationEnabled } from './private-observation.js'

// 只观察已绑定 QQ 会话的 DSH 事件。每批、每条已消费插话共享所在回合的诊断。
// 不读历史、不解析消息正文。事件配对只在步骤内用调用 ID，列表不存参数、原始回执或推理。
const MAX_STEPS = 12
const MAX_CALLS_PER_STEP = 10
// 只在正常结束时累计，按轮首个已确认的同聊天私聊发送计一次。无逐日、会话或用户分桶。
const FIELDS = ['sent', 'eligible', 'missing', 'more', 'done', 'requested', 'confirmed', 'ended',
  'input', 'tools', 'text', 'other', 'textMs', 'timed']
const INDEX = Object.fromEntries(FIELDS.map((k, i) => [k, i]))
const SERIES_FIELDS = ['sent', 'done', 'requested', 'confirmed', 'ended', 'input']
const SERIES = Object.fromEntries(SERIES_FIELDS.map((k, i) => [k, i]))

function classify(end, observed, view, step, time) {
  if (Number.isSafeInteger(time) && time >= observed.receiptAt) end.ms = time - observed.receiptAt
  end.after = observed.input ? 'input' : observed.tools ? 'tools' : observed.text ? 'text'
    : view.concludedAt === end.step && step.n === end.step ? 'ended' : 'other'
}

function finishPrivate(state, totals, seriesTotals, time) {
  const { view, step } = state
  const end = view.privateEnd
  if (!end || view.end !== 'completed') return
  classify(end, state, view, step, time)
  const last = view.seriesEnd
  if (last) {
    classify(last, state.series, view, step, time)
    if (last.gate === 'eligible') {
      seriesTotals[SERIES.sent]++
      if (last.choice === 'done') seriesTotals[SERIES.done]++
      if (last.requested) seriesTotals[SERIES.requested]++
      if (last.confirmed) seriesTotals[SERIES.confirmed]++
      if (last.after === 'ended') seriesTotals[SERIES.ended]++
      if (last.after === 'input') seriesTotals[SERIES.input]++
    }
  }
  totals[INDEX.sent]++
  if (end.gate !== 'eligible') return
  totals[INDEX.eligible]++
  totals[INDEX[end.choice]]++
  if (view.requestedAt === end.step) totals[INDEX.requested]++
  if (view.concludedAt === end.step) totals[INDEX.confirmed]++
  totals[INDEX[end.after]]++
  if (end.after === 'text' && end.ms != null) {
    totals[INDEX.timed]++
    totals[INDEX.textMs] += end.ms
  }
}
const END_REASONS = new Set(['completed', 'aborted', 'error', 'max-tokens', 'blocked'])
const VIDEO = new Set(['watch_read', 'watch_now', 'watch_video'])
const ACCESS_ERRORS = new Set(['PERMISSION_DENIED', 'ACCESS_DENIED', 'out_of_scope',
  'alarm_scope', 'alarm_scope_disabled', 'alarm_autonomous_disabled', 'alarm_owner'])

function identifier(value) {
  if (typeof value !== 'string' || value.length > 72 || /\d{5}|(?:^|[-_.:])(?:sk|key|token)[-_:]/i.test(value)) return
  if (/^[a-z][a-z0-9_.-]*(?::[a-z0-9_.-]+)?$/i.test(value) || /^combo:[\u4e00-\u9fff]{1,12}$/.test(value)) return value
}

function modelOf(source) {
  const provider = identifier(source?.provider)
  const model = identifier(source?.model)
  if (provider || model) return [provider, model].filter(Boolean).join(' / ')
}

// request/header 是增量事件。已有会话沿用开头时只从内存投影读一次。
function headerOf(header) {
  if (!header || (!header.config && !Array.isArray(header.tools))) return
  const tools = Array.isArray(header.tools) ? header.tools : []
  return { model: modelOf(header.config), names: new Set(tools.map(tool => identifier(tool?.name)).filter(Boolean)), count: tools.length }
}

function applyHeader(state, header) {
  state.header = header
  if (!state.step) return
  state.step.declared = header?.count
  state.step.model = header?.model
}

function settle(state) {
  if (state.pending.size) state.observation?.missingReceipt()
  for (const { call } of state.pending.values()) call.status = 'unknown'
  state.pending.clear()
}

function newStep(state, n) {
  settle(state)
  state.observation?.step(n)
  const { view } = state
  view.steps++
  if (view.recent.length === MAX_STEPS) view.recent.shift()
  state.step = { n: Number.isSafeInteger(n) && n > 0 ? n : view.steps, catalog: state.catalog, calls: [] }
  view.recent.push(state.step)
  state.catalog = undefined
  applyHeader(state, state.header)
}

function recordCall(state, data, at) {
  const { view, step, prefix } = state
  if (view.privateEnd) state.tools = true
  if (state.series) state.series.tools = true
  const name = data.name
  view.calls++
  if (name !== prefix + 'read_persona' && name !== prefix + 'send_message') view.extra++
  const declared = state.header?.names.has(name)
  const call = { name: declared ? name : undefined, status: 'running' }
  if (declared === false && identifier(name)) call.undeclared = true
  // 限制列表明细，所有在途调用仍配对到本步结束，避免漏掉超出列表的失败回执。
  if (step.calls.length < MAX_CALLS_PER_STEP) step.calls.push(call)
  if (!data.callId || state.pending.has(data.callId)) {
    call.status = 'unknown'
    state.observation?.call(data)
    return
  }
  const entry = { call, at }
  state.pending.set(data.callId, entry)
  state.observation?.call(data, entry)
}

function recordResult(state, data, at) {
  const msg = data.message
  const id = msg?.toolCallId ?? msg?.source?.callId ?? data.callId
  const entry = state.pending.get(id)
  if (!entry) return state.observation?.missingReceipt()
  state.pending.delete(id)
  const { call } = entry
  call.ms = Math.max(0, at - entry.at)
  if (msg?.isError || entry.failed) {
    call.status = entry.restricted || ACCESS_ERRORS.has(data.error?.code) ? 'restricted' : 'failed'
    state.view.failed++
  } else if (msg?.isError === false || entry.returned) {
    call.status = call.count === 0 ? 'empty' : 'ok'
  } else call.status = 'unknown'
  if (call.name?.startsWith(state.prefix) && VIDEO.has(call.name.slice(state.prefix.length)) && Array.isArray(msg?.content)) {
    call.images = msg.content.filter(part => part?.type === 'image').length
  }
  state.observation?.receipt(entry, msg)
  if (!entry.reply || call.status !== 'ok') return
  const confirmed = entry.requested === true && entry.concludes === true
  if (confirmed) state.view.concludedAt = state.step.n
  if (entry.series) {
    // 每轮只保留最后一次合规的连续发送。它与首发有各自的回执时刻和后续行为。
    state.series = { receiptAt: at }
    state.view.seriesEnd = { ...entry.reply, requested: entry.requested === true, confirmed }
  } else if (!state.view.privateEnd) {
    state.receiptAt = at
    state.view.privateEnd = entry.reply
  }
}

// 工具结构化回执可以早于 session 中的 tool/result。只补已知字段，最终状态等宿主落账。
function annotate(entry, name, result) {
  const { call } = entry
  const value = result.value
  entry.returned = result.isError === false
  entry.failed = result.isError === true || value?.ok === false
  entry.restricted = ACCESS_ERRORS.has(result.error?.info?.code ?? value?.code)
  if (!value) return
  const items = { web_search: 'sources', search_chat_history: 'messages', chat_tasks: 'tasks',
    recall_memory: 'items', watch_read: 'items', list_alarms: 'alarms' }[name]
  if (items && Array.isArray(value[items])) call.count = value[items].length
  if (name === 'web_fetch' && Number.isInteger(value.statusCode) && value.statusCode >= 400) entry.failed = true
  if (VIDEO.has(name) && ['available', 'not_requested', 'unavailable'].includes(value.visualStatus)) call.visual = value.visualStatus
  if (typeof value.qqDelivery === 'string') {
    if (value.qqDelivery.includes('投递未确认')) call.delivery = 'unknown'
    else if (value.qqDelivery.includes('被拒绝')) call.delivery = 'rejected'
    else if (value.qqDelivery.includes('后台已受理')) call.delivery = 'pending'
    else if (value.qqDelivery.includes('已确认')) call.delivery = 'confirmed'
  }
}

export function createToolTrace(recent, getRuntime) {
  const active = new Map()
  const totals = new Float64Array(FIELDS.length)
  const seriesTotals = new Float64Array(SERIES_FIELDS.length)
  const observations = observationCounters()
  const linked = new WeakMap()
  const policy = () => getRuntime?.()?.toolPolicy
  const enabled = () => policy()?.diagnostics !== false
  function interrupt(state) {
    state.observation?.finish(observations, 'interrupted')
    state.observation = undefined
    state.mayObserve = false
  }
  function pauseObservation() {
    for (const state of active.values()) interrupt(state)
  }
  const current = key => {
    const state = active.get(key)
    if (!state) return
    const config = policy()
    if ((state.mayObserve || state.observation) && !privateObservationEnabled(config)) interrupt(state)
    if (config?.diagnostics !== false) return state
    active.delete(key)
  }
  function start(key, turn, prefix) {
    if (active.has(key)) interrupt(active.get(key))
    if (!enabled()) return
    active.set(key, { turn, prefix, mayObserve: privateObservationEnabled(policy()), pending: new Map(),
      view: { steps: 0, calls: 0, extra: 0, failed: 0, retries: 0, recent: [] } })
  }
  function arrived(key) {
    const state = current(key)
    if (state?.mayObserve) state.arrived = true
    else state?.observation?.input(false)
  }
  function additionalContext(key) {
    const state = current(key)
    if (state?.mayObserve) state.extraContext = true
    else state?.observation?.context()
  }
  function consumed(key, ids, input) {
    const state = current(key)
    if (!state) return
    // 仅本轮第一份用户输入可创建观察。网页输入、主动轮或关闭后重开均不补建。
    if (state.mayObserve) {
      state.mayObserve = false
      if (input?.wakeKind === 'private' && !input.isGroup && !input.alarmId && !input.awakeEpoch
        && input.chatKey?.startsWith('private:') && state.view.steps <= 1 && !state.view.calls) {
        state.observation = new PrivateObservation(input, state.prefix)
        if (state.step) state.observation.step(state.step.n)
        if (state.arrived) state.observation.input(false)
        if (state.extraContext || state.view.retries || !Number.isSafeInteger(state.turn) || String(input.sessionId) !== key)
          state.observation.context()
      }
    } else state.observation?.input(true)
    if (state.view.privateEnd) state.input = true
    if (state.series) state.series.input = true
    for (const id of ids || []) {
      const row = recent.get(id)
      if (row) linked.set(row, { view: state.view, fromStep: state.step?.n ?? 1 })
    }
  }
  function catalog(key, count) {
    const state = current(key)
    if (state && Number.isSafeInteger(count) && count >= 0) state.catalog = count
  }
  function observe(key, event, session) {
    const state = current(key)
    if (!state) return
    const { type, data = {} } = event
    if (!data || (state.turn != null && data.turn != null && state.turn !== data.turn)) return
    if (type === 'request/header') {
      applyHeader(state, headerOf(data.header))
      return
    }
    if (type === 'step/start' || !state.step) {
      if (!state.header) {
        try { state.header = headerOf(session?.requestHeader?.()) } catch { /* 老宿主没有该投影 */ }
      }
      newStep(state, data.step)
    }
    if (data.step != null && data.step !== state.step.n) return state.observation?.missingReceipt()
    const at = Number.isSafeInteger(event.time) ? event.time : Date.now()
    if (type === 'assistant/message') {
      state.step.model = modelOf(data.message?.source) ?? state.step.model
      const parts = data.message?.content
      state.observation?.assistant(Array.isArray(parts) ? parts : undefined)
      if (state.view.privateEnd && Array.isArray(parts) && parts.some(p => p?.type === 'text' && p.text?.length)) {
        state.text = true
        if (state.series) state.series.text = true
      }
    } else if (type === 'llm/retry') {
      state.view.retries++
      state.observation?.context()
    } else if (type === 'tool/call') recordCall(state, data, at)
    else if (type === 'tool/result') recordResult(state, data, at)
    else if (type === 'step/end') settle(state)
  }
  function toolResult(exec, result) {
    if (!result) return
    const state = current(String(exec.agent?.session?.id || ''))
    const entry = state?.pending.get(exec.callId)
    const name = entry?.call.name
    if (!name || name !== exec.name) return state?.observation?.missingReceipt()
    try {
      // 0.4 的 session 工具事件没有 concludesTurn。记录宿主执行层确认，和模型声明、QQ 请求分开。
      if (name === state.prefix + 'send_message') {
        if (typeof exec.arguments?.final === 'boolean') entry.call.declaredEnd = exec.arguments.final
        entry.concludes = result.concludesTurn === true
      }
      annotate(entry, name.startsWith(state.prefix) ? name.slice(state.prefix.length) : name, result)
      state.observation?.execution(entry, exec, result)
    }
    catch { state.observation?.missingReceipt() }
  }
  function privateReply(key, callId, final, gate, series, check) {
    const state = current(key)
    const entry = state?.pending.get(callId)
    if (!entry || entry.reply) return state?.observation?.missingReceipt()
    state.observation?.delivered(entry, final, gate, check)
    if (series) {
      // 关闭原因只供明细展示。轮中关掉子项，不能覆盖之前已确认的合规候选。
      const showDisabled = gate === 'series_off' && !state.view.seriesEnd
      if (!state.view.privateEnd || (gate !== 'eligible' && !showDisabled)) return
      entry.series = true
    } else if (state.view.privateEnd) return
    entry.reply = { step: state.step.n, gate, choice: final === true ? 'done' : final === false ? 'more' : 'missing' }
  }
  function requestedEnd(key, callId) {
    const state = current(key)
    const entry = state?.pending.get(callId)
    if (!entry?.reply) return
    entry.requested = true
    state.view.requestedAt = entry.reply.step
  }
  function finish(key, reason, time) {
    const state = current(key)
    if (!state) return
    settle(state)
    state.view.end = END_REASONS.has(reason) ? reason : 'unknown'
    finishPrivate(state, totals, seriesTotals, time)
    const row = state.observation?.finish(observations, state.view.end, state.view.retries)
    if (row) state.view.privateObservation = row
    active.delete(key)
  }
  function summary() {
    if (enabled()) return Object.fromEntries(FIELDS.map((key, i) => [key, totals[i]]))
  }
  function seriesSummary() {
    if (enabled()) return Object.fromEntries(SERIES_FIELDS.map((key, i) => [key, seriesTotals[i]]))
  }
  function observationSummary() {
    if (privateObservationEnabled(policy())) return { ...observations }
  }
  function snapshot(row) {
    const link = linked.get(row)
    if (!link || !enabled()) return
    const { view: { privateObservation, ...view }, fromStep } = link
    return { toolUse: { ...view, fromStep, ...(view.requestedAt && { requestedEnd: true }),
      ...(privateObservation && privateObservationEnabled(policy()) && { privateObservation: { ...privateObservation } }),
      ...(view.privateEnd && { privateEnd: { ...view.privateEnd } }),
      ...(view.seriesEnd && { seriesEnd: { ...view.seriesEnd } }),
      recent: view.recent.map(step => ({ ...step, calls: step.calls.map(call => ({ ...call })) })) } }
  }
  return { start, consumed, catalog, observe, toolResult, privateReply, requestedEnd, finish, summary, seriesSummary, snapshot,
    arrived, additionalContext, observationSummary, pauseObservation, clear() { pauseObservation(); active.clear() } }
}
