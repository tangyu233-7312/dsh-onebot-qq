import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTextCompletion } from '../kernel/llm-text.js'

test('文本路由：热会话读取 next，未选择时沿用 lastUsed', async (t) => {
  const current = { provider: 'chosen-provider', model: 'chosen-model', reasoningEffort: 'high' }
  for (const selection of [{ next: current, lastUsed: { provider: 'old', model: 'old' } }, { next: null, lastUsed: current }]) {
    await t.test(selection.next ? 'next' : 'lastUsed', async () => {
      const session = { id: 'warm-session' }
      const calls = []
      const text = createTextCompletion({ env: {}, ctx: {
        sessions: { get: () => session },
        sessionProjections: { snapshot(asked, keys) {
          assert.equal(asked, session)
          assert.deepEqual(keys, ['modelSelection'])
          return { values: { modelSelection: selection } }
        } },
        sessionController: { projections() { throw new Error('热会话无需读取冷会话') } },
        llm: { async *stream(opts) { calls.push(opts); yield { type: 'text-delta', text: '[]' } } },
      } })
      assert.deepEqual(await text.route({ sessionId: session.id, sessionOnly: true }), { ...current, source: '当前会话模型' })
      assert.equal((await text.complete({ sessionId: session.id, prompt: '合成整理' })).ok, true)
      assert.deepEqual(Object.fromEntries(Object.keys(current).map(k => [k, calls[0][k]])), current)
    })
  }
})

test('文本路由：冷会话通过只读投影获取模型，不恢复 Agent', async () => {
  const selection = { provider: 'cold-provider', model: 'cold-model', reasoningEffort: 'low' }
  let reads = 0
  const text = createTextCompletion({ env: {}, ctx: {
    sessions: { get: () => undefined },
    sessionController: {
      async projections(request, signal) {
        reads += 1
        assert.deepEqual(request, { sessionId: 'cold-session' })
        assert.ok(signal instanceof AbortSignal)
        assert.equal(signal.aborted, false)
        return { kind: 'sequenced', values: { modelSelection: { next: selection } } }
      },
      resolveAgent() { throw new Error('只读投影不应恢复 Agent') },
    },
  } })
  assert.deepEqual(await text.route({ sessionId: 'cold-session', sessionOnly: true }), { ...selection, source: '当前会话模型' })
  assert.equal(reads, 1)
})

test('文本路由：会话投影缺失、迁移或读取失败时不误用默认模型', async (t) => {
  const stale = { next: { provider: 'stale', model: 'stale' } }
  for (const mode of ['absent', 'migration', 'empty', 'exception', 'live_exception']) await t.test(mode, async () => {
    let defaults = 0
    const ctx = {
      sessions: { get: () => mode === 'live_exception' ? { id: 'session' } : undefined },
      sessionProjections: { snapshot() { throw new Error('合成热投影故障') } },
      sessionController: { async projections() {
        if (mode.endsWith('exception')) throw new Error('合成读取故障')
        if (mode === 'absent') return null
        return { kind: mode === 'migration' ? 'migration-required' : 'sequenced', values: { modelSelection: mode === 'migration' ? stale : {} } }
      } },
      agentDefaultModel: { currentSelection() { defaults += 1; return { provider: 'default', model: 'default' } } },
    }
    const text = createTextCompletion({ ctx, env: {} })
    assert.equal(await text.route({ sessionId: 'session', sessionOnly: true }), null)
    assert.equal(defaults, 0)
    assert.deepEqual(await text.route(), { provider: 'default', model: 'default', source: '宿主默认模型' })
  })
})

test('文本路由：显式路线保留会话传入的思考强度', async () => {
  const calls = []
  const text = createTextCompletion({ env: {}, ctx: { llm: { async *stream(opts) {
    calls.push(opts)
    yield { type: 'text-delta', text: '[]' }
  } } } })
  const result = await text.complete({ provider: 'selected', model: 'selected', reasoningEffort: 'high', prompt: '合成整理' })
  assert.equal(result.ok, true)
  assert.equal(calls[0].reasoningEffort, 'high')
})
