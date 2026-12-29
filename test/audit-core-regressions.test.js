import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { defaultConfig } from '../kernel/config-store.js'
import { normalizeEvent } from '../kernel/format.js'
import { OneBotAdapter } from '../kernel/onebot-adapter.js'
import { createConfigStore } from '../admin/store.js'
import { createAdminEndpoints } from '../admin/endpoints.js'
import { runDiagnostics } from '../admin/diagnostics.js'
import sidecarControl from '../plugins/sidecar-control/index.js'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function configFixture(t, kernel = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-config-concurrent-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const configPath = path.join(dir, 'config.json')
  fs.writeFileSync(configPath, JSON.stringify({ ...defaultConfig(), adminQq: 10001 }))
  return createConfigStore({ kernel, configPath, dataDir: dir, log: quiet })
}

for (const initial of ['123:321', { 123: [321] }]) {
  test(`群卡片纳入未建会话的群，重复纳入或修改其他群不丢名单（${typeof initial}）`, async t => {
    const store = configFixture(t)
    await store.update(raw => { raw.pluginConfig = { 'gate-wake': { groupUserAllowlist: initial } } })
    const api = createAdminEndpoints({ configPath: store.configPath, log: quiet })
    const edit = (group_id, op, value) => api.group({ group_id, kind: 'allowlist', op, value })
    assert.ok((await edit(456, 'ensure')).backup)
    assert.equal((await edit(456, 'ensure')).backup, '')
    await edit(456, 'add', 321)
    assert.equal((await edit(456, 'add', 321)).backup, '')
    await edit(456, 'remove', 321)
    assert.equal((await edit(456, 'remove', 321)).backup, '')
    await edit(567, 'remove', 321)
    await edit(123, 'ensure')
    await edit(123, 'add', 654)
    const status = await api.status({ initial: true })
    assert.deepEqual(status.groupList.find(g => g.id === '456')?.allowlist, [])
    assert.equal(status.groups.allowlist[567], undefined)
    assert.deepEqual(status.groups.allowlist[123], ['321', '654'])
    assert.equal(typeof store.read().pluginConfig['gate-wake'].groupUserAllowlist, typeof initial)
  })
}

test('旧版主动接话名单只认严格启用项，修改一群保留其他已启用的群', async t => {
  const store = configFixture(t)
  await store.update(raw => { raw.pacing = { reply: { groups: { 123: true, 456: false, 789: 'false' } } } })
  const api = createAdminEndpoints({ configPath: store.configPath, log: quiet })
  const groups = async () => (await api.status({ initial: true })).groups.spont
  assert.deepEqual(await groups(), ['123'])
  await api.group({ group_id: 234, kind: 'spont', op: 'add' })
  assert.deepEqual(await groups(), ['123', '234'])
})

test('拒绝把旧配置中的非标准群号转换为新许可，也不覆盖全群欢迎', async t => {
  const store = configFixture(t)
  const api = createAdminEndpoints({ configPath: store.configPath, log: quiet })
  for (const groups of [{ '1e3': true, '012': true }, '20001,20002', ['0x20']]) {
    await store.update(raw => { raw.pacing = { reply: { groups } } })
    const before = store.read()
    assert.deepEqual((await api.status({ initial: true })).groups.spont, [])
    assert.equal((await api.handle('group', { group_id: 234, kind: 'spont', op: 'add' })).ok, false)
    assert.deepEqual(store.read(), before)
  }
  await store.update(raw => { raw.pluginConfig = { 'group-welcome': { groups: ['*'] } } })
  const before = store.read()
  assert.equal((await api.handle('group', { group_id: 234, kind: 'welcome', op: 'remove' })).ok, false)
  assert.deepEqual(store.read(), before)
})

test('群管理拒绝容易错认的群号和成员号，禁止隐式转换后误改其他群', async t => {
  const store = configFixture(t)
  const api = createAdminEndpoints({ configPath: store.configPath, log: quiet })
  const before = store.read()
  for (const invalid of ['1e3', '0x20', '1.0', true, [234], '9007199254740993']) {
    const add = { kind: 'blocklist', op: 'add', group_id: 123, value: 234 }
    for (const key of ['group_id', 'value']) {
      const result = await api.handle('group', { ...add, [key]: invalid })
      assert.equal(result.ok, false, `${key}=${invalid}`)
    }
  }
  assert.equal((await api.handle('group', { kind: 'keywords', op: 'add', group_id: ['*'], value: '测试' })).ok, false)
  assert.match((await api.handle('toString')).error, /未知控制台端点/)
  assert.deepEqual(store.read(), before)
})

