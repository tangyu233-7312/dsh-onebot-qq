import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAdminEndpoints } from '../admin/endpoints.js'
import { defaultRules } from '../kernel/compaction-rules.js'
import { renderClientPage, textOfNode, findElement } from './client-fixture.mjs'

function monitor({ modern = true, capacity = 1000000, records, base = {}, rules = defaultRules() }) {
  const sessions = new Map(Object.keys(records).map((key, i) => [key, 'bound-' + i]))
  const opens = [], closes = []
  const kernel = {
    adminQq: 10001, runtime: { dsh: { agentPreset: 'qq-chat', compaction: rules } },
    dsh: { sessions, findChatKeyBySession: id => [...sessions].find(([key, sid]) => sid === id)?.[0] },
  }
  const config = { provider: 'local', model: 'test', maxTokens: 20000 }
  const services = {
    qqPresetPolicy: { supportsTail: modern, byType: true, uniform: { thresholdPercent: 45, retainTokens: 60000 },
      base: { thresholdRatio: .45, retainTokens: 60000, ...(modern ? { retainTail: true } : {}), ...base } },
    llm: { async resolveModelInfo() { return { context: { contextWindow: capacity }, defaultMaxTokens: 12000 } } },
    tokenMeter: {
      measure(data) {
        if (data.tokens == null) throw new Error('计量不可用')
        return { totalTokens: data.tokens, baseline: { kind: 'estimated' } }
      },
      estimateMessage() { return 150 },
    },
    sessionQuery: {
      async observeSession(id) {
        const key = kernel.dsh.findChatKeyBySession(id)
        opens.push(key)
        const record = records[key]
        if (record.error) throw Object.assign(new Error('测试正文'), { code: record.error })
        const events = record.events || []
        return {
          source: 'prepared', cursor: events.length - 1, [Symbol.dispose]() { closes.push(key) },
          data: { tokens: record.tokens, getState: name => ({ value: name === 'requestHeader'
            ? { config, adapterDefaults: record.adapterDefaults } : config }),
            readEvents: async (start, end) => events.slice(start, end) },
          projections: { values: { agentPreset: 'qq-chat', contextPressure: { projectedTokens: record.estimate, pressureTokens: 0 },
            contextBreakdown: { messageTokens: 1200 }, tokenUsage: { uncachedInputTokens: 30, cacheReadTokens: 60, cacheWriteTokens: 10, outputTokens: 25 },
            ...record.values } },
        }
      },
    },
  }
  const api = createAdminEndpoints({ kernel, service: key => services[key], log: {} })
  return { read: payload => api.handle('context', payload), opens, closes }
}

test('上下文只读接口排除后台，按照有效策略和计量算差额，未知、缺失及过线分别处理', async () => {
  const rules = defaultRules()
  rules.overrides['group:20002'] = 'active'
  rules.overrides['private:10002'] = { thresholdPercent: 33, retainTokens: 70000 }
  const { read, opens, closes } = monitor({ rules, records: {
    'desk:1': {}, 'private:10001': { tokens: 160000, estimate: 0 }, 'private:10002': { tokens: 336000 },
    'group:20001': { tokens: 296417 }, 'group:20002': { values: { contextPressure: { pressureTokens: 245000, projectedTokens: 250000 } } },
    'group:20003': { error: 'session/not-found' }, 'group:20004': { estimate: 0, tokens: 0 },
    'group:20005': { error: 'other' },
  } })
  const [result, other] = await Promise.all([read(), read()])
  assert.deepEqual(other, result)
  assert.equal(result.total, 7)
  assert.equal(result.next, 6)
  assert.equal(opens.length, 6)
  assert(!opens.includes('desk:1'))
  assert.deepEqual(closes, opens.filter(key => key !== 'group:20003'))
  const [owner, custom, group, hot, lost, unknown] = result.rows
  assert.deepEqual([owner.source, owner.tokens, owner.remaining, owner.retainTokens], ['owner', 160000, 290000, 100000])
  assert.deepEqual([custom.source, custom.remaining, custom.thresholdTokens], ['custom', 0, 330000])
  assert.deepEqual([group.source, group.remaining], ['group', 3583])
  assert.deepEqual([hot.source, hot.method, hot.remaining], ['active', 'projected', 0])
  assert.equal(lost.state, 'missing')
  assert.equal(unknown.remaining, null)
  assert.equal(unknown.tokens, null)
  const next = await read({ offset: result.next })
  assert.equal(next.next, null)
  assert.equal(next.rows[0].state, 'unavailable')
  assert(!JSON.stringify(next).includes('测试正文'))
  for (const chatKey of ['desk:1', 'group:999', 'bound-2']) assert.equal((await read({ op: 'detail', chatKey })).ok, false)
})

test('监控区分 0.3 的输出预留和 0.4 的压缩余量，显示自动调低后的保留量', async () => {
  for (const [modern, trigger, keep] of [[false, 45536, 22768], [true, 58982, 29491]]) {
    const { read } = monitor({ modern, capacity: 131072, records: { 'private:10001': { tokens: 40000 } } })
    const [r] = (await read()).rows
    assert.deepEqual([r.thresholdTokens, r.remaining, r.retainTokens, r.adjusted], [trigger, trigger - 40000, keep, true])
  }
})

