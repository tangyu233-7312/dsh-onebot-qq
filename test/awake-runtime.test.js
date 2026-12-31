import test from 'node:test'
import assert from 'node:assert/strict'
import { bootKernel, emitRaw, groupAtEvent, privateEvent, waitFor, tmpDir, ADMIN_QQ, GROUP_ID, MEMBER_QQ } from './helpers.mjs'
import { writeJsonFileSync } from '../platform/atomic.js'
import { deepMerge } from '../kernel/config-store.js'
import { fileReadIdentity } from '../plugins/file-transfer/read-consent.js'
import { createSourceAccess } from '../plugins/file-transfer/sources.js'
import fs from 'node:fs'
import path from 'node:path'

async function boot(t, options = {}) {
  const h = await bootKernel({ ...options, config: deepMerge({ pacing: { merge: { enabled: false } },
    pluginConfig: { 'persona-voice': { splitReplyEnabled: false }, 'link-parser': { enabled: false } } }, options.config || {}) })
  t.after(() => h.dispose())
  await emitRaw(h.kernel, groupAtEvent({ text: '下午好', messageId: 901 }))
  await waitFor(() => h.ctx._prompts.length)
  const req = h.ctx._prompts[0]
  const agent = { session: { id: req.sessionId } }
  consume(h, req, true)
  h.agent = agent
  h.req = req
  h.call = (name, args = {}, extra = {}) => h.ctx.dispatchTool('mcp__qq__' + name, args, { agent, ...extra })
  return h
}
function consume(h, req, start = false) {
  if (start) h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start', data: { turn: 1 } })
  h.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
}
function step(h, number) {
  h.ctx.emit('session/event', h.agent.session, { type: 'step/start', data: { turn: 1, step: number } })
}
async function post(h, extra = {}) {
  const hook = h.ctx._listeners.get('tools/post-execute')[0]
  return hook({ agent: h.agent, name: 'web_fetch', callId: 'root', rootCallId: 'root',
    signal: new AbortController().signal, ...extra }, { isError: false }, async () => ({ kind: 'accept' }))
}
async function stop(h, text = '', extra = {}) {
  h.ctx.emit('session/event', h.agent.session, { type: 'assistant/message',
    data: { turn: 1, step: 2, message: { content: text ? [{ type: 'text', text }] : [] }, ...extra } })
  await h.ctx._listeners.get('agent/turn-stopping')[0]({ agent: h.agent, signal: new AbortController().signal })
}

test('开启后一直收当前会话，在工具收尾通过steer交付，身份只在消费时生效', async t => {
  const h = await boot(t)
  assert.equal((await h.call('start_awake')).ok, true)
  step(h, 1)
  await emitRaw(h.kernel, groupAtEvent({ at: false, text: 'A的环境聊天', messageId: 902, userId: MEMBER_QQ }))
  await emitRaw(h.kernel, groupAtEvent({ at: false, text: 'B接着说话', messageId: 903 }))
  assert.equal(h.ctx._prompts.length, 1)
  await emitRaw(h.kernel, privateEvent({ text: '其他会话正常工作', messageId: 904 }))
  assert.equal(h.ctx._prompts.length, 2)
  await post(h)
  const delta = h.ctx._prompts.at(-1)
  assert.equal(delta.sessionId, h.req.sessionId)
  assert.equal(delta.mode, 'steer')
  assert.match(delta.content[0].text, /A的环境聊天/)
  assert.match(delta.content[0].text, /B接着说话/)
  assert.doesNotMatch(delta.content[0].text, /群聊上文|提醒:只写正文/)
  await assert.rejects(h.call('send_message', { target: 'group:' + GROUP_ID, text: '过早借用身份', request_id: '902' }), /已消费/)
  consume(h, delta)
  const base = h.kernel.turnBySession.get(h.req.sessionId)
  assert.equal(base.isMaster, false)
  assert.deepEqual(base.participants, [])
  const result = await h.call('send_message', { target: 'group:' + GROUP_ID, text: '这是回复', request_id: '902' })
  assert.equal(result.ok, true)
  assert.match(h.sent.at(-1).wire, /CQ:reply,id=902/)
  assert.equal(h.kernel.awake.isActive(h.req.sessionId), true)
})