test('控制台保存成功时日志记录设置键和操作，省略地址和名单内容', async t => {
  const store = configFixture(t)
  const lines = []
  const api = createAdminEndpoints({ configPath: store.configPath, log: { ...quiet, info: line => lines.push(line) } })
  await api.set({ key: 'onebot.wsUrl', value: 'ws://localhost:3001/synthetic-endpoint' })
  await api.group({ kind: 'blocklist', op: 'add', group_id: 123, value: 39991 })
  assert.match(lines.join('\n'), /onebot\.wsUrl/)
  assert.match(lines.join('\n'), /blocklist/)
  assert.doesNotMatch(lines.join('\n'), /synthetic-endpoint|39991/)
})

test('控制台并发保存不同设置：两个更新都保留，不能后写覆盖前写', async t => {
  const store = configFixture(t)
  await Promise.all([
    store.update(raw => { raw.adminQq = 10002 }),
    store.update(raw => { raw.outbound.replyMaxLength = 2345 }),
  ])
  const saved = store.read()
  assert.equal(saved.adminQq, 10002)
  assert.equal(saved.outbound.replyMaxLength, 2345)
})

test('控制台公开 set 端点并发请求：读取/修改也必须包含在保存事务里', async t => {
  const store = configFixture(t)
  const endpoints = createAdminEndpoints({ configPath: store.configPath, log: quiet })
  const results = await Promise.all([
    endpoints.handle('set', { key: 'adminQq', value: 10002 }),
    endpoints.set({ key: 'outbound.replyMaxLength', value: 2345 }),
  ])
  for (const result of results) assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(store.read().adminQq, 10002)
  assert.equal(store.read().outbound.replyMaxLength, 2345)
})

test('控制台前一次热重载失败：回滚完成后再保存下一次设置', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let reloads = 0
  const store = configFixture(t, { async reloadConfig() {
    if (++reloads === 1) { await gate; throw new Error('模拟第一份配置热重载失败') }
  } })
  const first = store.update(raw => { raw.adminQq = 10002 })
  const second = store.update(raw => { raw.outbound.replyMaxLength = 2345 })
  await new Promise(resolve => setImmediate(resolve))
  release()
  const results = await Promise.allSettled([first, second])
  assert.equal(results[0].status, 'rejected')
  assert.match(results[0].reason.message, /已回滚/)
  assert.equal(results[1].status, 'fulfilled')
  const saved = store.read()
  assert.equal(saved.adminQq, 10001, '失败的第一份配置恢复原值')
  assert.equal(saved.outbound.replyMaxLength, 2345, '第二份设置不能被第一份回滚覆盖')
})

test('私聊文件回源：入站 hash 保留到 get_private_file_url，无 hash 兼容原参数', async t => {
  const calls = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    calls.push({ action: req.url, params: JSON.parse(Buffer.concat(chunks).toString()) })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { url: 'https://example.invalid/download' } }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const adapter = new OneBotAdapter({ httpUrl: `http://127.0.0.1:${server.address().port}`, log: quiet })
  for (const hash of ['hash+/==:原样', '']) {
    const ev = normalizeEvent({
      post_type: 'message', message_type: 'private', user_id: 10002, message_id: 1,
      message: [{ type: 'file', data: { file: '说明.md', file_id: 'file-1', file_hash: hash } }],
    }, 999999, 10001)
    const file = ev.files[0]
    assert.equal(file.fileHash, hash)
    const url = await adapter.getFileUrl(file.fileId, { userId: ev.sender.qq, fileHash: file.fileHash })
    assert.equal(url, 'https://example.invalid/download')
    assert.deepEqual(calls.at(-1), { action: '/get_private_file_url', params: {
      user_id: 10002, file_id: 'file-1', ...(hash ? { file_hash: hash } : {}),
    } })
  }
})

test('群上传标准通知：附件保留且维持 notice，不主动变成模型消息', () => {
  const ev = normalizeEvent({
    post_type: 'notice', notice_type: 'group_upload', group_id: 20001, user_id: 10002,
    file: { id: 'group-file-1', name: '说明.txt', size: 42, busid: 102 },
  }, 999999, 10001)
  assert.equal(ev.chatKey, 'group:20001')
  assert.equal(ev._scratch.notice.type, 'group_upload')
  assert.equal(ev.wake, null)
  assert.equal(ev.files[0].fileId, 'group-file-1')
  assert.equal(ev.files[0].name, '说明.txt')
  assert.equal(ev.files[0].size, 42)
})

