import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import sidecar from '../plugins/sidecar-control/index.js'
import videoFile from '../plugins/video-read/index.js'
import videoLink from '../plugins/video-link-read/index.js'
import parser from '../plugins/link-parser/index.js'
import wander from '../plugins/video-wander/index.js'
import { startSidecar } from './sidecar-fixture.mjs'
import { requestSidecar } from '../platform/sidecar-client.js'
import { renderPromptText } from '../kernel/prompt-texts.js'
import { runDiagnostics } from '../admin/diagnostics.js'
import { collectSchema, SECRET_MASK } from '../admin/schema.js'
import { defaultConfig } from '../kernel/config-store.js'

const TOKEN = 'EXAMPLE_SIDECAR_TOKEN'

function plugins(t, s, initialToken = TOKEN) {
  const shared = {}, chats = new Map(), logs = [], delivered = []
  const state = { get(key) { if (!chats.has(key)) chats.set(key, { _scratch: {} }); return chats.get(key) } }
  const turn = { chatKey: 'private:10001', isMaster: true, nextImageParts: [] }
  const log = Object.fromEntries(['info', 'warn', 'error', 'debug'].map(k => [k, (...values) => logs.push(values.join(' '))]))
  const setup = (plugin, overrides = {}) => {
    const cfg = Object.fromEntries(Object.entries(plugin.configSchema).map(([key, def]) => [key, def.default]))
    Object.assign(cfg, overrides)
    const hooks = {}, tools = {}
    plugin.setup({ cfg, shared, state, log, onebot: {}, prompt: renderPromptText,
      core: { dataDir: s.dir, adminQq: 10001, scopeOf() { return null } },
      dsh: { sessions: new Map(), ensureSession: async () => 'not-used', readSessionEvents: async () => [] },
      selfLog: { append() {}, readSinceDays: () => [] }, currentTurn: () => turn,
      on: (stage, fn) => { hooks[stage] = fn }, registerCommand() {}, registerTool: (name, def) => { tools[name] = def },
      sendMedia: async (...args) => { delivered.push(args) }, deliver: async (...args) => { delivered.push(args) },
      onDispose: dispose => t.after(dispose),
    })
    return { cfg, hooks, tools }
  }
  const controller = setup(sidecar, { token: initialToken, sidecarUrl: s.baseUrl, sidecarDir: s.dir, autoStart: false, prepareConfig: false })
  return { setup, controller, shared, state, logs, delivered, turn }
}

const event = (text = 'BV1xx411c7mD') => ({ chatKey: 'private:10001', isGroup: false,
  text, rawText: text, wake: { kind: 'private' }, sender: { qq: 10001, isMaster: true },
  cards: [], rawSegments: [], hint: [], imageParts: [], _scratch: {},
})

test('真实侧车HTTP：五类接口无/错token均401，正确token进入原业务且不回显秘密', async t => {
  const s = await startSidecar(t, { config: { token: TOKEN } })
  for (const route of ['/health', '/read', '/parse', '/extras', '/config']) {
    for (const token of ['', 'EXAMPLE_WRONG_TOKEN', TOKEN]) {
      const res = await fetch(s.baseUrl + route, { method: route === '/health' ? 'GET' : 'POST',
        headers: token ? { 'x-token': token } : {}, ...(route === '/health' ? {} : { body: '{}' }),
      })
      const text = await res.text()
      assert.equal(res.status, token === TOKEN ? 200 : 401, route)
      assert.equal(text.includes(TOKEN), false, '服务端响应不能回显token')
      if (token !== TOKEN) assert.equal(JSON.parse(text).code, 'unauthorized')
    }
  }
})

