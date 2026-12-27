import { isMasterPrivate } from '../contracts.js'
import { compactionPlan, sessionRule } from '../kernel/compaction-rules.js'

const chatPattern = /^(group|private):[1-9]\d{0,11}$/
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const positive = value => count(value) > 0 ? value : null
const route = value => value?.provider && value?.model ? value : null
const same = (a, b) => a?.provider === b?.provider && a?.model === b?.model

function totals(usage) {
  if (!usage) return null
  const read = count(usage.cacheReadTokens)
  const write = count(usage.cacheWriteTokens)
  const plain = count(usage.uncachedInputTokens)
  const input = [plain, read, write].includes(null) ? null : plain + read + write
  return { input, output: count(usage.outputTokens), read, write }
}

// 与宿主切换模型的下一步相同，只替换路由和显式选项，不能带走旧适配器的默认输出上限。
function nextHeader(header, selection) {
  if (!route(header?.config) || !route(selection) || same(header.config, selection)) return header
  const { reasoningEffort, ...config } = header.config
  config.provider = selection.provider
  config.model = selection.model
  if (selection.reasoningEffort !== undefined) config.reasoningEffort = selection.reasoningEffort
  if (header.adapterDefaults?.maxTokens) delete config.maxTokens
  return { ...header, config }
}

// 返回替换区的前后估值。它们使用相同的启发式计价，不冒充全窗口或供应商账单。
async function historyOf(data, end, meter, signal) {
  if (!data?.readEvents || !Number.isSafeInteger(end)) return null
  let summaries = 0, last = null, pending
  for (let from = 0; from < end; from += 512) {
    signal.throwIfAborted()
    const events = await data.readEvents(from, Math.min(end, from + 512))
    for (const event of events) {
      if (pending && event.type === 'user/message' && event.surfaceOp?.op === 'replace'
          && event.sourceEventSeqs?.includes(pending.seq)) {
        let after = null
        try { after = count(meter?.estimateMessage?.(event.data)) } catch { /* 不猜测替换后长度 */ }
        last = { time: positive(pending.time), before: count(pending.data?.shadowedTokenCount), after }
        summaries++
      }
      pending = event.type === 'compaction/summary' ? event : null
    }
  }
  return { summaries, last }
}

function measure(meter, subject, header, values, switching, blank) {
  const pressure = values.contextPressure
  const prior = positive(pressure?.pressureTokens)
  const breakdown = values.contextBreakdown
  const hasContent = [breakdown?.messageTokens, breakdown?.systemTokens, breakdown?.toolsTokens].some(positive)
  try {
    // 两代 tokenMeter 只需要只读数据的 seq、事件及投影状态。冷会话不调用 resolveAgent。
    const result = subject && meter?.measure(subject, header)
    const tokens = count(result?.totalTokens)
    if (tokens > 0 || (tokens === 0 && !hasContent && blank)) {
      return { tokens, method: result.baseline?.kind === 'usage' ? 'meter' : 'estimate', prior }
    }
  } catch { /* 接口不可用时仅显示宿主自己的上下文投影 */ }
  if (!switching && prior && positive(pressure?.projectedTokens)) {
    return { tokens: pressure.projectedTokens, method: 'projected', prior }
  }
  return { tokens: blank && !hasContent ? 0 : null, method: blank && !hasContent ? 'empty' : 'unknown', prior }
}

function infoFor(llm, target, cache) {
  const key = JSON.stringify([target.provider, target.model])
  if (!cache.has(key)) {
    cache.set(key, Promise.resolve().then(() => llm?.resolveModelInfo?.(
      target.provider, target.model, AbortSignal.timeout(3500))).catch(() => null))
  }
  return cache.get(key)
}

async function policyOf({ kernel, service, id, agent, preset, header, context, values, switching, models }) {
  const policy = service('qqPresetPolicy')
  const target = route(header?.config) ?? route(values.modelSelection?.next) ?? route(context)
  const info = target ? await infoFor(service('llm'), target, models) : null
  const recorded = !switching && (!context || !target || same(context, target))
    ? positive(context?.contextWindow) ?? positive(values.contextPressure?.contextWindow) : null
  const capacity = positive(info?.context?.contextWindow) ?? recorded
  const generic = { capacity, recordedWindow: Boolean(capacity && !info?.context?.contextWindow) }
  if (preset !== 'qq-chat') return { ...generic, issue: preset ? 'external' : 'preset' }
  const live = agent && service('agentPresets')?.serviceFor?.(agent, 'compaction')
  const base = live?.config ?? policy?.base
  if (!base || policy?.supportsTail == null) return { ...generic, issue: 'preset' }
  if (base.auto === false) return { ...generic, issue: 'off' }
  const rule = policy.byType ? sessionRule(kernel, id, policy.uniform) : null
  const reserved = count(header?.config?.maxTokens) ?? count(info?.defaultMaxTokens) ?? (info ? 0 : null)
  const { display } = compactionPlan(base, rule, target || {}, capacity, reserved, policy.supportsTail)
  const issue = !capacity ? 'window' : !display.thresholdTokens ? 'budget' : null
  return { ...generic, ...display, issue }
}

