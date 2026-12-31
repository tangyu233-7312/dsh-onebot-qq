import { test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tmpDir, waitFor } from './helpers.mjs'

test('已配PC网关的语音与唱歌任何阶段失败均不启动本机进程，未配时保留本机入口', async t => {
  let localProcesses = 0
  const originalExecFile = childProcess.execFile
  const forbidLocalProcess = () => {
    localProcesses += 1
    throw new Error('测试拦截本机进程')
  }
  forbidLocalProcess[promisify.custom] = async () => forbidLocalProcess()
  childProcess.execFile = forbidLocalProcess
  syncBuiltinESMExports()
  t.after(() => { childProcess.execFile = originalExecFile; syncBuiltinESMExports() })
  const { default: voice } = await import('../plugins/voice/index.js?remote-boundary-regression')
  const cases = [
    { name: '说话网关离线', tool: 'speak', mode: 'health-offline' },
    { name: '唱歌网关离线', tool: 'sing', mode: 'health-offline' },
    { name: '说话远端合成拒绝', tool: 'speak', mode: 'generation-rejected' },
    { name: '唱歌远端合成拒绝', tool: 'sing', mode: 'generation-rejected' },
    { name: '唱歌提交响应丢失不自动重试', tool: 'sing', mode: 'generation-unknown', unknownSubmission: true },
    { name: 'PC Worker明确失败后结束轮询', tool: 'sing', mode: 'job-failed' },
    { name: '合成后转换时网关离线', tool: 'speak', mode: 'conversion-offline' },
    { name: '说话转silk明确拒绝', tool: 'speak', mode: 'conversion-rejected' },
    { name: '唱歌转silk明确拒绝', tool: 'sing', mode: 'conversion-rejected' },
    { name: '转silk HTTP失败不能采信成功正文', tool: 'speak', mode: 'conversion-http-error' },
    { name: '转silk超时', tool: 'speak', mode: 'conversion-timeout' },
    { name: '转silk坏JSON', tool: 'speak', mode: 'conversion-invalid-json' },
    { name: '转silk空音频', tool: 'speak', mode: 'conversion-empty' },
    { name: '远端成功仅转发PC成品', tool: 'speak', mode: 'remote-success', success: true },
    { name: '未配网关保留PC同机入口', tool: 'speak', mode: 'local', local: true },
  ]
  for (const entry of cases) await t.test(entry.name, async st => {
    const dir = tmpDir('voice-remote-boundary')
    st.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
    st.mock.method(os, 'tmpdir', () => dir)
    let now = Date.now()
    st.mock.method(Date, 'now', () => now)
    const before = localProcesses
    const requests = []
    let healthCalls = 0
    let sent = 0
    const audio = Buffer.from('fixture-audio').toString('base64')
    st.mock.method(globalThis, 'fetch', async url => {
      const route = new URL(url).pathname
      requests.push(route)
      if (route === '/health') {
        healthCalls += 1
        if (entry.mode === 'health-offline' || (entry.mode === 'conversion-offline' && healthCalls > 1)) throw new Error('测试PC离线')
        return { ok: true }
      }
      if (route === '/tts' || route === '/sing-by-name') {
        if (entry.mode === 'conversion-offline') now += 30_001
        if (entry.mode === 'generation-unknown') throw new Error('测试提交响应丢失 https://user:pass@pc.example.invalid/api?token=url-secret; Authorization: Bearer bearer-secret; C:\\Users\\TestOwner\\private.json')
        const value = entry.mode === 'generation-rejected'
          ? { ok: false, reason: '测试远端拒绝' }
          : route === '/tts' ? { ok: true, wav: audio } : { ok: true, job: 'fixture' }
        return { ok: true, text: async () => JSON.stringify(value) }
      }
      if (route === '/job/fixture') return { ok: true, json: async () => entry.mode === 'job-failed'
        ? ({ ok: false, state: 'failed', reason: 'PC Worker 失败' })
        : ({ ok: true, state: 'done', mp3: audio }) }
      if (route === '/to-silk') {
        if (entry.mode === 'conversion-timeout') throw Object.assign(new Error('测试转换超时'), { name: 'TimeoutError' })
        if (entry.mode === 'conversion-invalid-json') return { ok: true, json: async () => { throw new SyntaxError('测试坏JSON') } }
        if (entry.mode === 'conversion-rejected') return { ok: true, json: async () => ({ ok: false, reason: '测试转换拒绝' }) }
        if (entry.mode === 'conversion-empty') return { ok: true, json: async () => ({ ok: true, silk: '' }) }
        return { ok: entry.mode !== 'conversion-http-error', status: entry.mode === 'conversion-http-error' ? 503 : 200,
          json: async () => ({ ok: true, silk: audio, seconds: 1, bytes: 13 }) }
      }
      throw new Error('意外远端请求：' + route)
    })
    const tools = new Map()
    const disposers = []
    const state = {}
    const mediaOptions = []
    voice.setup({
      cfg: { ttsEnabled: true, singEnabled: true, ttsPerTurn: 1, singPerTurn: 1, singCooldownMin: 0,
        remoteUrl: entry.local ? '' : 'http://pc.example.invalid', singModel: 'fixture' },
      core: { dataDir: dir }, shared: {}, state: { get: () => state },
      log: { warn() {}, info() {} }, currentTurn: () => ({ chatKey: 'private:10001', sessionId: 'fixture-session',
        senderQq: 10001, isMaster: false, isGroup: false, subType: 'friend' }),
      registerTool: (name, spec) => tools.set(name, spec),
      sendMedia: async (_target, _body, _caption, opts) => { mediaOptions.push(opts); sent += 1 },
      on() {}, onOutbound() {}, registerCommand() {}, onDispose: fn => disposers.push(fn),
    })
    st.after(() => disposers.forEach(dispose => dispose()))
    const result = await tools.get(entry.tool).execute(entry.tool === 'sing' ? { song: '测试歌曲' } : { text: '测试语音' })
    const acceptedRemoteSong = entry.tool === 'sing' && !entry.local
      && !['health-offline', 'generation-rejected', 'generation-unknown'].includes(entry.mode)
    if (entry.success) await waitFor(() => sent === 1, { label: '语音发送完成' })
    else if (acceptedRemoteSong) await waitFor(() => {
      const rows = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'voice-jobs.json'), 'utf8'))
      return rows[0]?.state === 'failed'
    }, { label: '已接单唱歌任务失败' })
    if (entry.unknownSubmission) {
      const rows = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'voice-jobs.json'), 'utf8'))
      assert.equal(rows[0].state, 'submission_unknown')
      for (const secret of ['pc.example.invalid', 'url-secret', 'user:pass', 'bearer-secret', 'TestOwner']) {
        assert.equal(result.reason.includes(secret), false, `提交结果不应泄漏 ${secret}`)
        assert.equal(JSON.stringify(rows).includes(secret), false, `任务文件不应泄漏 ${secret}`)
      }
      assert.equal(requests.includes('/job/fixture'), false)
    }
    if (entry.local) {
      assert.equal(result.ok, false)
      assert.match(result.reason, /测试拦截本机进程/)
      assert.equal(localProcesses - before, 1, '本机模式仍可进入本机进程边界')
      assert.equal(requests.length, 0)
    } else {
      assert.equal(result.ok, entry.success === true || acceptedRemoteSong)
      assert.equal(localProcesses - before, 0, '已配网关时禁止在请求端启动任何本机进程')
      if (!entry.success && !acceptedRemoteSong) assert.ok(result.reason, '任务提交拒绝须向调用者返回明确原因')
      if (entry.unknownSubmission) assert.equal(result.unknown, true)
      if (acceptedRemoteSong) assert.equal(result.accepted, true, '接单后立即返回，转换失败由任务状态报告')
      if (acceptedRemoteSong && !entry.success) {
        const rows = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'voice-jobs.json'), 'utf8'))
        assert.match(rows[0].reason, /silk|转换|网关|空音频|JSON|worker/i)
      }
    }
    assert.equal(sent, entry.success ? 1 : 0)
    if (entry.tool === 'sing' && entry.success) {
      assert.equal(result.accepted, true, '远端唱歌工具应在任务接单后立即返回')
      assert.match(result.taskId, /^S/)
      assert.equal(mediaOptions[0].deferredTask, true)
      assert.equal(mediaOptions[0].turnCtx.sessionId, 'fixture-session')
    }
  })
})