test('自由时间贴回应只认最近已消费的一批群友消息，沿用冷却和共享表情预算，未知结果不返还', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await boot(t, { config: { pluginConfig: {
    'free-time': { stickerPerMinute: 1 }, stickers: { reactionCooldownSec: 10 },
  } } })
  const delivered = []
  h.kernel.onebot.react = async id => {
    delivered.push(id)
    return id === 902 ? { ok: false, unknown: true } : { ok: true }
  }
  const call = (reply_to, request_id) => h.call('send_message',
    { target: 'group:' + GROUP_ID, reaction: '抱拳', text: '', reply_to, ...(request_id && { request_id }) })
  const say = messageId => emitRaw(h.kernel, groupAtEvent({ messageId, at: false, userId: MEMBER_QQ, text: '环境消息 ' + messageId }))
  const use = () => h.kernel.shared.freeTime.snapshot().resources.find(r => r.kind === 'sticker').limits[0].remaining
  assert.ok((await h.call('start_awake')).ok)
  step(h, 1)
  await say(902)
  await say(903)
  assert.equal((await call(902)).blocked, true)
  await post(h)
  assert.equal((await call(902)).blocked, true)
  consume(h, h.ctx._prompts.at(-1))
  assert.equal((await call(902, '903')).blocked, true)
  assert.equal((await call(999)).blocked, true)
  assert.equal(use(), 1)
  const result = await call(902)
  assert.equal(result.unknown, true)
  assert.equal(use(), 0)
  step(h, 2)
  await say(904)
  await post(h)
  consume(h, h.ctx._prompts.at(-1))
  assert.match((await call(904)).reason, /冷却/)
  now += 11000
  assert.match((await call(904)).reason, /额度/)
  now += 50000
  assert.equal((await call(903)).blocked, true)
  assert.equal((await call(904, '904')).ok, true)
  step(h, 3)
  await say(905)
  await post(h)
  consume(h, h.ctx._prompts.at(-1))
  now += 31 * 60000
  assert.equal((await call(905)).blocked, true)
  assert.deepEqual(delivered, [902,904])
  assert.equal(h.sent.length, 0)
  assert.equal(h.ctx._prompts.length, 4)
  await h.call('end_awake')
})

test('自由时间主动戳只认最近已读的一批消息，不认排队、已替换或过期的消息', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await boot(t)
  const delivered = []
  h.kernel.onebot.poke = async (chat, user) => { delivered.push([chat, Number(user)]); return true }
  const poke = reply_to => h.call('send_message', { target: 'group:' + GROUP_ID, text: '', poke: true, reply_to })
  assert.ok((await h.call('start_awake')).ok)
  for (const id of [902, 903, 904]) {
    step(h, id - 901)
    await emitRaw(h.kernel, groupAtEvent({ at: false, messageId: id, userId: MEMBER_QQ, text: '环境消息 ' + id }))
    await post(h)
    assert.equal((await poke(id)).blocked, true)
    consume(h, h.ctx._prompts.at(-1))
    assert.equal((await poke(id - 1)).blocked, true)
    if (id === 903) assert.equal((await poke(id)).mode, 'poke')
  }
  now += 31 * 60000
  assert.equal((await poke(904)).blocked, true)
  assert.deepEqual(delivered, [['group:' + GROUP_ID, MEMBER_QQ]])
  assert.equal(h.sent.length, 0)
  await h.call('end_awake')
})