test('首屏不等外部服务，保留连接状态和群设置；完整状态补齐群名与自检', async t => {
  const store = configFixture(t)
  const calls = []
  const api = createAdminEndpoints({ configPath: store.configPath, log: quiet, kernel: {
    dsh: { listChatKeys: () => ['group:20001'] },
    onebot: {
      health: () => ({ linked: true, qqLoggedIn: true }),
      groupList: async () => { calls.push('groups'); return [{ id: 20001, name: '测试群' }] },
    },
    shared: { sidecarStatus: async () => { calls.push('sidecar'); return { up: true } } },
  } })
  const initial = await api.handle('status', { initial: true })
  assert.equal(initial.health.qqLoggedIn, true)
  assert.equal(initial.groupList[0].id, '20001')
  assert.equal(initial.checksPending, true)
  assert.equal(initial.features, null)
  assert.deepEqual(calls, [])
  const full = await api.handle('status')
  assert.deepEqual(full.groupList, [{ ...initial.groupList[0], name: '测试群' }])
  assert.equal(full.features.find(f => f.id === 'videoRead').state, 'on')
})

test('功能自检：共享侧车槽不可用时用控制器状态，探针缺失给出原因', async t => {
  const store = configFixture(t)
  for (const shared of [{}, { sidecarStatus: async () => { throw new Error('旧共享槽失效') } }]) {
    const endpoints = createAdminEndpoints({ configPath: store.configPath, log: quiet, kernel: {
      shared, state: { sidecar: { status: async () => ({ online: true, why: '' }) } },
    } })
    const status = await endpoints.handle('status')
    assert.equal(status.ok, true)
    assert.equal(status.features.find(f => f.id === 'videoRead').state, 'on')
    assert.equal(status.features.find(f => f.id === 'videoLink').state, 'on')
  }
  const unknown = await createAdminEndpoints({ configPath: store.configPath, log: quiet }).handle('status')
  assert.match(unknown.features.find(f => f.id === 'videoRead').hint, /探针未就绪/)
})

test('功能自检：真实侧车控制器1300ms健康响应仍在线，同轮只探测一次并复用缓存', async t => {
  const store = configFixture(t)
  fs.writeFileSync(store.configPath, JSON.stringify({ ...store.read(), pluginConfig: { 'link-parser': { enabled: true } } }))
  let delayMs = 1300
  let requests = 0
  const server = http.createServer((_req, res) => {
    requests += 1
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, ffmpeg: true, ffprobe: true, ytdlp: true, version: 'test' }))
    }, delayMs)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const kernel = { shared: {}, state: {} }
  sidecarControl.setup({
    cfg: { sidecarUrl: 'http://127.0.0.1:' + server.address().port, sidecarDir: path.dirname(store.configPath), autoStart: false, prepareConfig: false },
    core: { dataDir: path.dirname(store.configPath) }, shared: kernel.shared, state: kernel.state, log: quiet,
    registerCommand() {}, onDispose(dispose) { t.after(dispose) },
  })
  const endpoints = createAdminEndpoints({ configPath: store.configPath, kernel, log: quiet })
  const status = await endpoints.handle('status')
  for (const id of ['videoRead', 'videoLink', 'linkParser']) {
    assert.equal(status.features.find(f => f.id === id).state, 'on', id + ' 不应被比health更短的外层超时误报离线')
  }
  assert.match(status.features.find(f => f.id === 'videoLink').where, /Cookie 见 侧车运维/)
  assert.equal(requests, 1, '合法共享探针结果不能重复调用同一控制器health')
  const cached = await endpoints.handle('status')
  assert.equal(cached.features.find(f => f.id === 'videoRead').state, 'on')
  assert.equal(requests, 1, '15秒缓存内不重复HTTP探测')
  delayMs = 0
  const action = await endpoints.handle('action', { id: 'sidecar-status' })
  assert.equal(action.ok, true)
  assert.equal(action.detail.online, true, '公开动作仍走真实控制器')
  assert.equal(requests, 2)
})

test('功能自检：共享探针明确离线时保留原原因，不重复请求同一health', async t => {
  const store = configFixture(t)
  let controllerCalls = 0
  const endpoints = createAdminEndpoints({ configPath: store.configPath, log: quiet, kernel: {
    shared: { sidecarStatus: async () => ({ up: false, why: 'HTTP 503' }) },
    state: { sidecar: { status: async () => { controllerCalls += 1; return { online: true } } } },
  } })
  const status = await endpoints.handle('status')
  const feature = status.features.find(f => f.id === 'videoRead')
  assert.equal(feature.state, 'unavailable')
  assert.match(feature.hint, /HTTP 503/)
  assert.equal(controllerCalls, 0)
})