test('带token的真实视频/链接/漫游入口及诊断可用；错误配置修正立即恢复', async t => {
  const s = await startSidecar(t, { config: { token: TOKEN } })
  const h = plugins(t, s, 'EXAMPLE_WRONG_TOKEN')
  const link = h.setup(videoLink, { sidecarUrl: s.baseUrl, perUserHour: 0, perGroupHour: 0, frames: 2 })
  const parse = h.setup(parser, { enabled: true, parserUrl: s.baseUrl, biliCookie: 'EXAMPLE_LOGIN=fixture' })
  const failed = event()
  await link.hooks['before-turn'](failed)
  assert.equal(failed.imageParts.length, 0, '错误token不能读取帧')
  assert.equal((await h.state.sidecar.status()).online, false)
  h.controller.cfg.token = TOKEN
  assert.equal((await h.state.sidecar.status()).online, true, '热改token立即用于健康探针')
  assert.equal((await h.shared.sidecarStatus()).up, true)
  const linked = event()
  await link.hooks['before-turn'](linked)
  assert.equal(linked.imageParts.length, 2)
  assert.match(linked.hint.join('\n'), /字幕测试内容/)
  assert.match(linked.hint.join('\n'), /fixture authenticated extras/)
  const saved = JSON.parse(fs.readFileSync(path.join(s.dir, 'sidecar.config.json'), 'utf8'))
  assert.equal(saved.biliCookies, 'EXAMPLE_LOGIN=fixture', '失败同步不能标成功，修正token后应重试/config')
  assert.equal(saved.token, TOKEN, '/config不能覆盖服务端token')

  const file = h.setup(videoFile, { sidecarUrl: s.baseUrl, perUserHour: 0, perGroupHour: 0, frames: 2 })
  const direct = event('看看这视频')
  direct.rawSegments = [{ type: 'video', data: { url: 'https://multimedia.nt.qq.com.cn/fixture.mp4' } }]
  await file.hooks['passive-tap'](direct)
  await file.hooks['before-turn'](direct)
  assert.equal(direct.imageParts.length, 1, '直链/read同样带token；两张字节相同的相邻采样合并为一张')
  assert.equal(direct.imageParts[0].name, 'video-frame@15s,45s', '合并画面保留两个原采样时点')
  assert.match(direct.hint.join('\n'), /15s,45s（相邻相同画面合并）/)

  await parse.hooks.intercept(event('看看 https://www.bilibili.com/video/BV1xx411c7mD'))
  assert.ok(h.delivered.length > 0, '真实/parse结果应到达插件发送能力，未访问QQ')

  const w = h.setup(wander, { sidecarUrl: s.baseUrl, autoEnabled: false, frames: 2 })
  const watched = await w.tools.watch_now.execute({ url: 'BV1xx411c7mD' }, { agent: { session: { id: 'fixture-session' } } })
  assert.equal(watched.ok, true, JSON.stringify(watched))
  assert.equal(h.turn.nextImageParts.length, 2, '漫游/read帧到达当前工具轮')

  const raw = { ...defaultConfig(), adminQq: 10001, pluginConfig: {
    'sidecar-control': { token: TOKEN, sidecarUrl: s.baseUrl }, 'link-parser': parse.cfg,
  } }
  const kernel = { shared: h.shared, state: h.state, dataDir: s.dir, pluginDefs: [sidecar] }
  const diagnostic = await runDiagnostics({ kernel, store: { read: () => raw, configPath: path.join(s.dir, 'instance.json') }, log: { info() {}, warn() {} } })
  assert.equal(diagnostic.checks.find(c => c.id === 'linkParser').ok, true)
  const schema = collectSchema(kernel, raw)
  const control = schema.controls.find(c => c.key === 'sidecar-control.token')
  assert.equal(control.secret, true)
  assert.equal(control.value, SECRET_MASK)
  for (const output of [JSON.stringify(diagnostic), JSON.stringify(schema), h.logs.join('\n'), JSON.stringify(watched)]) {
    assert.equal(output.includes(TOKEN), false, '控制台、诊断、业务结果和日志不含token')
  }
})

test('侧车认证拒绝不同源及HTTP重定向，第二站收不到任何请求或x-token', async t => {
  const s = await startSidecar(t)
  const h = plugins(t, s)
  let secondRequests = 0
  const second = http.createServer((_req, res) => { secondRequests += 1; res.end('unexpected') })
  await new Promise(resolve => second.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => second.close(resolve)))
  const target = 'http://127.0.0.1:' + second.address().port
  await assert.rejects(requestSidecar(h, target + '/health'), /不同源/)
  assert.equal(secondRequests, 0)
  const redirect = http.createServer((_req, res) => { res.writeHead(302, { location: target + '/leak' }); res.end() })
  await new Promise(resolve => redirect.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => redirect.close(resolve)))
  h.controller.cfg.sidecarUrl = 'http://127.0.0.1:' + redirect.address().port
  await assert.rejects(requestSidecar(h, h.controller.cfg.sidecarUrl + '/health', { redirect: 'follow' }))
  assert.equal(secondRequests, 0, '自定义头不会被自动跳转带到下一站')
  for (const invalid of ['EXAMPLE_LINE\nBREAK', '合成令牌']) {
    h.controller.cfg.token = invalid
    await assert.rejects(requestSidecar(h, h.controller.cfg.sidecarUrl + '/health'), error => {
      assert.match(error.message, /token 格式无效/)
      assert.equal(error.message.includes(invalid), false)
      return true
    })
  }
})
