import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAdminEndpoints } from '../admin/endpoints.js'
import { adaptQQPreset, qqCompaction } from '../kernel/qq-compaction.js'
import { defaultRules, compactionPlan, sessionRule } from '../kernel/compaction-rules.js'
import { bootKernel } from './helpers.mjs'
import { readFileSync } from 'node:fs'

function setup(supportsTail, instance = {}) {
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
  const api = createAdminEndpoints({ ...instance, getConfigEditor: () => editor, getPresetPolicy: () => ({ supportsTail, byType: true }), log: {} })
  return { call: payload => api.handle('preset', payload), status: () => api.handle('status', { initial: true }), options, editor }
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
  // 已在宿主预设显式开启原文保留时，单模型的引用预算也必须保留。
  qqCompaction(raw).retainTail = true
  assert.equal(qqCompaction(adaptQQPreset(raw, true)).modelPolicies[0].retainTail, false)
  models[0].retainTail = true
  assert.equal(qqCompaction(adaptQQPreset(raw, true)).modelPolicies[0].retainTail, true)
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
  for (const [thresholdPercent, retainTokens] of [[9, 20000], [91, 20000], [40.1, 20000], [40, 999], [40, 500001], [40, '20000']]) {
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

test('已建群聊和私聊按各自策略热更新，切回统一保留手选名单和定制，后台任务沿用预设', async t => {
  const h = await bootKernel({ config: { dsh: { agentPreset: 'qq-chat' } } })
  t.after(h.dispose)
  const { call, status } = setup(true, h)
  const keys = ['private:10001', 'private:10002', 'group:20001', 'group:20002']
  const ids = await Promise.all(keys.map(key => h.kernel.dsh.ensureSession(key)))
  const current = () => ids.map(id => sessionRule(h.kernel, id, null).pair)
  const before = await call()
  assert.equal(before.rules.mode, 'unified')
  assert.deepEqual(current(), ids.map(() => null))
  const save = (view, rules) => call({ op: 'rules', rulesRevision: view.rulesRevision, rules })
  const apply = (view, chatKey, value) => call({ op: 'target', rulesRevision: view.rulesRevision, chatKey, value })
  const recommended = await save(before, before.recommended)
  const { owner, private: friend, group, active } = recommended.rules.profiles
  assert.deepEqual(current(), [owner, friend, group, group])
  assert.equal(sessionRule(h.kernel, 'unknown', null).pair, null)
  const [chosen, stale] = await Promise.all([apply(recommended, keys[2], 'active'), apply(recommended, keys[3], 'active')])
  assert.match(stale.error, /已变化/)
  assert.deepEqual(current(), [owner, friend, active, group])
  assert.equal((await status()).groupList.find(g => g.id === '20001').compaction, 'active')
  const custom = { thresholdPercent: 37, retainTokens: 82000 }
  const edited = await apply(chosen, keys[1], custom)
  assert.deepEqual(current(), [owner, custom, active, group])
  const unified = await save(edited, { ...edited.rules, mode: 'unified' })
  assert.deepEqual(current(), ids.map(() => null))
  assert.deepEqual(JSON.parse(readFileSync(h.configPath)).dsh.compaction.overrides, { [keys[1]]: custom, [keys[2]]: 'active' })
  const again = await save(unified, { ...unified.rules, mode: 'byType' })
  assert.deepEqual(current(), [owner, custom, active, group])
  h.kernel.scopedSessions.set(ids[0], {})
  assert.equal((await apply(again, keys[2], null)).ok, true)
  assert.deepEqual(current(), [null, custom, group, group])
  assert.deepEqual(keys.map(key => h.kernel.dsh.sessionOf(key)), ids)
  assert.deepEqual((await call()).active, before.active)
})

test('拒绝无效会话、私聊标高活跃、策略越界和冲突写入，引用模式不提供分类编辑', async t => {
  const h = await bootKernel({ config: { dsh: { agentPreset: 'qq-chat', compaction: defaultRules() } } })
  t.after(h.dispose)
  const { call, options } = setup(true, h)
  const before = await call()
  const disk = readFileSync(h.configPath, 'utf8')
  const set = (chatKey, value) => call({ op: 'target', chatKey, value, rulesRevision: before.rulesRevision })
  for (const [key, pair] of [['group:0', 'active'], ['group:abc', 'active'], ['private:10002', 'active'],
    ['group:20001', { thresholdPercent: 33, retainTokens: -1 }], ['group:20001', { thresholdPercent: 33.1, retainTokens: 2000 }]]) {
    assert.equal((await set(key, pair)).ok, false)
  }
  qqCompaction(options.config).retainTail = false
  assert.equal((await call()).editable, false)
  assert.equal((await set('group:20001', 'active')).ok, false)
  assert.equal(readFileSync(h.configPath, 'utf8'), disk)
})

test('按真实模型窗口处理分类预算，不覆盖模型自定策略和宿主原配置', () => {
  const base = Object.freeze({ thresholdRatio: 0.45, retainTokens: 60000, headroomTokens: 32768, retainTail: true })
  const target = { provider: 'test', model: 'small' }
  const rule = { source: 'group', pair: defaultRules().profiles.group }
  for (const [window, retainTokens] of [[1000000, 50000], [131072, 19660]]) {
    const { config, display } = compactionPlan(base, rule, target, window, 0, true)
    assert.equal(config.thresholdRatio, 0.3)
    assert.equal(config.retainTokens, retainTokens)
    assert.equal(display.retainTokens, config.retainTokens)
  }
  const explicit = { ...base, modelPolicies: [{ ...target, retainTokens: 15000 }] }
  assert.equal(compactionPlan(explicit, rule, target, 131072, 0, true).display.retainTokens, 15000)
  assert.equal(compactionPlan(base, rule, target, undefined, 0, true).display.thresholdTokens, null)
})