// 每次只读一页。跨页面的同一会话共用进行中的请求，短缓存只含数字和标签，不留聊天记录。
export function createContextMonitor({ kernel, service }) {
  const cache = new Map(), pending = new Map()
  let generation = 0
  async function snapshot(chatKey, id, detail, models) {
    const signal = AbortSignal.timeout(15000)
    let observation
    try {
      const query = service('sessionQuery')
      const meter = service('tokenMeter')
      let values, subject, header, context, live, stamp, preset, reading, end
      if (query?.observeSession) {
        observation = await query.observeSession(id, { projectionMode: 'all', signal })
        values = observation.projections?.values ?? {}
        subject = observation.data
        end = observation.cursor + 1
        header = subject?.getState?.('requestHeader')?.value
        context = subject?.getState?.('requestContext')?.value
        if (observation.source === 'live') live = service('sessions')?.get?.(id)
      } else {
        const response = await service('sessionController')?.projections?.({ sessionId: id }, signal)
        if (response === undefined) return { state: 'unavailable' }
        if (response === null) return { state: 'missing' }
        if (response.kind !== 'sequenced') return { state: 'unavailable' }
        values = response.values ?? {}
        live = service('sessions')?.get?.(id)
        header = live?.requestHeader?.()
        context = live?.requestContext?.()
        end = response.asOfSeq + 1
      }
      const agent = service('agents')?.get?.(id)
      preset = (agent && service('agentPresets')?.composedPreset?.(agent.ctx)) ?? values.agentPreset
      const selected = nextHeader(header, values.modelSelection?.next)
      const switching = selected !== header
      reading = measure(meter, live ?? subject, switching ? selected : undefined, values, switching, !header && end === 0)
      const sampledAt = Date.now()
      // 一次观察期间可能又有消息。计量和投影在同一同步段读取，历史也只看到此次快照的位置。
      const plan = await policyOf({ kernel, service, id, agent, preset, header: selected, context, values, switching, models })
      if (subject?.readEvents && end > 0) {
        const tail = await subject.readEvents(end - 1, end)
        stamp = positive(tail[0]?.time)
      }
      const delta = plan.thresholdTokens && reading.tokens != null ? plan.thresholdTokens - reading.tokens : null
      let history
      if (detail) {
        try { history = await historyOf(subject, end, meter, signal) } catch { history = null }
      }
      const name = typeof values.title === 'string' ? values.title.trim() : ''
      const suffix = ' (' + chatKey.split(':')[1] + ')'
      return {
        name: name.endsWith(suffix) ? name.slice(0, -suffix.length).slice(0, 90) : '',
        state: agent?.status === 'running' ? 'running' : live || agent ? 'loaded' : 'cold',
        sampledAt, updatedAt: stamp ?? null, ...reading, ...plan, switching,
        remaining: delta == null ? null : Math.max(0, delta),
        ...(detail ? { history, totals: totals(values.tokenUsage) } : {}),
      }
    } catch (e) {
      return { state: ['SESSION_QUERY_SESSION_NOT_FOUND', 'session/not-found'].includes(e?.code) ? 'missing' : 'unavailable' }
    } finally {
      try { observation?.[Symbol.dispose]?.() } catch { /* 单条会话释放异常不影响其他行 */ }
    }
  }

  async function inspect([chatKey, id], detail, force, models) {
    const type = isMasterPrivate(chatKey, kernel.adminQq) ? 'owner' : chatKey.split(':')[0]
    const key = JSON.stringify([generation, chatKey, id, detail])
    const previous = cache.get(key)
    let value
    if (!force && previous?.sampledAt > Date.now() - 15000) value = previous
    else {
      if (!pending.has(key)) {
        const version = generation
        const task = snapshot(chatKey, id, detail, models).then(data => {
          if (data.sampledAt && version === generation) {
            if (cache.size >= 250) cache.delete(cache.keys().next().value)
            cache.set(key, data)
            if (detail) cache.delete(JSON.stringify([version, chatKey, id, false]))
          }
          return data
        }).finally(() => pending.delete(key))
        pending.set(key, task)
      }
      value = await pending.get(key)
    }
    return { chatKey, type, ...value }
  }

  return {
    invalidate() { generation++; cache.clear() },
    async read({ op = 'list', chatKey, offset = 0, refresh = false }) {
      if (!['list', 'detail'].includes(op) || count(offset) == null) throw new Error('无效的上下文请求')
      const mapped = kernel.dsh?.sessions
      if (!(mapped instanceof Map)) throw new Error('QQ 会话映射尚未就绪')
      const valid = ([key, id]) => chatPattern.test(key) && typeof id === 'string' && id
      const detail = op === 'detail'
      if (detail && (typeof chatKey !== 'string' || !valid([chatKey, mapped.get(chatKey)]))) {
        throw new Error('该聊天没有已绑定的 QQ 会话')
      }
      const all = detail ? [[chatKey, mapped.get(chatKey)]] : [...mapped].filter(valid)
      const start = detail ? 0 : offset
      const page = all.slice(start, start + 6)
      const rows = [], models = new Map()
      for (let i = 0; i < page.length; i += 2) {
        rows.push(...await Promise.all(page.slice(i, i + 2).map(entry => inspect(entry, detail, refresh === true, models))))
      }
      const next = start + page.length
      return { ok: true, rows, total: all.length, next: next < all.length ? next : null }
    },
  }
}
