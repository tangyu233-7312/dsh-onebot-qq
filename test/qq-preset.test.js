import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAdminEndpoints } from '../admin/endpoints.js'
import { adaptQQPreset, qqCompaction } from '../kernel/qq-compaction.js'

function setup(supportsTail) {
  const inherited = { id: 'qq-chat', plugins: [
    { id: 'persona', config: { prefix: '自定义原文' } },
    { id: 'compaction', isolate: { compaction: true }, config: [
      { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio: 0.45, retainTokens: 60000 } },
    ] },
  ] }
  const options = { id: 'preset-qq-chat', name: '@deepseek-ai/dsh-agent-preset', config: structuredClone(inherited) }
  const editor = {
    configuration: () => [{ entry: { options }, inherited }],
    async edit(entry, change) {
      entry.options.config = change(structuredClone(options.config), structuredClone(inherited))
    },
  }
  const api = createAdminEndpoints({ getConfigEditor: () => editor, getPresetPolicy: () => ({ supportsTail }), log: {} })
  return { call: payload => api.handle('preset', payload), options, editor }
}

for (const supportsTail of [false, true]) {
  test(`DSH ${supportsTail ? '0.4' : '0.3'} 正确装配原文保留量，不改写原始配置和人设`, async () => {
    const { call, options } = setup(supportsTail)
    const raw = options.config
    const original = structuredClone(raw)
    const active = adaptQQPreset(raw, supportsTail)
    assert.equal(qqCompaction(active).retainTail, supportsTail ? true : undefined)
    assert.deepEqual(raw, original)
    const first = await call()
    assert.equal(first.retention, supportsTail ? 'tail' : 'legacy')
    const saved = await call({ op: 'save', revision: first.revision, thresholdPercent: 40, retainTokens: 30000 })
    assert.equal(saved.active.retainTokens, 30000)
    assert.equal(Object.hasOwn(qqCompaction(options.config), 'retainTail'), false)
    assert.deepEqual(await call({ op: 'reset', revision: saved.revision }), first)
    assert.deepEqual(options.config, original)
    qqCompaction(options.config).retainTail = true
    const migrated = adaptQQPreset(options.config, supportsTail)
    assert.equal(Object.hasOwn(qqCompaction(migrated), 'retainTail'), supportsTail)
    assert.equal(qqCompaction(options.config).retainTail, true)
  })
}

test('切换宿主时隔离两代专用字段，按模型保留用户的摘要策略，原始预设可再用于另一版', () => {
  const { options } = setup()
  const raw = options.config
  const models = [{ provider: 'p', model: 'm', quoteTokens: 4200, compactionRetries: 1 },
    { provider: 'p', model: 'n', retainTail: false, minSummaryTokens: 3000 }]
  Object.assign(qqCompaction(raw), { compactionRetries: 2, modelPolicies: models })
  const original = structuredClone(raw)
  const modern = qqCompaction(adaptQQPreset(raw, true))
  assert.equal(modern.retainTail, true)
  assert.equal(Object.hasOwn(modern, 'compactionRetries'), false)
  assert.deepEqual(modern.modelPolicies[0], { provider: 'p', model: 'm', quoteTokens: 4200, retainTail: false })
  assert.deepEqual(modern.modelPolicies[1], models[1])
  const legacy = qqCompaction(adaptQQPreset(raw, false))
  assert.deepEqual(legacy.modelPolicies, [{ provider: 'p', model: 'm', compactionRetries: 1 }, { provider: 'p', model: 'n' }])
  assert.equal(legacy.compactionRetries, 2)
  assert.deepEqual(raw, original)
})

test('0.4 显式摘要引用不冒充原文保留，也不覆盖其他预设或共享压缩器', async () => {
  for (const setting of [{ retainTail: false }, { quoteTokens: 3000 }, { quoteRatio: 0.1 }]) {
    const { options, call } = setup(true)
    Object.assign(qqCompaction(options.config), setting)
    const before = structuredClone(options.config)
    const view = await call()
    assert.equal(view.retention, 'quote')
    assert.equal(view.editable, false)
    assert.equal((await call({ op: 'reset' })).ok, false)
    assert.deepEqual(adaptQQPreset(options.config, true), before)
    assert.deepEqual(options.config, before)
  }
  const { options } = setup(true)
  const preset = options.config
  assert.equal(adaptQQPreset(preset, undefined), preset)
  assert.equal(qqCompaction({ ...preset, id: 'other' }), null)
  preset.plugins[1].isolate.compaction = false
  assert.equal(adaptQQPreset(preset, true), preset)
})

test('QQ 预设只展示随包原文，保存两个字段、回读并恢复，保留实例其他内容', async () => {
  const { call, options } = setup()
  const initial = await call()
  assert.equal(initial.editable, true)
  assert.match(initial.source, /^- id: preset-qq-chat/)
  assert.match(initial.source, /thresholdRatio: 0\.45\s+retainTokens: 60000\s*$/m)
  assert.deepEqual(initial.defaults, { thresholdPercent: 45, retainTokens: 60000 })
  assert.doesNotMatch(initial.source, /configPath|自定义原文/)
  const saved = await call({ op: 'save', revision: initial.revision, thresholdPercent: 55, retainTokens: 21000, source: '替换原文' })
  assert.deepEqual(saved.active, { thresholdPercent: 55, retainTokens: 21000 })
  assert.equal(options.config.plugins[1].config[0].config.thresholdRatio, 0.55)
  assert.equal(saved.source, initial.source)
  assert.deepEqual(await call(), saved)
  assert.equal((await call({ op: 'reset', revision: initial.revision })).ok, false)
  assert.deepEqual(await call({ op: 'reset', revision: saved.revision }), initial)
  assert.equal(options.config.plugins[0].config.prefix, '自定义原文')
})

test('拒绝越界、非整数和过期修改，编辑器加锁时重新检查版本', async () => {
  const { call, options, editor } = setup()
  const before = await call()
  for (const [thresholdPercent, retainTokens] of [[9, 20000], [91, 20000], [40.1, 20000], [40, 999], [40, 80001], [40, '20000']]) {
    assert.equal((await call({ op: 'save', revision: before.revision, thresholdPercent, retainTokens })).ok, false)
  }
  assert.deepEqual(await call(), before)
  const edit = editor.edit
  editor.edit = (entry, change) => {
    options.config.plugins[0].config.prefix = '并发修改'
    return edit(entry, change)
  }
  const conflict = await call({ op: 'save', revision: before.revision, thresholdPercent: 60, retainTokens: 30000 })
  assert.match(conflict.error, /已变化/)
  assert.equal(options.config.plugins[0].config.prefix, '并发修改')
  assert.deepEqual((await call()).active, before.active)
})

test('缺少宿主编辑器或改用其他压缩器时保留只读原文', async () => {
  const { call, options } = setup()
  options.config.plugins[1].config[0].name = 'other'
  const api = createAdminEndpoints({ log: {} })
  for (const read of [call, payload => api.handle('preset', payload)]) {
    const view = await read()
    assert.equal(view.editable, false)
    assert.match(view.source, /preset-qq-chat/)
    assert.equal((await read({ op: 'save', thresholdPercent: 50, retainTokens: 20000 })).ok, false)
  }
})