test('模型覆盖、摘要引用、外部预设与自动压缩关闭不会误报分类值', async () => {
  for (const [base, values, expected] of [
    [{ modelPolicies: [{ provider: 'local', model: 'test', thresholdRatio: .2, retainTokens: 25000 }] }, {}, ['model', 200000, 25000]],
    [{ retainTail: false }, {}, ['quote', 450000, 0]],
    [{ auto: false }, {}, ['off', undefined, undefined]],
    [{}, { agentPreset: 'other' }, ['external', undefined, undefined]],
  ]) {
    const { read } = monitor({ base, records: { 'group:20001': { tokens: 5000, values } } })
    const [r] = (await read()).rows
    assert.deepEqual([r.issue || r.source, r.thresholdTokens, r.retainTokens], expected)
  }
})

test('安全空间过小和模型切换时，不拿旧模型的触发量或投影估计新窗口', async () => {
  const key = 'private:10001'
  const tiny = monitor({ capacity: 36000, records: { [key]: { tokens: 20000 } } })
  const [blocked] = (await tiny.read()).rows
  assert.equal(blocked.thresholdTokens, 3232)
  assert.equal(blocked.remaining, 0)
  const narrow = monitor({ capacity: 31000, records: { [key]: { tokens: 20000 } } })
  const [invalid] = (await narrow.read()).rows
  assert.equal(invalid.issue, 'budget')
  assert.equal(invalid.remaining, null)
  const changed = monitor({ records: { [key]: { values: {
    modelSelection: { next: { provider: 'local', model: 'next' } },
    contextPressure: { contextWindow: 131072, projectedTokens: 25000, pressureTokens: 20000 },
  } } } })
  const [r] = (await changed.read()).rows
  assert.equal(r.capacity, 1000000)
  assert.equal(r.switching, true)
  assert.equal(r.remaining, null)
  // 0.3 切换模型后需要扣除输出预留。旧模型的默认值应更新，手动设置的上限继续有效。
  const values = { modelSelection: { next: { provider: 'local', model: 'next' } } }
  for (const [inherited, expected] of [[true, 53536], [false, 45536]]) {
    const legacy = monitor({ modern: false, capacity: 131072, records: {
      [key]: { tokens: 10000, values, adapterDefaults: { maxTokens: inherited } },
    } })
    const [result] = (await legacy.read()).rows
    assert.equal(result.thresholdTokens, expected)
    assert.equal(result.remaining, expected - 10000)
  }
})

test('详情只返回摘要计数、替换区估值和累计用量，强制刷新重测，历史正文不出端点', async () => {
  const key = 'group:20001'
  const record = { tokens: 3000, events: [
    { seq: 0, type: 'compaction/summary', time: 100, data: { summary: '测试正文', shadowedTokenCount: 9000 } },
    { seq: 1, type: 'user/message', surfaceOp: { op: 'replace' }, sourceEventSeqs: [0], data: { content: '测试正文' } },
    { seq: 2, type: 'compaction/summary', time: 120, data: { summary: '未完成的替换' } },
  ] }
  const { read } = monitor({ records: { [key]: record } })
  const payload = { op: 'detail', chatKey: key }
  const [row] = (await read(payload)).rows
  assert.deepEqual(row.history, { summaries: 1, last: { time: 100, before: 9000, after: 150 } })
  assert.deepEqual(row.totals, { input: 100, output: 25, read: 60, write: 10 })
  assert(!JSON.stringify(row).includes('测试正文'))
  record.tokens = 7000
  assert.equal((await read(payload)).rows[0].tokens, 3000)
  assert.equal((await read({ ...payload, refresh: true })).rows[0].tokens, 7000)
  const [summary] = (await read()).rows
  assert.equal(summary.tokens, 7000)
  assert(!('history' in summary || 'totals' in summary))
  const previous = read({ refresh: true })
  record.error = 'session/not-found'
  assert.equal((await read({ ...payload, refresh: true })).rows[0].state, 'missing')
  await previous
  assert.equal((await read()).rows[0].state, 'missing')
  assert.equal((await read(payload)).rows[0].state, 'missing')
})

test('按压缩差额排序，控制台可搜索会话，未知用量不画空进度', async () => {
  const { read } = monitor({ records: { 'private:10001': { tokens: 2048 }, 'group:20001': { tokens: 296417 }, 'group:20002': {} } })
  const data = await read()
  const view = renderClientPage({ tab: 'qq-context', schema: { controls: [] }, page: [data, false] })
  const text = textOfNode(view.tree)
  assert.match(text, /群聊 20001.*3,583 token.*98.81%.*主人 10001.*暂无可信计量/)
  const input = findElement(view.tree, n => n.props?.['aria-label'] === '筛选聊天')
  input.props.onChange({ target: { value: '20002' } })
  assert.doesNotMatch(textOfNode(view.rerender()), /98.81%/)
  assert.equal(findElement(view.tree, n => n.props?.role === 'progressbar'), null)
})