test('主人明确叫它打断自主观看，普通聊天和人类指定任务不受影响', async t => {
  const h = await boot(t, { config: { pluginConfig: { 'video-wander': { enabled: true, autoEnabled: false } } } })
  await h.call('start_awake')
  const signals = []
  const deferredRead = (url, { signal }) => new Promise((resolve, reject) => {
    if (!String(url).endsWith('/read') && !String(url).startsWith('https://api.bilibili.com/')) {
      return resolve(Response.json({ ok: true }))
    }
    signals.push({ signal, resolve })
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  h.kernel.shared.syncVideoSidecar = async () => {}
  h.kernel.shared.sidecarFetch = deferredRead
  t.mock.method(globalThis, 'fetch', deferredRead)
  step(h, 1)
  const watching = h.call('watch_now', { url: 'BV1GJ411x7h7' })
  await waitFor(() => signals.length === 1)
  await emitRaw(h.kernel, groupAtEvent({ messageId: 981, text: '群内环境消息', at: false }))
  await emitRaw(h.kernel, groupAtEvent({ messageId: 982, text: '普通群友提及', userId: MEMBER_QQ }))
  await emitRaw(h.kernel, privateEvent({ messageId: 983, text: '另一会话' }))
  assert.equal(signals[0].signal.aborted, false)
  await emitRaw(h.kernel, groupAtEvent({ messageId: 984, text: '先帮我看个问题' }))
  assert.equal(signals[0].signal.aborted, true)
  assert.equal((await watching).cancelled, true)
  assert.equal(h.kernel.awake.dashboard().history[0].result, 'cancelled')
  assert.equal(h.kernel.selfLog.countToday('watch'), 0)
  await post(h)
  await post(h)
  const deltas = h.ctx._prompts.filter(row => row.mode === 'steer')
  assert.equal(deltas.length, 1)
  assert.match(deltas[0].content[0].text, /环境消息.*普通群友提及.*先帮我看个问题/s)
  await assert.rejects(h.call('watch_now', { request_id: '984' }), /已消费/)
  consume(h, deltas[0])
  step(h, 2)
  const requested = h.call('watch_now', { request_id: '984', url: 'BV1GJ411x7h7' })
  await waitFor(() => signals.length === 2)
  await emitRaw(h.kernel, groupAtEvent({ messageId: 985, text: '还有一件事' }))
  assert.equal(signals[1].signal.aborted, false)
  signals[1].resolve(Response.json({ ok: false, code: 'too_long' }))
  assert.equal((await requested).code, 'too_long')
  await post(h)
  consume(h, h.ctx._prompts.at(-1))
  step(h, 3)
  const ranking = h.call('watch_video')
  await waitFor(() => signals.length === 3)
  await emitRaw(h.kernel, groupAtEvent({ messageId: 985, text: '还有一件事' }))
  assert.equal(signals[2].signal.aborted, false, '旧消息重投不能打断下一次观看')
  await h.kernel.dsh.cancel(h.req.sessionId, 'owner')
  assert.equal(signals[2].signal.aborted, true)
  assert.equal((await ranking).cancelled, true)
  assert.equal(h.sent.length, 0)
})

test('主人私聊或原生引用机器人也能中止本活动的自主观看', async t => {
  for (const scenario of ['私聊', '引用']) await t.test(scenario, async st => {
    const h = await boot(st)
    if (scenario === '私聊') {
      await emitRaw(h.kernel, privateEvent({ messageId: 991 }))
      const req = h.ctx._prompts.at(-1)
      consume(h, req, true)
      h.agent.session.id = req.sessionId
    } else {
      h.kernel.onebot.msgById = async id => ({ group_id: GROUP_ID, message_id: id, sender: { user_id: h.kernel.onebot.selfId }, message: '在这里' })
    }
    assert.equal((await h.call('start_awake')).ok, true)
    let active
    h.kernel.shared.syncVideoSidecar = async () => {}
    h.kernel.shared.sidecarFetch = (_url, { signal }) => new Promise((_, reject) => {
      active = signal
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    const watch = h.call('watch_now', { url: 'BV1GJ411x7h7' })
    await waitFor(() => active)
    await emitRaw(h.kernel, scenario === '私聊' ? privateEvent({ messageId: 992 })
      : groupAtEvent({ at: false, replyTo: 700, messageId: 992 }))
    assert.equal(active.aborted, true)
    assert.equal((await watch).cancelled, true)
  })
})

test('自由时间诊断从缓冲追踪到宿主准入和实际消费且不暴露消息内容', async t => {
  const h = await boot(t)
  await h.call('start_awake'); step(h, 1)
  const known = new Set(h.kernel.replyTrace.snapshot().map(row => row.id))
  await emitRaw(h.kernel, groupAtEvent({ at: false, text: '仅用于诊断的自由时间正文', messageId: 930 }))
  const traceId = h.kernel.replyTrace.snapshot().find(row => !known.has(row.id))?.id
  assert.ok(traceId, '自由时间入站应创建有限轨迹记录')
  const trace = () => h.kernel.replyTrace.snapshot().find(row => row.id === traceId)
  assert.equal(trace().outcome, 'awake_buffered')
  assert.equal(typeof trace().stages.awakeBuffered, 'number')

  const result = await h.call('wait_for_events')
  assert.equal(result.count, 1)
  const delta = h.ctx._prompts.at(-1)
  assert.equal(delta.mode, 'steer')
  assert.equal(typeof trace().stages.admitted, 'number')
  assert.equal(trace().outcome, 'awaiting_consumption')
  assert.deepEqual(trace().context, { messages: 1, images: 0, historyImages: 0, memories: 0 })

  consume(h, delta)
  assert.equal(typeof trace().stages.consumed, 'number')
  assert.equal(trace().outcome, 'consumed')
  const { at, ...diagnostic } = trace()
  assert.ok(Number.isFinite(at))
  assert.doesNotMatch(JSON.stringify(diagnostic), /仅用于诊断的自由时间正文|10002|20001|\b930\b/)
})

test('自由时间两人引用同一条只反查并展示一次，下一批重新查询', async t => {
  const h = await boot(t)
  await h.call('start_awake')
  let calls = 0
  h.kernel.onebot.msgById = async () => {
    calls++
    return { group_id: GROUP_ID, sender: { user_id: h.kernel.onebot.selfId }, message: '共同引用的正文' }
  }
  step(h, 1)
  await emitRaw(h.kernel, groupAtEvent({ at: false, messageId: 941, replyTo: 711, text: '问题甲' }))
  await emitRaw(h.kernel, groupAtEvent({ at: false, messageId: 942, replyTo: 711, text: '问题乙', userId: MEMBER_QQ }))
  assert.equal((await h.call('wait_for_events')).count, 2)
  const delta = h.ctx._prompts.at(-1)
  assert.equal(calls, 1)
  assert.match(delta.content[0].text, /问题甲[\s\S]*共同引用的正文[\s\S]*问题乙[\s\S]*同上文引用的消息 711/)
  assert.equal(delta.content[0].text.match(/共同引用的正文/g)?.length, 1)
  consume(h, delta)
  step(h, 2)
  await emitRaw(h.kernel, groupAtEvent({ at: true, messageId: 943, replyTo: 711 }))
  assert.equal((await h.call('wait_for_events')).count, 1)
  assert.equal(calls, 2)
})

test('空闲等待不调用模型，收到消息后才提交一次；取消能释放无限等待', async t => {
  const h = await boot(t)
  await h.call('start_awake'); step(h, 1)
  const waiting = h.call('wait_for_events')
  await waitFor(() => h.kernel.awake.isWaiting(h.req.sessionId))
  assert.equal(h.ctx._prompts.length, 1)
  await emitRaw(h.kernel, groupAtEvent({ at: false, text: '等待时的新消息', messageId: 905 }))
  assert.equal((await waiting).count, 1)
  consume(h, h.ctx._prompts.at(-1))
  step(h, 2)
  const again = h.call('wait_for_events')
  await waitFor(() => h.kernel.awake.isWaiting(h.req.sessionId))
  const rejected = assert.rejects(again, /取消/)
  await h.kernel.dsh.cancel(h.req.sessionId)
  await rejected
  assert.equal(h.kernel.awake.isActive(h.req.sessionId), false)
})

const dashboard = async h => (await h.kernel.handleAdminRpc('status')).freeTime

test('临时活动按首次设置的时长到期，释放无限等待并阻止旧工具发送', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const h = await boot(t)
  const stopped = []
  h.ctx.sessionController.cancel = async ({ sessionId }) => { stopped.push(sessionId); return { cancelled: true } }
  await assert.rejects(h.call('start_awake', { minutes: '30' }), { code: 'INVALID_ARGS' })
  for (const minutes of [0, -1, 1.5, 1441]) assert.equal((await h.call('start_awake', { minutes })).ok, false)
  assert.equal((await dashboard(h)).active.length, 0)
  const first = await h.call('start_awake', { minutes: 30 })
  assert.equal(first.expiresAt, Date.now() + 1800000)
  t.mock.timers.tick(60000)
  assert.equal((await h.call('start_awake', { minutes: 120 })).expiresAt, first.expiresAt)
  assert.equal((await dashboard(h)).active[0].remainingMinutes, 29)
  const waiting = assert.rejects(h.call('wait_for_events'), /取消/)
  t.mock.timers.tick(29 * 60000 - 1)
  assert.equal((await dashboard(h)).active[0].activity, '等待消息')
  assert.deepEqual(stopped, [])
  t.mock.timers.tick(1)
  await waiting
  assert.deepEqual(stopped, [h.req.sessionId])
  const result = await dashboard(h)
  assert.equal(result.active.length, 0)
  assert.equal(result.history[0].result, 'expired')
  await assert.rejects(h.call('send_message', { text: '已到期', target: `group:${GROUP_ID}` }), /已结束/)
  assert.equal(h.sent.length, 0)
})

test('准备增量时超过活动期限，即使计时器尚未执行也不再提交插话', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const h = await boot(t)
  await h.call('start_awake', { minutes: 1 })
  h.kernel.pipeline.use('before-turn', () => t.mock.timers.tick(60001), { order: 999, pluginId: 'test:deadline' })
  await emitRaw(h.kernel, groupAtEvent({ at: false, messageId: 929 }))
  await post(h)
  assert.equal(h.ctx._prompts.length, 1)
  assert.equal((await dashboard(h)).history[0].result, 'expired')
})

test('主人命令仅结束当前聊天的活动，不误停普通回合；旧面板与旧定时器对新活动无效', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const h = await boot(t)
  const cancelled = t.mock.method(h.ctx.sessionController, 'cancel')
  let id = 930
  const command = (text, userId = ADMIN_QQ) => emitRaw(h.kernel, groupAtEvent({ text, userId, messageId: ++id }))
  await command('/awake stop')
  assert.equal(cancelled.mock.callCount(), 0)
  const first = await h.call('start_awake', { minutes: 1 })
  await command('/awake stop', MEMBER_QQ)
  assert.match(h.sent.at(-1).wire, /只有主人/)
  await command('/awake')
  assert.match(h.sent.at(-1).wire, /剩余 1 分钟/)
  assert.equal(cancelled.mock.callCount(), 0)
  await command('/awake stop')
  assert.match(h.sent.at(-1).wire, /已结束/)
  assert.equal(cancelled.mock.callCount(), 1)
  assert.equal(h.ctx._prompts.length, 1)
  h.ctx.emit('session/event', h.agent.session, { type: 'turn/end', data: { turn: 1 } })
  await new Promise(resolve => setImmediate(resolve))
  await command('再次开始')
  consume(h, h.ctx._prompts.at(-1), true)
  const second = await h.call('start_awake')
  assert.equal(second.expiresAt, null)
  const stopAt = epoch => h.kernel.handleAdminRpc('action', { id: 'stop-awake', chat: `group:${GROUP_ID}`, epoch })
  assert.equal((await stopAt(first.epoch)).ok, false)
  t.mock.timers.tick(60001)
  assert.equal((await dashboard(h)).active[0].epoch, second.epoch)
  assert.equal(cancelled.mock.callCount(), 1)
  assert.equal((await stopAt(second.epoch)).ok, true)
  assert.equal((await stopAt(second.epoch)).ok, false)
  assert.equal(cancelled.mock.callCount(), 2)
})

test('分群关闭只中止目标群，继承不会强行开启全局已禁用的自由时间', async t => {
  const h = await boot(t)
  await h.call('start_awake')
  await emitRaw(h.kernel, privateEvent({ messageId: 962 }))
  const p = h.ctx._prompts.at(-1)
  consume(h, p, true)
  await h.call('start_awake', {}, { agent: { session: { id: p.sessionId } } })
  const set = value => h.kernel.handleAdminRpc('group', { kind: 'behavior', op: 'set', field: 'freeTime', value, group_id: GROUP_ID })
  assert.equal((await dashboard(h)).active.length, 2)
  assert.equal((await set('on')).ok, false)
  assert.equal((await set('off')).ok, true)
  assert.deepEqual((await dashboard(h)).active.map(row => row.chatKey), [`private:${ADMIN_QQ}`])
  h.ctx.emit('session/event', h.agent.session, { type: 'turn/end', data: { turn: 1 } })
  await new Promise(resolve => setImmediate(resolve))
  await emitRaw(h.kernel, groupAtEvent({ messageId: 963 }))
  consume(h, h.ctx._prompts.at(-1), true)
  assert.equal((await h.call('start_awake')).ok, false)
  assert.equal((await h.kernel.handleAdminRpc('set', { key: 'free-time.enabled', value: false })).ok, true)
  assert.equal((await set('inherit')).ok, true)
  assert.equal((await dashboard(h)).active.length, 0)
  assert.equal((await h.call('start_awake')).ok, false)
})

test('控制台活动只显示正在执行的动作和有限历史，宿主拒绝中止时不报成功', async t => {
  const h = await boot(t)
  const { epoch } = await h.call('start_awake')
  for (let i = 0; i < 31; i++) await h.call('song_jobs')
  const pending = Promise.withResolvers()
  t.mock.method(h.kernel.toolDefs.get('watch_video'), 'execute', () => pending.promise)
  const tool = h.call('watch_video', { query: '工具输入正文' })
  const during = await dashboard(h)
  assert.equal(during.active[0].activity, '观看视频')
  assert.equal(during.history.length, 30)
  pending.resolve({ ok: false, reason: '工具返回详情' })
  await tool
  const after = await dashboard(h)
  assert.equal(after.history[0].result, 'failed')
  assert.equal(after.history[0].action, '观看视频')
  assert.doesNotMatch(JSON.stringify([during, after]), /下午好|工具输入正文|工具返回详情|mock-session|pendingRequestIds|requestId/)
  h.ctx.sessionController.cancel = async () => ({ cancelled: false })
  const stopped = await h.kernel.handleAdminRpc('action', { id: 'stop-awake', chat: `group:${GROUP_ID}`, epoch })
  assert.equal(stopped.ok, false)
  assert.match(stopped.error, /未确认/)
  assert.equal((await dashboard(h)).active.length, 0)
})

test('主动收工只结束当前活动，末批普通观察不续醒，明确请求按正常下一轮转交', async t => {
  const h = await boot(t)
  const concludeTurn = t.mock.fn()
  assert.equal((await h.call('end_awake', {}, { concludeTurn })).ok, false)
  assert.equal(concludeTurn.mock.callCount(), 0)
  await h.call('start_awake'); step(h, 2)
  await emitRaw(h.kernel, groupAtEvent({ at: false, text: '普通旁观', messageId: 906, userId: MEMBER_QQ }))
  await emitRaw(h.kernel, groupAtEvent({ text: '请回答下一件事', messageId: 907 }))
  assert.equal((await h.call('end_awake', {}, { concludeTurn })).ok, true)
  assert.equal(concludeTurn.mock.callCount(), 1)
  assert.equal((await dashboard(h)).history[0].result, 'final')
  assert.equal(h.kernel.awake.isActive(h.req.sessionId), false)
  assert.equal(h.ctx._prompts.length, 1)
  h.ctx.emit('session/event', h.agent.session, { type: 'turn/end', data: { turn: 1 } })
  await waitFor(() => h.ctx._prompts.length === 2)
  const next = h.ctx._prompts.at(-1)
  assert.equal(next.mode, 'queue')
  assert.match(next.content[0].text, /请回答下一件事/)
  assert.doesNotMatch(next.content[0].text, /普通旁观/)
})

test('开两小时、发 QQ 再写总结，内部正文和空正文均可被新消息提前唤回', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const h = await boot(t)
  const opened = await h.call('start_awake', { minutes: 120 })
  assert.match(opened.note, /end_awake/)
  step(h, 1)
  await h.call('send_message', { target: `group:${GROUP_ID}`, text: '好，开两小时' })
  for (const [i, text] of ['我已经跟他说过了，到时自动结束。', ''].entries()) {
    step(h, 2 + i)
    const stopped = stop(h, text)
    const active = (await dashboard(h)).active[0]
    assert.equal(active.epoch, opened.epoch)
    assert.equal(active.idleWakeAt, Date.now() + 300000)
    t.mock.timers.tick(299999)
    assert.equal(h.ctx._prompts.length, i + 1)
    await emitRaw(h.kernel, groupAtEvent({ at: false, text: '继续观察这一条', messageId: 908 + i }))
    await stopped
    const next = h.ctx._prompts.at(-1)
    assert.equal(next.mode, 'steer')
    assert.match(next.content[0].text, /继续观察这一条/)
    consume(h, next)
  }
  t.mock.timers.tick(600000)
  assert.equal(h.ctx._prompts.length, 3)
  assert.equal(h.sent.length, 1)
})

