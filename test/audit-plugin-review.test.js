import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readOwnFeed } from '../plugins/qzone/feed.js'
import sidecar from '../plugins/sidecar-control/index.js'
import video from '../plugins/video-read/index.js'
import { renderPromptText } from '../kernel/prompt-texts.js'

test('读空间 HTTP 遵循 timeoutMs，超时返回明确降级', async t => {
  let observed
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    observed = opts.signal
    return new Promise((_resolve, reject) => {
      const watchdog = setTimeout(() => reject(new Error('没有执行超时')), 500)
      opts.signal.addEventListener('abort', () => { clearTimeout(watchdog); reject(opts.signal.reason) }, { once: true })
    })
  })
  const result = await readOwnFeed({ onebot: { callApi: async () => ({ data: { cookies: 'uin=o10001; p_skey=fixture' } }) }, timeoutMs: 10 })
  assert.ok(observed instanceof AbortSignal)
  assert.equal(result.ok, false)
  assert.match(result.reason, /timeout|aborted/i)
})

test('侧车运维热卸载会注销启动等待和定时复查', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-dispose-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const pending = [], intervals = [], cleared = [], disposers = []
  t.mock.method(globalThis, 'setTimeout', (_fn, ms) => { const id = { ms, unref() {} }; pending.push(id); return id })
  t.mock.method(globalThis, 'setInterval', (_fn, ms) => { const id = { ms, unref() {} }; intervals.push(id); return id })
  t.mock.method(globalThis, 'clearTimeout', id => cleared.push(id))
  t.mock.method(globalThis, 'clearInterval', id => cleared.push(id))
  sidecar.setup({ cfg: { autoStart: true, sidecarUrl: 'http://127.0.0.1:3972', sidecarDir: dir },
    core: { dataDir: dir }, shared: {}, state: {}, log: { info() {}, warn() {} },
    registerCommand() {}, onDispose(fn) { disposers.push(fn) } })
  assert.equal(pending.length, 1)
  assert.equal(intervals.length, 1)
  assert.equal(disposers.length, 1)
  disposers[0]()
  assert.deepEqual(new Set(cleared), new Set([...pending, ...intervals]))
})

test('私聊仅原生引用后的数组/CQ文件视频均携带 file_hash 回源', async t => {
  for (const cq of [false, true]) {
    const hooks = {}, calls = []
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ ok: false, code: 'fixture' })))
    const cfg = Object.fromEntries(Object.entries(video.configSchema).map(([key, field]) => [key, field.default]))
    Object.assign(cfg, { enabled: true, perUserHour: 0, perGroupHour: 0 })
    const bot = { cfg, shared: {}, state: { get: () => ({}) }, prompt: renderPromptText,
      log: { info() {}, warn() {}, debug() {} }, on(stage, fn) { hooks[stage] = fn },
      onebot: { selfId: 999999,
        getFileUrl: async (id, ctx) => { calls.push({ id, ctx }); return 'https://multimedia.nt.qq.com.cn/video.mp4' },
        msgById: async () => ({ message_type: 'private', user_id: 10001, sender: { user_id: 10001 },
          message: cq ? '[CQ:file,file=clip.mp4,file_id=fid,file_hash=hash]'
            : [{ type: 'file', data: { name: 'clip.mp4', file_id: 'fid', file_hash: 'hash' } }] }) } }
    video.setup(bot)
    const ev = { chatKey: 'private:10001', isGroup: false, sender: { qq: 10001 }, wake: { kind: 'private' },
      rawSegments: [{ type: 'reply', data: { id: '42' } }],
      replyToId: 42, mentionedSelf: false, hint: [], imageParts: [], _scratch: {} }
    await hooks['passive-tap'](ev)
    await hooks['before-turn'](ev)
    assert.deepEqual(calls, [{ id: 'fid', ctx: { groupId: null, userId: 10001, fileHash: 'hash' } }])
    t.mock.restoreAll()
  }
})
