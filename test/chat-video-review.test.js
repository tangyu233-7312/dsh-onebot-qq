import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bootKernel, emitRaw, groupAtEvent, privateEvent, ADMIN_QQ, MEMBER_QQ, GROUP_ID } from './helpers.mjs'

async function fixture(t, settings = {}, quota = 0) {
  const h = await bootKernel({ config: {
    pacing: { merge: { enabled: false }, reply: { enabled: false } },
    pluginConfig: { 'media-context': settings, 'link-parser': { enabled: false },
      'video-wander': { autoEnabled: false }, 'video-link-read': { extras: false },
      'video-read': { perUserHour: quota }, 'gate-wake': { followUpDebounceMs: 0 } },
  } })
  t.after(() => h.dispose())
  const originals = new Map(), calls = [], lookups = []
  const files = [1, 6, 11, 16].map((sec, i) => {
    const file = path.join(h.dataDir, 'shot-' + i + '.jpg')
    fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xe0, i, 0xff, 0xd9]))
    return { path: file, sec }
  })
  h.kernel.shared.syncVideoSidecar = async () => {}
  h.kernel.shared.sidecarFetch = async (url, opts) => {
    assert.match(url, /\/read$/)
    calls.push(JSON.parse(opts.body))
    return Response.json({ ok: true, frames: files, durationSec: 20 })
  }
  h.kernel.onebot.msgById = async id => { lookups.push(id); return originals.get(String(id)) }
  let sequence = 8900
  async function receive(text, { userId = ADMIN_QQ, group = GROUP_ID, msgId = ++sequence, video, replyTo, consume = true, steer = false } = {}) {
    const raw = group ? { ...groupAtEvent({ text, messageId: msgId, userId, replyTo }), group_id: group }
      : privateEvent({ text, messageId: msgId, userId })
    if (video) raw.message.push({ type: 'video', data: { url: 'https://multimedia.nt.qq.com.cn/mock.mp4' } })
    originals.set(String(msgId), raw)
    const n = h.ctx._prompts.length
    await emitRaw(h.kernel, raw)
    assert.equal(h.ctx._prompts.length, n + 1)
    const p = h.ctx._prompts.at(-1), session = { id: p.sessionId }
    const event = (type, data) => h.ctx.emit('session/event', session, { type, data })
    if (consume) {
      if (!steer) event('turn/start', { turn: 1 })
      event('user/message', { source: { rpcId: p.requestId } })
    }
    const read = (args, extra) => h.ctx.dispatchTool('mcp__qq__watch_read', args, { agent: { session }, ...extra })
    return { text: p.content[0].text, pictures: p.content.filter(item => item.type === 'image'), read, msgId,
      end() { event('turn/end', { turn: 1 }) } }
  }
  const set = async (key, value) => assert.equal((await h.kernel.handleAdminRpc('set', { key, value })).ok, true)
  return { h, calls, originals, files, receive, lookups, set }
}

for (const type of ['QQ 视频', '私聊 B 站链接']) test(type + '优先使用会话，按需调原工具看对应帧，材料被替换后重新取样', async t => {
  const { receive, files, calls, lookups, h } = await fixture(t)
  const group = type === 'QQ 视频' ? GROUP_ID : 0
  const first = await receive(group ? '帮我看看' : '看看 BV1xx411c7mD', { group, video: !!group, msgId: -101 })
  assert.equal(first.pictures.length, 4)
  assert.equal(calls.length, 1)
  first.end()
  const q = await receive('刚才视频第7秒的人穿什么颜色？', { group })
  assert.match(q.text, /watch_read.*message_id="-101"/)
  assert.equal(q.pictures.length, 0)
  assert.equal(lookups.length, 0)
  const times = await q.read({ message_id: '-101', frames: '0' })
  assert.equal(times.visualStatus, 'not_requested')
  assert.equal(times.images, undefined)
  assert.equal(times.sampleTimes.length, 4)
  assert.equal((await q.read({ message_id: '-101', record_id: '0123456789abcdef' })).ok, false)
  assert.equal(lookups.length, 0, '只查时间不调取原视频')
  assert.equal(calls.length, 1)
  const args = { message_id: '-101', at_sec: 7 }
  const result = await q.read(args)
  assert.equal(result.resampled, false, JSON.stringify(result))
  assert.equal(result.visualStatus, 'available')
  assert.match(result.images[0].name, /第2张 @6s/)
  assert.match(result.note, /最接近/)
  const rendered = h.ctx._registeredTools.get('mcp__qq__watch_read').output.render(args, result)
  assert.equal(rendered.filter(p => p.type === 'image').length, 1)
  assert.doesNotMatch(JSON.stringify(rendered), /shot-|base64|https?:\/\//)
  assert.equal(calls.length, 1)
  assert.equal((await q.read({ ...args, frame: 1 })).ok, false)
  assert.equal((await q.read({ ...args, at_sec: 29 })).ok, false)
  assert.equal((await q.read({ message_id: '-101', frame: 9 })).ok, false)
  fs.writeFileSync(files[0].path, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 19, 0xff, 0xd9]))
  const again = await q.read({ message_id: '-101', frame: 1 })
  assert.equal(again.resampled, true, JSON.stringify(again))
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1], calls[0])
  assert.equal((await q.read({ message_id: '-101', frame: 1 })).resampled, false)
  assert.match((await q.read({ message_id: '-101' })).reason, /上限/)
  assert.equal((await q.read({ query: '自动解析的视频不会写入自主观看档案' })).count, 0)
  q.end()
})