test('缺少宿主收工接口时仅阻止收工后的空推理，保留新输入和普通回合', async t => {
  const h = await boot(t)
  const before = messages => h.ctx._listeners.get('agent/pre-step')[0]({ agent: h.agent, messages }, () => ({ kind: 'enter' }))
  assert.equal((await before([])).kind, 'enter')
  await h.call('start_awake')
  assert.equal((await before([])).kind, 'enter')
  assert.equal((await h.call('end_awake')).ok, true)
  assert.equal((await before([])).kind, 'reject')
  assert.equal((await before([{ id: 'new' }])).kind, 'enter')
  h.ctx.emit('session/event', h.agent.session, { type: 'turn/end', data: { turn: 1 } })
  assert.equal((await before([])).kind, 'enter')
})

test('无人发言时按 5、10、15 分钟自动醒来，耗尽只等消息，实际读到新消息再恢复', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const h = await boot(t)
  await h.call('start_awake')
  for (const minutes of [5, 10, 15]) {
    step(h, minutes)
    const before = h.ctx._prompts.length
    const stopped = stop(h, '休息一下')
    t.mock.timers.tick(minutes * 60000 - 1)
    assert.equal(h.ctx._prompts.length, before)
    t.mock.timers.tick(1)
    await stopped
    assert.equal(h.ctx._prompts.length, before + 1)
    const next = h.ctx._prompts.at(-1)
    assert.equal(next.mode, 'steer')
    assert.equal(next.sessionId, h.req.sessionId)
    assert.match(next.content[0].text, /自由时间内部计时/)
    consume(h, next)
    const turn = h.kernel.turnBySession.get(h.req.sessionId)
    assert.equal(turn.isMaster, false)
    assert.deepEqual(turn.participants, [])
    await assert.rejects(h.call('send_message', { text: '测试', target: `group:${GROUP_ID}`, request_id: next.requestId }), /已消费/)
  }
  step(h, 16)
  await h.call('start_awake')
  const held = stop(h)
  t.mock.timers.tick(3600000)
  const row = (await dashboard(h)).active[0]
  assert.equal(row.activity, '等待消息')
  assert.equal(row.admitted + row.consumed + row.queued, 0)
  assert.equal(h.ctx._prompts.length, 4)
  assert.equal(h.sent.length, 0)
  await emitRaw(h.kernel, groupAtEvent({ text: '有人回来啦', messageId: 960 }))
  await held
  consume(h, h.ctx._prompts.at(-1))
  step(h, 17)
  const again = stop(h)
  assert.equal((await dashboard(h)).active[0].idleWakeAt, Date.now() + 300000)
  await h.kernel.dsh.cancel(h.req.sessionId, 'owner')
  await again
  t.mock.timers.tick(3600000)
  assert.equal(h.ctx._prompts.length, 5)
})

