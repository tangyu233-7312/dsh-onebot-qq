import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import welcome from '../plugins/group-welcome/index.js'
import files from '../plugins/file-transfer/index.js'
import voice from '../plugins/voice/index.js'
import { normalizeEvent } from '../kernel/format.js'

function harness(t, cfg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-plugin-compat-'))
  const hooks = new Map(), cleanup = [], sent = [], states = new Map()
  t.after(() => { for (const fn of cleanup) fn(); fs.rmSync(dir, { recursive: true, force: true }) })
  return { dir, hooks, sent,
    async run(name, ev) {
      for (const hook of [...(hooks.get(name) || [])].sort((a, b) => a.order - b.order)) await hook.fn(ev)
    },
    bot: {
    cfg, core: { dataDir: dir }, shared: {}, selfId: 99999, onebot: { selfId: 99999 },
    log: { info() {}, warn() {}, debug() {} },
    state: { get(key) { if (!states.has(key)) states.set(key, {}); return states.get(key) } },
    on: (name, fn, opts = {}) => {
      if (!hooks.has(name)) hooks.set(name, [])
      hooks.get(name).push({ fn, order: opts.order ?? 30 })
    }, onDispose: fn => cleanup.push(fn),
    onOutbound() {}, registerTool() {}, registerCommand() {},
    prompt: (key, vars) => JSON.stringify({ key, ...vars }),
    deliver: async (target, text) => { sent.push({ target, text }); return { messageId: sent.length } },
  } }
}

test('欢迎冷却遵循面板的分钟：11 秒后仍拦下，10 分钟后才再次欢迎', async t => {
  const h = harness(t, { enabled: true, groups: ['20001'], delayMs: 0, cooldownMs: 10, imageChance: 0 })
  welcome.setup(h.bot)
  let now = 1_800_000_000_000
  t.mock.method(Date, 'now', () => now)
  const enter = () => h.run('intercept', { isGroup: true, groupId: 20001, chatKey: 'group:20001',
    sender: { qq: 10002 }, _scratch: { notice: { type: 'group_increase', userId: 10002 } }, hint: [] })
  await enter()
  now += 11_000
  await enter()
  assert.equal(h.sent.length, 1, '设置 10 分钟不能在第 11 秒失效')
  now += 589_001
  await enter()
  assert.equal(h.sent.length, 2, '超过 10 分钟应恢复欢迎')
})

test('同名收件分别保存，失效直链经 OneBot 携 fileHash 和发送者回源', async t => {
  const h = harness(t, { enabled: true, downloadPolicy: 'woken', keepDays: 0, maxFileMB: 1 })
  const calls = []
  h.bot.onebot.getFileUrl = async (id, ctx) => { calls.push({ id, ctx }); return 'https://files.invalid/' + id }
  t.mock.method(globalThis, 'fetch', async url => ({ ok: !url.endsWith('/expired'), status: 403,
    arrayBuffer: async () => Buffer.from(url.endsWith('/one') ? 'first' : 'second') }))
  files.setup(h.bot)
  // 这里模拟 kernel:context 已核实同私聊的引用结果；真实协议归属验证由 quoted-file 套件覆盖。
  await h.run('before-turn', { wake: { kind: 'private' }, chatKey: 'private:10002', isGroup: false,
    messageId: 8002, replyToId: 8001, mentionedSelf: false, sender: { qq: 10002 },
    rawSegments: [{ type: 'reply', data: { id: '8001' } }],
    hint: [], files: [], _scratch: { replyFiles: [
      { name: 'same.md', fileId: 'one', fileHash: 'hash-one', url: 'https://files.invalid/expired' },
      { name: 'same.md', fileId: 'two', fileHash: 'hash-two' },
    ] } })
  const saved = fs.readdirSync(path.join(h.dir, 'qq_uploads'))
  assert.equal(saved.length, 2, '同一秒同名文件不可覆盖')
  assert.deepEqual(saved.map(name => fs.readFileSync(path.join(h.dir, 'qq_uploads', name), 'utf8')).sort(), ['first', 'second'])
  assert.deepEqual(calls, [
    { id: 'one', ctx: { groupId: null, userId: 10002, fileHash: 'hash-one' } },
    { id: 'two', ctx: { groupId: null, userId: 10002, fileHash: 'hash-two' } },
  ])
})

