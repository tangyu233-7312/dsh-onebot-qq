import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpDir } from './helpers.mjs'
import { createModelCatalog } from '../plugins/voice/models.js'
import voice from '../plugins/voice/index.js'
import { collectSchema, writeValue } from '../admin/schema.js'
import { createAdminEndpoints } from '../admin/endpoints.js'

test('控制台先显示已有音色，网关返回后无需修改配置便可获取新选项', async t => {
  const dir = tmpDir('voice-console')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const configPath = path.join(dir, 'config.json')
  fs.writeFileSync(configPath, '{}')
  const cfg = { remoteUrl: 'http://example.invalid', singModelId: 'saved' }
  const catalog = createModelCatalog({ cfg: () => cfg, dataDir: dir, rvcDir: () => dir })
  const gateway = Promise.withResolvers()
  const fetch = t.mock.method(globalThis, 'fetch', () => gateway.promise)
  const kernel = { shared: { voiceModels: catalog }, pluginDefs: [voice] }
  const api = createAdminEndpoints({ kernel, configPath, dataDir: dir })
  const options = schema => schema.controls.find(c => c.key === 'voice.singModelId').options.map(o => o.value)
  const initial = await api.handle('schema', { backgroundVoice: true })
  assert.ok(options(initial).includes('saved'))
  assert.equal(fetch.mock.callCount(), 1)
  const full = api.handle('schema')
  gateway.resolve({ ok: true, json: async () => ({ ok: true, models: [{ id: 'new', name: '新音色' }] }) })
  const updated = await full
  assert.ok(options(updated).includes('new'))
  assert.equal(fetch.mock.callCount(), 1)
  const status = await api.handle('status')
  assert.equal(status.meta.configRevision, initial.revision)
  assert.notEqual(status.meta.voiceRevision, initial.voiceRevision)
  assert.equal(status.meta.voiceRevision, updated.voiceRevision)
})

test('模型目录清单生成菜单，远程列表持久化且离线保留选择，不泄露 token', async t => {
  const dir = tmpDir('voice-models')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const cfg = { remoteUrl: 'http://example.invalid', remoteToken: 'test-secret', singModelId: 'b' }
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({
    ok: true, defaultModel: 'a', models: [{ id: 'a', name: '音色 A', defaults: {} }, { id: 'b', name: '音色 B', defaults: {} }],
  }) }))
  const catalog = createModelCatalog({ cfg: () => cfg, dataDir: dir, rvcDir: () => dir })
  await catalog.refresh()
  assert.deepEqual(catalog.options().map(o => o.value), ['a', 'b'])
  assert.ok(!fs.readFileSync(path.join(dir, 'voice-model-catalog.json'), 'utf8').includes('test-secret'))
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline') })
  const offline = createModelCatalog({ cfg: () => cfg, dataDir: dir, rvcDir: () => dir })
  await offline.refresh()
  assert.deepEqual(offline.options(), catalog.options())
  const kernel = { shared: { voiceModels: offline }, pluginDefs: [voice] }
  const schema = collectSchema(kernel, {})
  for (const key of ['voice.ttsModelId', 'voice.singModelId']) {
    const control = schema.controls.find(c => c.key === key)
    assert.equal(control.type, 'enum')
    assert.deepEqual(control.options.map(o => o.value), ['a', 'b'])
    assert.equal(writeValue(kernel, key, 'b', {}).stored, 'b')
    assert.throws(() => writeValue(kernel, key, 'unknown', {}))
  }
})

test('说话与点歌分别发送模型 ID、保留零变调，PC 拒绝时不偷偷回落', async t => {
  const dir = tmpDir('voice-requests')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, opts = {}) => {
    if (url.endsWith('/health')) return { ok: true }
    calls.push({ url, body: JSON.parse(opts.body) })
    return { ok: true, text: async () => JSON.stringify({ ok: false, reason: '测试拒绝，无实际推理' }) }
  })
  const tools = new Map()
  voice.setup({ cfg: { ttsEnabled: true, singEnabled: true, ttsPerTurn: 1, singPerTurn: 1,
    ttsModelId: 'a', singModelId: 'b', ttsPitch: 0, singPitch: '0', singPitchGuard: 'original',
    remoteUrl: 'http://example.invalid', biliProxy: 'http://proxy.invalid' },
    core: { dataDir: dir }, shared: {}, log: { warn() {}, info() {} }, state: { get: () => ({}) },
    currentTurn: () => ({ chatKey: 'private:10001' }), registerTool: (name, spec) => tools.set(name, spec),
    on() {}, onOutbound() {}, registerCommand() {},
  })
  assert.equal((await tools.get('speak').execute({ text: '测试文字' })).ok, false)
  assert.equal((await tools.get('sing').execute({ song: '测试歌曲' })).ok, false)
  assert.equal(calls.find(c => c.url.endsWith('/tts')).body.modelId, 'a')
  assert.equal(calls.find(c => c.url.endsWith('/sing-by-name')).body.modelId, 'b')
  assert.ok(calls.every(c => c.body.pitch === '0'))
  assert.equal(calls.find(c => c.url.endsWith('/sing-by-name')).body.pitchGuard, 'original')
  assert.equal(calls.find(c => c.url.endsWith('/tts')).body.pitchGuard, undefined)
})

test('音高检查菜单默认自动防错，可保存原始模式且拒绝未知值', () => {
  const kernel = { shared: {}, pluginDefs: [voice] }
  const control = collectSchema(kernel, {}).controls.find(c => c.key === 'voice.singPitchGuard')
  assert.equal(control.type, 'enum')
  assert.equal(control.value, 'auto')
  assert.deepEqual(control.options.map(o => o.value), ['auto', 'original'])
  assert.equal(writeValue(kernel, 'voice.singPitchGuard', 'original', {}).stored, 'original')
  assert.throws(() => writeValue(kernel, 'voice.singPitchGuard', 'unknown', {}))
})