test('模型自己安排等待时不被自动唤醒，短活动到期后也不会补唤醒', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const h = await boot(t)
  await h.call('start_awake', { minutes: 15 }); step(h, 1)
  const waiting = h.call('wait_for_events', { seconds: 600 })
  assert.equal((await dashboard(h)).active[0].idleWakeAt, null)
  t.mock.timers.tick(600000)
  assert.equal((await waiting).reason, 'timeout')
  step(h, 2)
  const stopped = stop(h, '还剩五分钟')
  assert.equal((await dashboard(h)).active[0].idleWakeAt, null)
  t.mock.timers.tick(300000)
  await stopped
  assert.equal((await dashboard(h)).history[0].result, 'expired')
  assert.equal(h.ctx._prompts.length, 1)
})

test('关闭空闲唤醒或内部计时提交失败后仍可收消息，不自动重试', async t => {
  for (const limit of [0, 1]) await t.test(`上限 ${limit}`, async st => {
    st.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    const h = await boot(st, { config: { pluginConfig: { 'free-time': { idleWakeLimit: limit } } } })
    await h.call('start_awake'); step(h, 2)
    const fail = st.mock.method(h.ctx.sessionController, 'prompt', async () => { throw new Error('拒绝准入') })
    const stopped = stop(h, '发会儿呆')
    st.mock.timers.tick(300000)
    await new Promise(resolve => setImmediate(resolve))
    st.mock.timers.tick(3600000)
    assert.equal(fail.mock.callCount(), limit)
    assert.equal((await dashboard(h)).active[0].activity, '等待消息')
    fail.mock.restore()
    await emitRaw(h.kernel, groupAtEvent({ text: '继续聊天', messageId: 961 }))
    await stopped
    assert.equal(h.ctx._prompts.length, 2)
    assert.match(h.ctx._prompts.at(-1).content[0].text, /继续聊天/)
  })
})

