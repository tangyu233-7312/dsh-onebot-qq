import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startSidecar } from './sidecar-fixture.mjs'
import { renderPromptText } from '../kernel/prompt-texts.js'
import videoRead from '../plugins/video-read/index.js'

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
    for (const [timeoutMs, expected] of [[undefined, defaultTimeout], [30, 30000], [180000, 180000]]) {
      const hooks = {}, calls = [], deadlines = []
      const config = Object.fromEntries(Object.entries(plugin.configSchema).map(([k, v]) => [k, v.default]))
      Object.assign(config, { frames: 7, framesLong: 9, framesSplitSec: 500, perUserHour: 0, perGroupHour: 0, extras: false })
      if (timeoutMs !== undefined) config.timeoutMs = timeoutMs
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
      assert.ok(deadlines.includes(expected), id + ' timeout=' + timeoutMs)
      t.mock.restoreAll()
    }
  }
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