test('功能自检：挂起的自定义侧车探针仍有外层超时，不拖住整个status', async t => {
  const store = configFixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const endpoints = createAdminEndpoints({ configPath: store.configPath, log: quiet, kernel: {
    shared: { sidecarStatus: () => new Promise(() => {}) },
  } })
  const pending = endpoints.handle('status')
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(3000)
  const status = await pending
  assert.equal(status.ok, true)
  assert.match(status.features.find(f => f.id === 'videoRead').hint, /侧车状态探测超时/)
})

test('自检按实际设置显示历史看图与空间提醒，保留整点和关闭语义', async t => {
  const store = configFixture(t)
  const base = store.read()
  for (const [hour, text, enabled] of [[0, /定时提醒已关闭/, false], [9, /09:00/, true]]) {
    fs.writeFileSync(store.configPath, JSON.stringify({ ...base, pluginConfig: {
      qzone: { nudgeTo: 'private:10001', nudgeHour: hour, nudgeMinute: 0 },
      'media-context': { enabled, cacheHours: 24, maxFrames: 3 },
    } }))
    const status = await createAdminEndpoints({ configPath: store.configPath, log: quiet }).handle('status')
    assert.match(status.features.find(row => row.id === 'qzone').hint, text)
    const hi = status.features.find(row => row.id === 'historyImages')
    assert.equal(hi.state, enabled ? 'on' : 'off')
    if (enabled) assert.match(hi.hint, /3 张/)
  }
})

test('功能自检：记忆按存储范围与模型路由显示，禁用插件不显示开启', async t => {
  const store = configFixture(t)
  const base = store.read()
  for (const [config, expected, hint] of [
    [{}, 'on', /私聊.*会话模型/],
    [{ privateAll: false, groupsMode: 'none' }, 'off', /未选择/],
    [{ groupsMode: 'all', useSessionModel: false }, 'unavailable', /独立整理/],
    [{ groupsMode: 'all', useSessionModel: false, llmBaseUrl: 'http://example.invalid', llmModel: 'local-model' }, 'on', /独立整理/],
    [{ privateAll: false, privateInclude: ['10002'] }, 'on', /私聊/],
  ]) {
    fs.writeFileSync(store.configPath, JSON.stringify({ ...base, pluginConfig: { 'long-memory': config } }))
    const result = await createAdminEndpoints({ configPath: store.configPath, log: quiet }).handle('status')
    const feature = result.features.find(f => f.id === 'longMemory')
    assert.equal(feature.state, expected, JSON.stringify(config))
    assert.match(feature.hint, hint)
  }
  fs.writeFileSync(store.configPath, JSON.stringify({ ...base, plugins: { 'video-read': false, voice: false, 'long-memory': false },
    pluginConfig: { voice: { ttsEnabled: true, singEnabled: true } } }))
  const disabled = await createAdminEndpoints({ configPath: store.configPath, log: quiet, kernel: {
    shared: { sidecarStatus: async () => ({ up: true }) },
  } }).handle('status')
  for (const id of ['videoRead', 'tts', 'sing', 'longMemory']) {
    assert.equal(disabled.features.find(f => f.id === id).state, 'off', id)
  }
})

test('一键诊断链接解析：只探测已启用的实际地址，健康通过与异常警告都如实显示', async t => {
  const store = configFixture(t)
  const base = store.read()
  const requests = []
  let httpStatus = 200
  let body = { ok: true }
  const server = http.createServer((req, res) => {
    requests.push(req.url)
    res.writeHead(httpStatus, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const parserUrl = `http://127.0.0.1:${server.address().port}`
  for (const [config, plugins, status, response, expected, hint] of [
    [{}, {}, 200, { ok: true }, true, /未启用/],
    [{ enabled: true, parserUrl }, { 'link-parser': false }, 200, { ok: true }, true, /未启用/],
    [{ enabled: true, parserUrl }, {}, 200, { ok: true }, true, /健康端点在线.*未执行真实链接解析/],
    [{ enabled: true, parserUrl }, {}, 503, { ok: false }, false, /HTTP 503/],
    [{ enabled: true, parserUrl }, {}, 200, '不是对象', false, /有效 JSON 对象/],
  ]) {
    fs.writeFileSync(store.configPath, JSON.stringify({ ...base, plugins, pluginConfig: { 'link-parser': config } }))
    httpStatus = status
    body = response
    const result = await runDiagnostics({ store, log: quiet })
    const check = result.checks.find(c => c.id === 'linkParser')
    assert.equal(check.ok, expected, JSON.stringify(config))
    assert.equal(check.required, false)
    assert.match(check.detail, hint)
  }
  assert.deepEqual(requests, ['/health', '/health', '/health'], '关闭或顶层停用时不访问服务，开启只访问健康端点')
})