test('计时器到点与新消息重合，只交付真实消息一次', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const h = await boot(t)
  await h.call('start_awake'); step(h, 2)
  const stopped = stop(h)
  t.mock.timers.tick(300000)
  h.kernel.awake.capture({ chatKey: `group:${GROUP_ID}`, messageId: 962, sender: { qq: MEMBER_QQ }, text: '恰好到点', isGroup: true, groupId: GROUP_ID })
  await stopped
  assert.equal(h.kernel.awake.isActive(h.req.sessionId), true)
  assert.equal(h.ctx._prompts.length, 2)
  assert.match(h.ctx._prompts.at(-1).content[0].text, /恰好到点/)
})

test('开启会等待已在途的普通准入完成，后来消息进入持续缓冲', async t => {
  const h = await boot(t)
  let release, preparing = false, activated = false
  h.kernel.pipeline.use('before-turn', async event => {
    if (event.messageId !== 917) return
    preparing = true
    await new Promise(resolve => { release = resolve })
  }, { order: 999, pluginId: 'test:slow-prepare' })
  const oldInput = emitRaw(h.kernel, groupAtEvent({ text: '开启前已在准备', messageId: 917 }))
  await waitFor(() => preparing)
  const activation = h.call('start_awake').then(result => { activated = true; return result })
  await waitFor(() => h.kernel.awake.isActive(h.req.sessionId))
  await emitRaw(h.kernel, groupAtEvent({ at: false, text: '开启后进入缓冲', messageId: 918 }))
  assert.equal(activated, false)
  assert.equal(h.ctx._prompts.length, 1)
  release()
  await oldInput
  assert.equal((await activation).ok, true)
  assert.equal(h.ctx._prompts.length, 2)
  step(h, 1)
  await post(h)
  assert.equal(h.ctx._prompts.length, 3)
  assert.match(h.ctx._prompts.at(-1).content[0].text, /开启后进入缓冲/)
})