test('自动音频入库使用 OneBot 回源，并拒绝实际字节超过上限的音频', async t => {
  const h = harness(t, { autoLibrary: true, libraryMaxMB: 1 })
  const calls = []
  h.bot.onebot.getFileUrl = async (id, ctx) => { calls.push({ id, ctx }); return 'https://files.invalid/' + id }
  t.mock.method(globalThis, 'fetch', async url => ({ ok: true,
    arrayBuffer: async () => url.endsWith('/small') ? Buffer.from('audio') : Buffer.alloc(1048577) }))
  voice.setup(h.bot)
  await h.run('before-turn', { chatKey: 'private:10002', isGroup: false, sender: { qq: 10002 },
    wake: { kind: 'private' }, replyToId: 99, rawSegments: [{ type: 'reply', data: { id: '99' } }],
    _scratch: { replyFileSender: 10002, replyFiles: [
    { name: 'song.mp3', fileId: 'small', fileHash: 'audio-hash' },
    { name: 'too-large.mp3', fileId: 'large', size: 10 },
  ] } })
  const dir = path.join(h.dir, 'music_mp3')
  assert.deepEqual(fs.readdirSync(dir), ['song.mp3'])
  assert.equal(fs.readFileSync(path.join(dir, 'song.mp3'), 'utf8'), 'audio')
  assert.deepEqual(calls[0], { id: 'small', ctx: { groupId: null, userId: 10002, fileHash: 'audio-hash' } })
})

test('音频file入库遵循群引用@/私聊引用，远程PC模式请求端不收曲库', async t => {
  for (const c of [
    { label: '群直接文件不收', group: true, at: true },
    { label: '群仅引用不收', group: true, quote: true, wake: 'keyword' },
    { label: '群引用和原生@可收', group: true, quote: true, at: true, ok: true },
    { label: '私聊直接文件不收' },
    { label: '私聊仅引用可收', quote: true, ok: true },
    { label: 'PC网关模式私聊引用也不在请求端收库', quote: true, remote: true },
  ]) {
    await t.test(c.label, async t => {
      const h = harness(t, { autoLibrary: true, libraryMaxMB: 1, ...(c.remote ? { remoteUrl: 'http://pc-worker.invalid' } : {}) })
      const calls = [], downloads = []
      h.bot.onebot.getFileUrl = async (id, ctx) => { calls.push({ id, ctx }); return 'https://files.invalid/' + id }
      t.mock.method(globalThis, 'fetch', async url => { downloads.push(url); return new Response('audio') })
      voice.setup(h.bot)
      const file = { name: 'song.mp3', fileId: 'small', fileHash: 'audio-hash' }
      const message = [
        ...(c.quote ? [{ type: 'reply', data: { id: '99' } }] : []),
        ...(c.at ? [{ type: 'at', data: { qq: '99999' } }] : []),
        { type: 'text', data: { text: '收下这首音频' } },
        ...(!c.quote ? [{ type: 'file', data: { name: file.name, file_id: file.fileId } }] : []),
      ]
      const ev = normalizeEvent({ post_type: 'message', message_type: c.group ? 'group' : 'private',
        ...(c.group ? { group_id: 20001 } : {}), message_id: 100, user_id: 10002,
        sender: { user_id: 10002, nickname: '合成用户' }, message }, 99999, 10001)
      ev.wake = { kind: c.wake || (c.group ? 'at' : 'private') }
      ev._scratch.replyFiles = [file]
      ev._scratch.replyFileSender = c.group ? 30001 : 10002
      await h.run('passive-tap', ev)
      assert.equal(downloads.length, 0, '音频file不能在被动阶段取字节')
      await h.run('before-turn', ev)
      assert.equal(downloads.length, c.ok ? 1 : 0)
      const library = path.join(h.dir, 'music_mp3')
      assert.equal(fs.existsSync(path.join(library, file.name)), Boolean(c.ok))
      if (c.ok) {
        assert.deepEqual(calls, [{ id: 'small', ctx: { groupId: c.group ? 20001 : null,
          userId: c.group ? 30001 : 10002, fileHash: 'audio-hash' } }])
      } else {
        assert.equal(calls.length, 0)
      }
    })
  }
})
