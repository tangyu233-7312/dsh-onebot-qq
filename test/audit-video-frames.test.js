import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startSidecar } from './sidecar-fixture.mjs'
import { renderPromptText } from '../kernel/prompt-texts.js'
import videoRead from '../plugins/video-read/index.js'
import videoLink from '../plugins/video-link-read/index.js'

function reviewFixture(t, plugin) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-review-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const frames = ['a', 'copy', 'large', 'b'].map((name, sec) => {
    const file = path.join(root, name + '.jpg')
    fs.writeFileSync(file, name === 'large' ? Buffer.alloc(2 * 1024 * 1024 + 1) : Buffer.from([255, 216, name === 'b' ? 2 : 1]))
    return { path: file, sec }
  })
  const offers = [], requests = [], hooks = {}
  const shared = {
    offerVideoSamples: (_ev, input) => offers.push(input),
    sidecarFetch: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) })
      return Response.json({ ok: true, frames, durationSec: 4 })
    },
  }
  const cfg = Object.fromEntries(Object.entries(plugin.configSchema).map(([key, field]) => [key, field.default]))
  Object.assign(cfg, { sidecarUrl: 'http://fixture.invalid', extras: false })
  const onebot = { selfId: 900 }
  const ev = () => ({ chatKey: 'group:20', groupId: 20, isGroup: true, sender: { qq: 100 }, messageId: 40,
    wake: { kind: 'at' }, _scratch: {}, rawSegments: [], imageParts: [], hint: [] })
  plugin.setup({ cfg, onebot, shared, prompt: renderPromptText, state: new Map([['group:20', {}]]),
    log: { info() {}, warn() {}, debug() {} }, on: (stage, fn) => { hooks[stage] = fn } })
  return { hooks, ev, onebot, offers, requests, shared, cfg, frames }
}

test('视频追问登记原素材消息号与原作者，普通文件获准首读也不能回看', async t => {
  const { hooks, ev, onebot, offers, shared, frames } = reviewFixture(t, videoRead)
  const rawSegments = [{ type: 'video', data: { url: 'https://multimedia.nt.qq.com.cn/a.mp4' } }]
  await hooks['passive-tap']({ ...ev(), messageId: -37, rawSegments, wake: null })
  const question = ev()
  await hooks['passive-tap'](question)
  await hooks['before-turn'](question)
  const quote = id => ({ ...ev(), replyToId: id, mentionedSelf: true, rawSegments: [{ type: 'at', data: { qq: '900' } }] })
  const original = id => ({ message_type: 'group', group_id: 20, sender: { user_id: 101 },
    message: id === 38 ? rawSegments : [{ type: 'file', data: { file: 'a.mp4', url: rawSegments[0].data.url } }] })
  onebot.msgById = original
  await hooks['before-turn'](quote(38))
  const file = quote(39)
  await hooks['before-turn'](file)
  assert.equal(file.imageParts.length, 2)
  assert.deepEqual(offers.map(r => [r.kind, r.messageId, r.author]), [['native', -37, 100], ['native', 38, 101]])
  assert.deepEqual(offers[0].samples.map(r => [r.path, r.sampleSecs]), [[frames[0].path, [0, 1]], [frames[3].path, [3]]])
  assert.ok(question.imageParts.every(p => !('path' in p) && p.sourceMessageId === -37))
  assert.ok((await shared.videoReaders.native.read(ev(), original(39))).error)
})

for (const [kind, plugin] of [['native', videoRead], ['link', videoLink]]) {
  test('视频重抽遵守来源、热改设置、取消和观看额度 ' + kind, async t => {
    const { hooks, ev, cfg, shared, requests, offers } = reviewFixture(t, plugin)
    const url = kind === 'native' ? 'https://multimedia.nt.qq.com.cn/v.mp4' : 'https://b23.tv/a'
    const message = kind === 'native' ? [{ type: 'video', data: { url } }]
      : [{ type: 'json', data: { data: JSON.stringify({ meta: { news: { jumpUrl: url } } }) } }]
    const current = { ...ev(), rawSegments: message }
    await hooks['passive-tap']?.(current)
    await hooks['before-turn'](current)
    const reader = shared.videoReaders[kind]
    const reread = (raw = message, signal) => reader.read(ev(), { message: raw }, signal)
    assert.equal(offers[0].kind, kind)
    assert.ok(current.imageParts.every(p => !('path' in p) && p.sourceMessageId === current.messageId))
    assert.deepEqual(offers[0].samples.map(r => r.sec), kind === 'native' ? [0, 3] : [0, 1, 3])
    assert.ok((await reread(kind === 'native'
      ? [{ type: 'video', data: { url: 'https://qq.com.invalid/v.mp4' } }]
      : 'https://bilibili.com.invalid/video/BV1xx411c7mD')).error)
    assert.ok((await reread(message, AbortSignal.abort())).error)
    if (kind === 'link') {
      cfg.allowBvOnly = false
      assert.ok((await reread('BV1xx411c7mD')).error)
      cfg.extras = true
    }
    cfg.enabled = false
    assert.equal(reader.enabled(), false)
    assert.ok((await reread()).error)
    assert.equal(requests.length, 1)
    Object.assign(cfg, { enabled: true, frames: 5, maxSeconds: 123, perUserHour: 2 })
    const result = await reread()
    assert.deepEqual(result, { samples: offers[0].samples, duration: 4 })
    assert.deepEqual(requests.map(r => r.body.url), [url, url])
    assert.equal(requests[1].body.frames, 5)
    assert.equal(requests[1].body.maxSeconds, 123)
    assert.match((await reread()).error, /额度/)
    assert.equal(requests.length, 2)
    assert.equal(offers.length, 1)
  })
}