test('取消精确移除已准入未消费批次，不清理其他宿主队列', async t => {
  const h = await boot(t)
  await h.call('start_awake'); step(h, 1)
  await emitRaw(h.kernel, groupAtEvent({ at: false, text: '尚未消费', messageId: 909 }))
  await post(h)
  const delta = h.ctx._prompts.at(-1), removed = []
  h.ctx.sessionController.state = async () => ({ queue: [
    { id: 'ours', rpcId: delta.requestId }, { id: 'other', rpcId: 'unrelated-request' },
  ] })
  h.ctx.sessionController.updateQueue = async req => { removed.push(req.itemId); return { accepted: true } }
  await h.kernel.dsh.cancel(h.req.sessionId)
  assert.deepEqual(removed, ['ours'])
  assert.equal(h.kernel.pendingTurns.get(h.req.sessionId), undefined)
  await assert.rejects(h.call('send_message', { target: 'group:' + GROUP_ID, text: '取消后不能发' }), /已结束/)
})

test('取消在队列清理结束前通知宿主，等待工具不会单独放行下一模型步骤', async t => {
  const h = await boot(t)
  await h.call('start_awake'); step(h, 1)
  await emitRaw(h.kernel, groupAtEvent({ at: false, text: '已准入等待清理', messageId: 919 }))
  await post(h)
  const delta = h.ctx._prompts.at(-1)
  let releaseQueue, hostCancelled = false
  h.ctx.sessionController.state = () => new Promise(resolve => {
    releaseQueue = () => resolve({ queue: [{ id: 'ours', rpcId: delta.requestId }] })
  })
  h.ctx.sessionController.updateQueue = async () => ({ accepted: true })
  h.ctx.sessionController.cancel = async () => { hostCancelled = true; return { cancelled: true } }
  const cancelled = h.kernel.dsh.cancel(h.req.sessionId)
  await waitFor(() => releaseQueue)
  assert.equal(hostCancelled, true)
  assert.equal(h.kernel.awake.isActive(h.req.sessionId), false)
  releaseQueue()
  await cancelled
})

test('开启前合批的文件授权按原消息归属，自主行动和同批其他人不能借用', async t => {
  // 关闭启动问候带来的免唤醒窗口，确保下面两条是同一批新请求。
  const h = await boot(t, { config: { pluginConfig: { 'gate-wake': { groupFollowUpMs: 0 } },
    pacing: { merge: { enabled: true, windowMs: 20, windowActiveMs: 20,
    maxWaitMs: 40, skipIfSlowMs: 30000 } } } })
  h.ctx.emit('session/event', h.agent.session, { type: 'turn/end', data: { turn: 1 } })
  const file = path.join(h.dataDir, 'qq_uploads', 'request.txt')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'only authorized request can read')
  createSourceAccess(h.dataDir).remember(file, 'group:' + GROUP_ID)
  h.kernel.pipeline.use('before-turn', ev => {
    if (ev.messageId !== 920) return
    ev._scratch.turnExtras = { fileReadGrants: [{ chatKey: ev.chatKey, messageId: 920, replyToId: 900,
      files: [fileReadIdentity(file)] }] }
  }, { order: 999, pluginId: 'test:request-grant' })
  await emitRaw(h.kernel, groupAtEvent({ text: '请读取我引用的文件', messageId: 920 }))
  await emitRaw(h.kernel, groupAtEvent({ text: '我没有引用文件', messageId: 921, userId: MEMBER_QQ }))
  await waitFor(() => h.ctx._prompts.length === 2)
  consume(h, h.ctx._prompts.at(-1), true)
  await h.call('start_awake')
  const read = args => h.call('read_file', { path: file, ...args })
  await assert.rejects(read({}), /读取许可/)
  await assert.rejects(read({ request_id: '921' }), /读取许可/)
  const allowed = await read({ request_id: '920' })
  assert.equal(allowed.ok, true)
  assert.match(JSON.stringify(allowed), /only authorized request can read/)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  t.mock.timers.tick(10 * 60000 + 1)
  await assert.rejects(read({ request_id: '920' }), /读取许可/)
})

