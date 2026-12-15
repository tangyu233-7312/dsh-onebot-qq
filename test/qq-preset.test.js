import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAdminEndpoints } from '../admin/endpoints.js'

function setup() {
  const inherited = { id: 'qq-chat', plugins: [
    { id: 'persona', config: { prefix: '自定义原文' } },
    { id: 'compaction', isolate: { compaction: true }, config: [
      { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio: 0.4, retainTokens: 20000 } },
    ] },
  ] }
  const options = { id: 'preset-qq-chat', name: '@deepseek-ai/dsh-agent-preset', config: structuredClone(inherited) }
  const editor = {
    configuration: () => [{ entry: { options }, inherited }],
    async edit(entry, change) {
      entry.options.config = change(structuredClone(options.config), structuredClone(inherited))
    },
  }
  const api = createAdminEndpoints({ getConfigEditor: () => editor, log: {} })
  return { call: payload => api.handle('preset', payload), options, editor }
}

test('QQ 预设只展示随包原文，保存两个字段、回读并恢复，保留实例其他内容', async () => {
  const { call, options } = setup()
  const initial = await call()
  assert.equal(initial.editable, true)
  assert.match(initial.source, /^- id: preset-qq-chat/)
  assert.match(initial.source, /thresholdRatio: 0\.4/)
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