test('HTTP /read 根据实际时长选帧数，遵守阈值和硬上限', async t => {
  const s = await startSidecar(t)
  const rule = { frames: 8, framesLong: 11, framesSplitSec: 600 }
  for (const [seconds, overrides, expected] of [
    [2, { ...rule, frames: 6 }, 6], [30, rule, 8], [600, rule, 8], [601, rule, 11],
    [3600, { ...rule, framesLong: 999 }, 24],
    [100, {}, 12],
  ]) {
    const result = await s.request('/read', { url: s.file(seconds), ...overrides })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.frames.length, expected, 'duration=' + seconds)
    for (const [i, frame] of result.frames.entries()) {
      assert.ok(frame.sec >= 0 && frame.sec < seconds, '采样不能越过片尾')
      assert.ok(Math.abs(frame.sec - seconds * (i + 0.5) / expected) < 0.002, '短媒体也须均匀采样')
    }
  }
  const rejected = await s.request('/read', { url: s.file(601), maxSeconds: 600 })
  assert.equal(rejected.code, 'too_long')
})

test('HTTP /read 对 QQ 直链下载和复用同样执行真实时长上限，热配置无需重启', async t => {
  const s = await startSidecar(t)
  const saved = await s.request('/config', { subtitle: false })
  assert.equal(saved.restartNeeded, false)
  const body = { url: 'https://multimedia.nt.qq.com.cn/fixture.mp4', platform: 'qq', frames: 2, maxSeconds: 30 }
  const tooLong = await s.request('/read', body)
  assert.equal(tooLong.code, 'too_long', 'fixture 真实时长 60 秒，应在抽帧前拒绝')
  const allowed = await s.request('/read', { ...body, maxSeconds: 60 })
  assert.equal(allowed.ok, true)
  const cached = await s.request('/read', body)
  assert.equal(cached.code, 'too_long', '复用缓存不能绕过本次请求的时长限制')
})

test('两个视频插件把配置传至侧车，秒/旧毫秒超时均能用于真实请求', async t => {
  for (const [id, defaultTimeout] of [['video-read', 180000], ['video-link-read', 240000]]) {
    const plugin = (await import('../plugins/' + id + '/index.js')).default
    for (const [stored, expected] of [[{}, defaultTimeout], [{ timeoutMs: 30 }, 30000], [{ timeoutMs: 180000 }, 180000],
      [{ timeoutMs: 1200, timeoutUnit: '秒' }, 1200000]]) {
      const hooks = {}, calls = [], deadlines = []
      const config = Object.fromEntries(Object.entries(plugin.configSchema).map(([k, v]) => [k, v.default]))
      Object.assign(config, { frames: 7, framesLong: 9, framesSplitSec: 500, perUserHour: 0, perGroupHour: 0, extras: false })
      Object.assign(config, plugin.migrateConfig(stored))
      const timeout = AbortSignal.timeout
      t.mock.method(AbortSignal, 'timeout', ms => { deadlines.push(ms); return timeout(ms) })
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        calls.push(JSON.parse(options.body))
        return new Response(JSON.stringify({ ok: false, code: 'fixture_unavailable' }))
      })
      plugin.setup({ cfg: config, shared: {}, log: { info() {}, warn() {}, error() {}, debug() {} },
        // 注入提示词的渲染器是内核给的能力（bot.prompt）；这里用出厂文案那份顶上
        prompt: renderPromptText,
        state: { get: () => ({}) }, onebot: {}, on: (stage, fn) => { hooks[stage] = fn } })
      const ev = { chatKey: 'private:10001', isGroup: false, wake: { kind: 'private' },
        rawText: 'BV1xx411c7mD', text: 'BV1xx411c7mD', cards: [],
        rawSegments: [{ type: 'video', data: { url: 'https://multimedia.nt.qq.com.cn/fixture.mp4' } }],
        sender: { qq: 10001 }, hint: [], imageParts: [], _scratch: {} }
      await hooks['passive-tap']?.(ev)
      await hooks['before-turn'](ev)
      const request = calls.find(c => c.frames)
      assert.ok(request, id + ' 应提交 /read')
      assert.deepEqual([request.frames, request.framesLong, request.framesSplitSec], [7, 9, 500], id)
      assert.ok(deadlines.includes(expected), id + ' timeout=' + stored.timeoutMs)
      t.mock.restoreAll()
    }
  }
})