test('自由等待超过普通五分钟TTL仍能继续调用工具，收工后绑定失效', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const h = await boot(t)
  await h.call('start_awake'); step(h, 1)
  await emitRaw(h.kernel, groupAtEvent({ at: false, text: '并行长工具期间已经准入', messageId: 922 }))
  await post(h)
  const pending = h.ctx._prompts.at(-1)
  t.mock.timers.tick(6 * 60000)
  h.kernel.pacing.apply({ merge: { enabled: true } })
  await emitRaw(h.kernel, { ...groupAtEvent({ text: '其他群的消息触发过期检查', messageId: 923 }), group_id: 20002 })
  assert.ok(h.kernel.pendingTurns.get(h.req.sessionId)?.some(input => input.requestId === pending.requestId))
  consume(h, pending)
  assert.equal(h.kernel.turnBySession.get(h.req.sessionId)._finished, undefined)
  const sent = await h.call('send_message', { target: 'group:' + GROUP_ID, text: '六分钟后仍能活动' })
  assert.equal(sent.ok, true)
  await h.call('end_awake')
  h.ctx.emit('session/event', h.agent.session, { type: 'turn/end', data: { turn: 1 } })
  await assert.rejects(h.call('send_message', { target: 'group:' + GROUP_ID, text: '已结束的旧调用' }), /可信当前会话/)
})

test('卸载同时停止宿主自由回合并释放无限等待', async t => {
  const h = await boot(t)
  await h.call('start_awake'); step(h, 1)
  const waiting = h.call('wait_for_events')
  const rejected = assert.rejects(waiting, /取消/)
  await waitFor(() => h.kernel.awake.isWaiting(h.req.sessionId))
  const stopped = []
  h.ctx.sessionController.cancel = async ({ sessionId }) => { stopped.push(sessionId); return { cancelled: true } }
  h.dispose()
  await rejected
  assert.deepEqual(stopped, [h.req.sessionId])
  assert.equal(h.kernel.awake.isActive(h.req.sessionId), false)
})

test('持续会话到期闹钟使用受限独立任务并保留原目标和取消门禁', async t => {
  const dataDir = tmpDir('awake-alarm')
  writeJsonFileSync(path.join(dataDir, 'state', 'alarms.json'), { version: 1, alarms: [
    { id: 'due', chatKey: 'group:' + GROUP_ID, ownerQq: String(ADMIN_QQ), note: '喝水',
      dueAt: Date.now() - 10, status: 'scheduled', version: 1, depth: 0, createdAt: Date.now(), updatedAt: Date.now() },
  ] })
  const h = await boot(t, { dataDir })
  h.kernel.onebot.health = () => ({ linked: true, qqLoggedIn: true })
  await h.call('start_awake')
  await h.kernel.shared.alarms.tick()
  const req = h.ctx._prompts.at(-1)
  assert.notEqual(req.sessionId, h.req.sessionId)
  consume(h, req, true)
  const alarmTurn = h.kernel.turnBySession.get(req.sessionId)
  assert.equal(alarmTurn.alarmId, 'due')
  assert.equal(alarmTurn.awakeEpoch, undefined)
  const execute = (name, args) => h.ctx.dispatchTool('mcp__qq__' + name, args,
    { agent: { session: { id: req.sessionId } } })
  await assert.rejects(execute('start_awake', {}), /只允许/)
  await assert.rejects(execute('browse_groups', {}), /只允许/)
  await assert.rejects(h.ctx.dispatchTool('web_search', { query: '提醒不应联网' },
    { agent: { session: { id: req.sessionId } } }), /提醒会话只允许/)
  await execute('send_message', { target: 'private:' + ADMIN_QQ, text: '喝水时间到了' })
  assert.equal(h.sent.at(-1).target, 'group:' + GROUP_ID)
  assert.match(h.sent.at(-1).wire, /CQ:at,qq=10001/)
  assert.equal(h.kernel.shared.alarms.snapshot().find(alarm => alarm.id === 'due').status, 'fired')
  assert.equal(h.kernel.awake.isActive(h.req.sessionId), true)
  h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/end', data: { turn: 1 } })
  assert.equal(h.kernel.awake.snapshot(h.req.sessionId).queued, 1)
})

test('中途文字和工具同一步不关闭；输出被截断则异常结束而不被当成主动收工', async t => {
  const h = await boot(t)
  await h.call('start_awake'); step(h, 2)
  h.ctx.emit('session/event', h.agent.session, { type: 'assistant/message', data: { turn: 1, step: 2,
    message: { content: [{ type: 'text', text: '我去看看' }, { type: 'tool-call', name: 'web_fetch' }] } } })
  assert.equal(h.kernel.awake.isActive(h.req.sessionId), true)
  h.ctx.emit('agent/assistant-stream', { agent: h.agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } } })
  await stop(h, '被截断的输出')
  assert.equal(h.kernel.awake.snapshot(h.req.sessionId).reason, 'error')
})