test('未读输入不登记。追问隔离聊天及发言人，混合回合须绑定已读请求，重置后不能回看', async t => {
  const { receive, originals, lookups, h } = await fixture(t)
  const args = { message_id: '201' }
  await receive('尚未读取', { video: true, consume: false, msgId: 200 })
  const first = await receive('现在读取', { video: true, msgId: 201 })
  assert.equal((await first.read({ message_id: '200' })).ok, false)
  first.end()
  for (const opts of [{ userId: MEMBER_QQ }, { group: GROUP_ID + 1 }]) {
    const q = await receive('重看刚才的视频', opts)
    assert.doesNotMatch(q.text, /message_id="201"/)
    assert.equal((await q.read(args)).ok, false)
    q.end()
  }
  assert.equal(lookups.length, 0)
  const a = await receive('刚才的视频呢？')
  const b = await receive('还有我', { userId: MEMBER_QQ, steer: true })
  await assert.rejects(b.read(args), /request_id/)
  assert.equal((await b.read({ ...args, request_id: String(b.msgId) })).ok, false)
  assert.equal((await b.read({ ...args, request_id: String(a.msgId), frame: 2 })).visualStatus, 'available')
  originals.get('201').sender.user_id = MEMBER_QQ
  assert.equal((await b.read({ ...args, request_id: String(a.msgId) })).ok, false)
  originals.get('201').sender.user_id = ADMIN_QQ
  b.end()
  await emitRaw(h.kernel, groupAtEvent({ text: '/reset', messageId: 235 }))
  const later = await receive('刚才的视频还能看到吗')
  assert.equal((await later.read(args)).ok, false)
  later.end()
})

test('重新抽帧受原额度和当前开关约束，回看过期不续时，帧数按轮热改', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { receive, set, calls } = await fixture(t, { videoFollowUpMin: 1 }, 1)
  const args = { message_id: '301' }
  const first = await receive('开头怎么样', { video: true, msgId: 301 })
  first.end()
  now += 59999
  await set('media-context.videoFollowUpFrames', 2)
  const q = await receive('刚才视频结尾有人吗')
  assert.match((await q.read({ ...args, resample: true })).reason, /额度/)
  await set('media-context.videoFollowUpResample', false)
  assert.match((await q.read({ ...args, resample: true })).reason, /重抽/)
  assert.equal((await q.read(args)).frames, 2)
  assert.equal(calls.length, 1)
  q.end()
  now++
  const end = await receive('刚才的视频呢')
  assert.doesNotMatch(end.text, /message_id="301"/)
  assert.equal((await end.read(args)).ok, false)
  end.end()
})

test('多份素材要求明确来源，明确引用与当前新素材优先，禁止跨群来源和普通文件补猜', async t => {
  const { receive, originals, set, calls } = await fixture(t)
  for (const msgId of [401, 402]) (await receive('看第' + msgId + '份', { video: true, msgId })).end()
  const ask = await receive('刚才的视频里出现了谁')
  assert.match(ask.text, /多份候选素材/)
  assert.doesNotMatch(ask.text, /message_id=/)
  ask.end()
  const fresh = await receive('刚才的视频里这个呢', { replyTo: 401 })
  assert.equal(fresh.pictures.length, 4)
  assert.doesNotMatch(fresh.text, /视频追问/)
  fresh.end()
  const next = await receive('重新抽帧看看上一段视频')
  const args = { message_id: '401' }
  assert.equal((await next.read({ ...args, frame: 2, resample: true })).resampled, true)
  const n = calls.length
  const original = originals.get('401')
  original.group_id++
  assert.equal((await next.read(args)).ok, false)
  original.group_id--
  original.message = [{ type: 'file', data: { name: 'private.mp4', file_id: 'secret' } }]
  assert.equal((await next.read({ ...args, frame: 2 })).ok, false)
  assert.equal((await next.read({ ...args, resample: true })).ok, false)
  original.message = [{ type: 'video', data: { url: 'https://multimedia.nt.qq.com.cn/mock.mp4' } }]
  await set('media-context.groupEnabled', false)
  assert.equal((await next.read(args)).ok, false)
  await set('media-context.groupEnabled', true)
  await set('video-read.enabled', false)
  assert.equal((await next.read(args)).ok, false)
  await set('video-read.enabled', true)
  await set('media-context.videoFollowUpMin', 0)
  assert.equal((await next.read(args)).ok, false)
  assert.equal(calls.length, n)
  next.end()
})

test('回看等待超时或取消不迟发，失效请求不会开始重抽', async t => {
  const { receive, h, calls } = await fixture(t, { videoFollowUpTimeoutSec: 1 })
  const first = await receive('看看', { video: true, msgId: 501 })
  first.end()
  const q = await receive('重抽刚才的视频')
  const pending = Promise.withResolvers()
  h.kernel.onebot.msgById = () => pending.promise
  const args = { message_id: '501', resample: true }
  const timer = setInterval(() => {}, 2000)
  t.after(() => clearInterval(timer))
  const controller = new AbortController()
  const wait = q.read(args, { signal: controller.signal })
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  assert.match((await wait).reason, /取消/)
  const result = await q.read(args)
  assert.match(result.reason, /超过等待时间/)
  pending.resolve(groupAtEvent({ messageId: 501 }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)
  q.end()
})