test('附件与链接按聊天共用观看次数，失败释放并发占位，两入口上限各自生效', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000_000 })
  const chats = new Map([['group:20001', {}], ['group:20002', {}]])
  const frame = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'video-quota-')), 'frame.jpg')
  fs.writeFileSync(frame, Buffer.from([0xff, 0xd8, 0xff, 0]))
  const entered = Promise.withResolvers(), finish = Promise.withResolvers()
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) {
      entered.resolve()
      await finish.promise
      throw new Error('模拟侧车不可用')
    }
    return Response.json({ ok: true, frames: [{ path: frame, sec: 1 }] })
  })
  const setup = (plugin, perUserHour) => {
    const hooks = {}
    plugin.setup({ state: chats, shared: {}, onebot: {}, prompt: renderPromptText,
      cfg: { sidecarUrl: 'http://127.0.0.1:3972', extras: false, perUserHour, perGroupHour: 2 },
      log: { info() {}, warn() {}, debug() {} }, on: (stage, fn) => { hooks[stage] = fn } })
    return async (qq, groupId = 20001) => {
      const ev = { chatKey: `group:${groupId}`, groupId, isGroup: true, wake: { kind: 'at' }, sender: { qq },
        rawSegments: [{ type: 'video', data: { url: 'https://multimedia.nt.qq.com.cn/fixture.mp4' } }],
        text: 'BV1xx411c7mD', hint: [], imageParts: [], _scratch: {} }
      await hooks['passive-tap']?.(ev)
      await hooks['before-turn'](ev)
      return ev.imageParts.length
    }
  }
  const video = setup(videoRead, 2), link = setup(videoLink, 1)
  const first = video(10001)
  await entered.promise
  assert.equal(await link(10001), 0)
  assert.equal(calls, 1)
  finish.resolve()
  assert.equal(await first, 0)
  assert.equal(await link(10001), 1, '失败后可重试')
  assert.equal(await link(10001), 0, '链接达到个人上限')
  assert.equal(await video(10001), 1, '附件仍有名额')
  assert.equal(await link(10002), 0, '群内两次用完')
  assert.equal(calls, 3)
  assert.equal(await link(10001, 20002), 1, '不同群不共享额度')
  t.mock.timers.tick(3600000)
  assert.equal(await link(10001), 1, '一小时后可用')
})

for (const [pattern, expected] of [['AAB', 'AB'], ['ABA', 'ABA'], ['AAA', 'A'], ['A', 'A'], ['A?B', 'AB']]) {
  test('QQ视频采样' + pattern + '保留时序与成功采样时刻，合并相邻重复', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-video-timeline-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const files = Object.fromEntries(['A', 'B'].map((key, index) => {
      const file = path.join(dir, key + '.jpg')
      fs.writeFileSync(file, Buffer.from([255, 216, 255, index + 1])); return [key, file]
    }))
    const frames = [...pattern].map((key, i) => ({ path: files[key] || path.join(dir, 'missing.jpg'), sec: i / 4 }))
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ ok: true, frames, durationSec: 2 })))
    const hooks = {}
    const config = Object.fromEntries(Object.entries(videoRead.configSchema).map(([key, item]) => [key, item.default]))
    Object.assign(config, { perUserHour: 0, perGroupHour: 0 })
    videoRead.setup({ cfg: config, shared: {}, log: { info() {}, warn() {} }, prompt: renderPromptText,
      state: { get: () => ({}) }, onebot: {}, on: (stage, handler) => { hooks[stage] = handler } })
    const ev = { chatKey: 'private:10001', isGroup: false, wake: { kind: 'private' }, sender: { qq: 10001 },
      rawSegments: [{ type: 'video', data: { url: 'https://multimedia.nt.qq.com.cn/timeline.mp4' } }],
      hint: [], imageParts: [], _scratch: {} }
    await hooks['passive-tap'](ev)
    await hooks['before-turn'](ev)
    assert.deepEqual(ev.imageParts.map((p) => Buffer.from(p.data, 'base64').at(-1)),
      [...expected].map((key) => key === 'A' ? 1 : 2))
    const text = ev.hint.join('\n')
    for (const [i, key] of [...pattern].entries()) {
      if (key === '?') assert.equal(text.includes(i / 4 + 's'), false, '未读到的帧不能写成已经看到')
      else assert.ok(text.includes(i / 4 + 's'), '保留成功采样时刻')
    }
    if (expected.length === 1) assert.match(text, /不能.*(?:静止|没有变化)/)
  })
}
