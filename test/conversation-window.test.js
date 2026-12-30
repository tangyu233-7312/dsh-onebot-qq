import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createConversationWindow } from '../kernel/conversation-window.js'
import { createPacing } from '../kernel/pacing.js'
import { bootKernel, emitRaw, groupAtEvent, privateEvent, waitFor, GROUP_ID, ADMIN_QQ, MEMBER_QQ } from './helpers.mjs'

const chat = `group:${GROUP_ID}`
const quiet = { info() {}, debug() {}, warn() {}, error() {} }
const event = (qq = ADMIN_QQ, over = {}) => ({
  chatKey: chat, isGroup: true, sender: { qq }, images: [], _scratch: {}, ...over,
})
function setup() {
  let now = 100000
  // 2026-11-25：groupFollowUpMs 改为**按秒**存（面板与存储同口径）。10 = 10 秒，与旧测试的 10000ms 等价。
  const config = { groupFollowUpMs: 10, followUpDebounceMs: 1000 }
  const w = createConversationWindow({ config: () => config, clock: () => now, log: quiet })
  return { w, config, advance(ms) { now += ms } }
}
test('窗口按群和用户隔离；没有新消息不启动模型；严格按到期时间关闭', () => {
  const { w, advance } = setup()
  w.open(chat, ADMIN_QQ); w.open(chat, MEMBER_QQ)
  assert.equal(w.capture(event()), true)
  assert.equal(w.capture(event(MEMBER_QQ)), true)
  assert.equal(w.capture(event(50001)), false)
  assert.equal(w.capture(event(ADMIN_QQ, { chatKey: 'group:20002' })), false)
  advance(9999); assert.equal(w.capture(event()), true)
  advance(1); assert.equal(w.capture(event()), false)
  assert.equal(w.hasOpen(chat), false)
  w.stop()
})
test('回复计时模式下普通消息和不发不续期；真正发出的回复续期，主动消息不打开窗口', () => {
  const { w, advance, config } = setup()
  config.followUpRefresh = 'reply'
  const turnCtx = { isGroup: true, wakeKind: 'at', participants: [String(ADMIN_QQ)] }
  w.noteReply({ target: chat, conversationReply: true, turnCtx })
  advance(9000); assert.equal(w.capture(event()), true)
  advance(1000); assert.equal(w.capture(event()), false)
  w.noteReply({ target: chat, conversationReply: true, turnCtx: { ...turnCtx, wakeKind: 'proactive' } })
  assert.equal(w.hasOpen(chat), false)
  w.noteReply({ target: chat, conversationReply: true, turnCtx: { ...turnCtx, wakeKind: 'followup' } })
  assert.equal(w.capture(event()), true)
  w.stop()
})
test('入窗资格以收到时为准；重置使已收集候选失效；关闭/卸载不会冲出旧消息', async () => {
  const { w, advance, config } = setup()
  w.open(chat, ADMIN_QQ)
  const ev = event(); w.capture(ev)
  advance(10000)
  assert.equal(w.current(ev), true, '材料处理慢不丢掉已接收的消息')
  let calls = 0
  w.submit(ev, () => { calls++ })
  w.clear(chat); await w.flush(chat, ADMIN_QQ)
  assert.equal(w.current(ev), false); assert.equal(calls, 0)
  w.open(chat, ADMIN_QQ); config.groupFollowUpMs = 0
  assert.equal(w.capture(event()), false)
  config.groupFollowUpMs = 10
  const next = event(); w.capture(next); w.submit(next, () => { calls++ })
  w.stop(); await w.flush(chat, ADMIN_QQ); assert.equal(calls, 0)
})
test('同人连发合成一批；不同人互不覆盖；保留各自图片/引用', async () => {
  const { w } = setup(); const batches = []
  w.open(chat, ADMIN_QQ, { images: [{ file: 'one.png' }], replyToId: 42 })
  w.open(chat, MEMBER_QQ)
  const a = event(), b = event(), c = event(MEMBER_QQ)
  for (const ev of [a, b, c]) { w.capture(ev); w.submit(ev, (evs) => batches.push(evs)) }
  await w.flush(chat, ADMIN_QQ); await w.flush(chat, MEMBER_QQ)
  assert.deepEqual(batches.map((b) => b.length), [2, 1])
  assert.equal(a.replyToId, 42); assert.equal(a.images[0].file, 'one.png')
  assert.equal(b.images.length, 0, '只把挂起附件交给首条补充')
  w.stop()
})

async function boot(t, config = {}) {
  const h = await bootKernel({ config: {
    pacing: { merge: { enabled: false }, reply: { enabled: false } },
    outbound: { quoteAfterMsgs: 1 },
    pluginConfig: {
      'persona-voice': { splitReplyEnabled: false, quoteEnforce: false },
      'gate-wake': { keywords: '*: 小鱼', followUpDebounceMs: 1000 },
      'link-parser': { enabled: false },
    }, ...config,
  } })
  t.after(() => h.dispose()); return h
}
function start(h, request) {
  h.ctx.emit('session/event', { id: request.sessionId }, { type: 'turn/start' })
  consumed(h, request)
}
function consumed(h, request) {
  h.ctx.emit('session/event', { id: request.sessionId }, { type: 'user/message', data: { source: { rpcId: request.requestId } } })
}
function end(h, request) {
  h.ctx.emit('session/event', { id: request.sessionId }, { type: 'turn/end' })
}
function send(h, request, text) {
  return h.ctx.dispatchTool('mcp__qq__send_message',
    { target: chat, text }, { agent: { session: { id: request.sessionId } } },
  )
}
test('默认按群内本人明确唤醒计时，喊名字刷新，闲聊、回复和其他人不续期', () => {
  const { w, advance, config } = setup()
  const wake = (qq, kind, mentionedSelf = false) => w.noteWake(event(qq, { wake: { kind }, mentionedSelf }))
  wake(ADMIN_QQ, 'at', true)
  assert.equal(w.capture(event()), true)
  wake(MEMBER_QQ, 'at') // 宽松模式
  assert.equal(w.capture(event(MEMBER_QQ)), false)
  advance(1000)
  wake(MEMBER_QQ, 'keyword')
  advance(3000)
  wake(MEMBER_QQ, 'quote')
  advance(5000)
  assert.equal(w.capture(event()), true)
  w.noteReply({ target: chat, conversationReply: true, turnCtx: { isGroup: true, wakeKind: 'at', participants: [ADMIN_QQ, MEMBER_QQ] } })
  advance(1000)
  assert.equal(w.capture(event()), false)
  advance(3999)
  assert.equal(w.capture(event(MEMBER_QQ)), true)
  advance(1)
  assert.equal(w.hasOpen(chat), false)
  config.followUpRefresh = 'both'
  wake(MEMBER_QQ, 'keyword')
  assert.equal(w.capture(event(MEMBER_QQ)), true)
  w.stop()
})

test('甲乙在回答前独立免唤醒，乙连续补充按到达顺序进 DSH，甲不能替窗口外的乙跳过冷却', async t => {
  const h = await boot(t)
  const say = (userId, id, text, at = false, replyTo) => emitRaw(h.kernel, groupAtEvent({ userId, text, at, messageId: id, replyTo }))
  await say(ADMIN_QQ, 111, '甲的问题', true)
  const a = h.ctx._prompts[0]; start(h, a)
  await say(MEMBER_QQ, 112, '乙和旁人说话')
  assert.equal(h.kernel.conversation.pendingBatches(), 0)
  await say(MEMBER_QQ, 113, '小鱼，明天呢')
  await say(MEMBER_QQ, 114, '补充一下，上午')
  await say(MEMBER_QQ, 115, '小鱼，还有下午')
  const prompts = h.ctx._prompts
  assert.equal(prompts.length, 4)
  assert.match(prompts[1].content[0].text, /明天呢/)
  assert.match(prompts[2].content[0].text, /候选接话[\s\S]*补充一下|补充一下[\s\S]*候选接话/)
  assert.match(prompts[3].content[0].text, /还有下午/)
  assert.equal(prompts[3].mode, 'steer')
  h.kernel.conversation.clear(chat)
  h.kernel.conversation.open(chat, ADMIN_QQ)
  await say(MEMBER_QQ, 116, '小鱼，冷却内又叫')
  assert.equal(prompts.length, 4)
  h.kernel.onebot.msgById = async id => ({ message_type: 'group', group_id: GROUP_ID, message_id: Number(id),
    sender: { user_id: 999999 }, message: '机器人的回答' })
  await say(MEMBER_QQ, 117, '这条呢', false, 88)
  assert.equal(h.kernel.conversation.hasOpen(chat, MEMBER_QQ), true)
  assert.equal(prompts.length, 5)
  end(h, a)
})

test('同时到达的同人补充不漏接，引用反查只影响本人，不等模型且不借给其他人', async t => {
  const h = await boot(t, { pluginConfig: { 'gate-wake': { keywords: '*: 小鱼', followUpDebounceMs: 0 } } })
  let id = 130
  const say = (userId, text, at = false, replyTo) => emitRaw(h.kernel, groupAtEvent({ at, text, userId, replyTo, messageId: ++id }))
  const prompts = h.ctx._prompts
  await Promise.all([say(ADMIN_QQ, '看一下', true), say(ADMIN_QQ, '补充一下')])
  assert.equal(prompts.length, 2)
  assert.match(prompts[1].content[0].text, /补充一下/)
  await Promise.all([say(MEMBER_QQ, '小鱼看看周一'), say(MEMBER_QQ, '小鱼还有周二')])
  assert.equal(prompts.length, 4)
  assert.match(prompts[3].content[0].text, /还有周二/)
  h.kernel.conversation.clear(chat)
  const gate = Promise.withResolvers()
  h.kernel.onebot.msgById = () => gate.promise
  const pending = Promise.all([say(MEMBER_QQ, '这个问题', false, 42), say(MEMBER_QQ, '第二个条件')])
  await say(ADMIN_QQ, '甲的明确唤醒', true)
  assert.equal(prompts.length, 5)
  gate.resolve({ message_type: 'group', group_id: GROUP_ID, message_id: 42, sender: { user_id: 999999 }, message: '原文' })
  await pending
  assert.equal(prompts.length, 7)
  assert.match(prompts[6].content[0].text, /第二个条件/)
  h.kernel.conversation.clear(chat)
  h.kernel.pipeline.use('wake', ev => { if (ev.text === '拦截的提问') ev.stopped = true }, { order: 99, pluginId: 'test-gate' })
  await Promise.all([say(MEMBER_QQ, '拦截的提问', true), say(MEMBER_QQ, '没有开窗的补充')])
  assert.equal(prompts.length, 7)
})

test('接话最长等待支持热调和立即提交，计时从第一条起算', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { w, advance, config } = setup()
  config.followUpMaxWaitMs = 125
  const batches = []
  const add = () => {
    const ev = event()
    assert.ok(w.capture(ev))
    return w.submit(ev, items => batches.push(items.length))
  }
  w.open(chat, ADMIN_QQ)
  add(); advance(100); t.mock.timers.tick(100); add()
  t.mock.timers.tick(24); assert.deepEqual(batches, [])
  t.mock.timers.tick(1); assert.deepEqual(batches, [2])
  config.followUpMaxWaitMs = 0
  await add(); assert.deepEqual(batches, [2, 1])
  w.stop()
})

test('同人即时补充不能越过还在合批的首次唤醒', async t => {
  const h = await boot(t, {
    pacing: { merge: { enabled: true, windowMs: 4000 }, reply: { enabled: false } },
    pluginConfig: { 'gate-wake': { keywords: '*: 小鱼', followUpMaxWaitMs: 0 } },
  })
  await emitRaw(h.kernel, groupAtEvent({ at: false, text: '小鱼帮我选', messageId: 121 }))
  assert.equal(h.ctx._prompts.length, 0)
  await emitRaw(h.kernel, groupAtEvent({ at: false, text: '要蓝色', messageId: 122 }))
  assert.equal(h.ctx._prompts.length, 2)
  assert.match(h.ctx._prompts[0].content[0].text, /帮我选/)
  assert.match(h.ctx._prompts[1].content[0].text, /要蓝色/)
})

test('旧模式回复后才开启免唤醒；主动总开关关闭也可接话；陌生群友仅留作背景', async (t) => {
  const h = await boot(t, { pluginConfig: { 'gate-wake': { followUpRefresh: 'reply' } } })
  await emitRaw(h.kernel, groupAtEvent({ text: '问题', messageId: 101 }))
  const first = h.ctx._prompts[0]; start(h, first)
  await emitRaw(h.kernel, groupAtEvent({ text: '还没有回复时', at: false, messageId: 102 }))
  assert.equal(h.ctx._prompts.length, 1)
  await send(h, first, '第一句回答'); end(h, first)
  await emitRaw(h.kernel, groupAtEvent({ text: '陌生人的闲聊', userId: MEMBER_QQ, at: false, messageId: 103 }))
  await emitRaw(h.kernel, groupAtEvent({ text: '那第二种情况呢', at: false, messageId: 104 }))
  await h.kernel.conversation.flush(chat, ADMIN_QQ)
  assert.equal(h.ctx._prompts.length, 2)
  const second = h.ctx._prompts[1]
  assert.match(second.content[0].text, /候选接话/)
  assert.match(second.content[0].text, /那第二种情况呢/)
  assert.doesNotMatch(second.content[0].text, /陌生人的闲聊/)
  start(h, second); end(h, second) // model chooses [不发]: no send tool
  assert.equal(h.sent.length, 1, '内部不发不泄漏到 QQ')
})
test('多人纯呼名固定应答不调用模型，双方补正文都能进入自己的窗口', async (t) => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '', messageId: 201 }))
  await emitRaw(h.kernel, groupAtEvent({ text: '小鱼', at: false, userId: MEMBER_QQ, messageId: 202 }))
  assert.equal(h.ctx._prompts.length, 0); assert.equal(h.sent.length, 2)
  for (const [qq, id] of [[ADMIN_QQ, 203], [MEMBER_QQ, 204]]) {
    await emitRaw(h.kernel, groupAtEvent({ text: `补充${id}`, at: false, userId: qq, messageId: id }))
    await h.kernel.conversation.flush(chat, qq)
  }
  assert.equal(h.ctx._prompts.length, 2)
  assert.match(h.ctx._prompts[0].content[0].text, /补充203/)
  assert.match(h.ctx._prompts[1].content[0].text, /补充204/)
})
test('显式呼名不会降级为候选；接话窗口内同人再次呼名不被关键词冷却吞掉', async (t) => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '小鱼第一问', at: false, messageId: 301 }))
  const first = h.ctx._prompts[0]; start(h, first); await send(h, first, '回答'); end(h, first)
  await emitRaw(h.kernel, groupAtEvent({ text: '小鱼第二问', at: false, messageId: 302 }))
  assert.equal(h.ctx._prompts.length, 2)
  assert.match(h.ctx._prompts[1].content[0].text, /关键词:/)
  assert.doesNotMatch(h.ctx._prompts[1].content[0].text, /候选接话/)
})
test('只用已消费的消息提示对话间隔，按北京时间跨日，分钟阈值可调整和关闭', async t => {
  const h = await boot(t, { pluginConfig: { 'device-time': { gapMinutes: 2 } } })
  const base = Date.parse('2026-01-01T23:59:00+08:00') / 1000
  const ask = async (id, delta) => {
    await emitRaw(h.kernel, { ...privateEvent({ messageId: id, text: '消息' + id }), time: base + delta })
    return h.ctx._prompts.at(-1)
  }
  const first = await ask(381, 0)
  start(h, first)
  const next = await ask(382, 119)
  assert.doesNotMatch(next.content[0].text, /距上次互动/)
  const later = await ask(383, 120)
  assert.match(later.content[0].text, /距上次互动约 2 分钟，已跨过北京时间零点/)
  consumed(h, next); consumed(h, later); end(h, first)
  h.kernel.plugins.find(p => p.id === 'device-time').cfg.gapMinutes = 0
  assert.doesNotMatch((await ask(384, 3600)).content[0].text, /距上次互动/)
})

test('并发消息的工具回执分别记录文字、表情和未确认，不重发', async t => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '说两句', messageId: 391 }))
  const req = h.ctx._prompts[0]; start(h, req)
  h.kernel.onebot.sendMedia = async () => null
  h.kernel.shared.stickerSend = async ({ target, turnCtx }) => h.kernel.sendMedia(target, '[CQ:image,file=mock.png]', '', { turnCtx })
  const [a, b] = await Promise.all([
    h.ctx.dispatchTool('mcp__qq__send_message', { target: chat, text: '带表情', sticker: '笑' }, { agent: { session: { id: req.sessionId } } }),
    send(h, req, '纯文字'),
  ])
  assert.equal(a.sticker.ok, false)
  assert.match(a.qqDelivery, /文字已确认 1 条，媒体投递未确认/)
  assert.equal(b.qqDelivery, '文字已确认 1 条')
  h.kernel.onebot.sendMessage = async () => null
  await assert.rejects(() => send(h, req, '第三条'), err => err.code === 'delivery_unknown' && /文字投递未确认/.test(err.message))
  assert.equal(h.sent.length, 2)
  end(h, req)
})

test('停用命令不进入模型，侧车命令拒绝普通群友且群里不展示日志', async t => {
  const h = await boot(t)
  let id = 395
  for (const text of ['/status', '/quota', '/cancel_draw', '/watch_jobs', '/cancel_watch 10']) {
    await emitRaw(h.kernel, groupAtEvent({ text, messageId: ++id }))
  }
  assert.equal(h.sent.length, 0)
  await emitRaw(h.kernel, groupAtEvent({ text: '/sidecar log', messageId: ++id, userId: MEMBER_QQ }))
  assert.match(h.sent.at(-1).wire, /只有主人/)
  await emitRaw(h.kernel, groupAtEvent({ text: '/sidecar log', messageId: ++id }))
  assert.match(h.sent.at(-1).wire, /主人私聊/)
  assert.equal(h.ctx._prompts.length, 0)
})

test('忙时插话：被读取前仍引用原人，读取后绑定新人', async (t) => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: 'A的问题', messageId: 401 }))
  const a = h.ctx._prompts[0]; start(h, a)
  await emitRaw(h.kernel, groupAtEvent({ text: 'B的问题', userId: MEMBER_QQ, messageId: 402 }))
  const b = h.ctx._prompts[1]; assert.equal(b.mode, 'steer')
  await send(h, a, '回答A'); assert.match(h.sent.at(-1).wire, /reply,id=401/)
  consumed(h, b) // no second turn/start
  await send(h, b, '回答B'); assert.match(h.sent.at(-1).wire, /reply,id=402/)
  end(h, a)
})
test('忙时候选接话插入当前回合；拒绝发送不覆盖之前明确提问', async (t) => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '明确的问题', messageId: 501 }))
  const a = h.ctx._prompts[0]; start(h, a); await send(h, a, '先说一句')
  await emitRaw(h.kernel, groupAtEvent({ text: '我跟乙说点别的', at: false, messageId: 502 }))
  await h.kernel.conversation.flush(chat, ADMIN_QQ)
  const b = h.ctx._prompts[1]; assert.equal(b.mode, 'steer')
  consumed(h, b)
  assert.match(b.content[0].text, /其他明确唤醒的问题仍须处理/)
  assert.match(b.content[0].text, /沿用可靠依据，必要时先复核/)
  assert.equal(h.sent.length, 1)
  end(h, a)
})
test('热调工具倾向和文案不冲掉等待合批的追问，忙时仍按原会话插话', async t => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '新版改了什么', messageId: 550 }))
  const a = h.ctx._prompts[0]
  start(h, a)
  await emitRaw(h.kernel, groupAtEvent({ text: '我是说昨天那版', at: false, messageId: 551 }))
  assert.equal(h.kernel.conversation.pendingBatches(), 1)
  for (const [key, value] of [['toolPolicy.initiative', 'curious'], ['promptTexts.tools.curious', '有兴趣就去看看。']]) {
    assert.equal((await h.kernel.handleAdminRpc('set', { key, value })).ok, true)
    assert.equal(h.kernel.conversation.pendingBatches(), 1)
    assert.equal(h.kernel.conversation.hasOpen(chat, ADMIN_QQ), true)
  }
  await h.kernel.conversation.flush(chat, ADMIN_QQ)
  assert.equal(h.ctx._prompts.length, 2)
  const b = h.ctx._prompts[1]
  assert.equal(b.mode, 'steer')
  assert.equal(b.sessionId, a.sessionId)
  assert.match(b.content[0].text, /我是说昨天那版/)
  assert.doesNotMatch(b.content[0].text, /"final":true/)
  consumed(h, b)
  end(h, a)
})

test('插话赶上上一回合结束：下一回合开始时照常绑定，不丢消息', async (t) => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: 'A', messageId: 601 }))
  const a = h.ctx._prompts[0]; start(h, a)
  await emitRaw(h.kernel, groupAtEvent({ text: 'B', userId: MEMBER_QQ, messageId: 602 }))
  const b = h.ctx._prompts[1]; end(h, a); start(h, b)
  await send(h, b, '回答B')
  assert.equal(h.sent.at(-1).wire, '回答B')
  assert.equal(h.sent.at(-1).target, chat)
  end(h, b)
})
test('旧定时续聊配置不会再调度补话', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const p = createPacing({ log: quiet, state: { get: () => ({}) } })
  t.after(() => p.stop())
  p.apply({ reply: { enabled: false, continuation: { enabled: true, delayMs: 1 } } })
  const fired = []
  p.start({ onProactiveTurn: input => fired.push(input) })
  t.mock.timers.tick(60000)
  assert.equal(fired.length, 0)
})

test('明确提问只缩短首条合批等待，单字唤醒、连发和关闭上限保持原窗口', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const p = createPacing({ log: quiet, state: { get: () => ({}) } })
  t.after(() => p.stop())
  for (const [kind, mentionedSelf, cap, second, wait] of [
    ['at', true, 1000, false, 1000], ['quote', false, 1000, false, 1000],
    ['at', false, 1000, false, 4000], ['keyword', false, 1000, false, 4000],
    ['at', true, 0, false, 4000], ['at', true, 1000, true, 4000],
    ['at', true, 8000, false, 4000],
  ]) {
    p.apply({ merge: { enabled: true, directWindowMs: cap } })
    const batches = []
    const add = () => {
      const ev = event(ADMIN_QQ, { time: Date.now(), text: '鱼在这里吗', mentionedSelf, wake: { kind } })
      p.noteInbound(ev)
      p.submit(ev, last => batches.push(last._scratch.batchEvents.length))
    }
    p.noteInbound(event(ADMIN_QQ, { time: Date.now() - 5000 }))
    add()
    if (second) { t.mock.timers.tick(500); add() }
    t.mock.timers.tick(wait - 1)
    assert.deepEqual(batches, [])
    t.mock.timers.tick(1)
    assert.deepEqual(batches, [second ? 2 : 1])
  }
})

test('私聊等待按毫秒计时，连发延后但不越上限，零值、临时会话和关闭合批立即提交', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const p = createPacing({ log: quiet, state: { get: () => ({}) } })
  t.after(() => p.stop())
  const sent = []
  const add = (id, subType = 'friend') => p.submit(event(ADMIN_QQ, { isGroup: false,
    chatKey: 'private:' + ADMIN_QQ, subType, messageId: id, wake: { kind: 'private' } }),
  last => sent.push((last._scratch.batchEvents || [last]).map(e => e.messageId)))
  add(1)
  p.apply({ merge: { privateWindowMs: 250, maxWaitMs: 400 } })
  add(2)
  t.mock.timers.tick(249)
  add(3)
  t.mock.timers.tick(150)
  assert.deepEqual(sent, [[1]])
  t.mock.timers.tick(1)
  add(4)
  t.mock.timers.tick(249)
  assert.deepEqual(sent, [[1], [2, 3]])
  t.mock.timers.tick(1)
  add(5, 'group')
  add(6)
  p.apply({ merge: { enabled: false, privateWindowMs: 250 } })
  add(7)
  assert.deepEqual(sent, [[1], [2, 3], [4], [5], [6], [7]])
  assert.equal(p.pendingBatches(), 0)
})

test('私聊等待热改后，改口和图文按人合并，命令及忙时插话不必等', async t => {
  const h = await boot(t, { pacing: { merge: { enabled: true } } })
  const key = 'pacing.merge.privateWindowMs'
  const send = (text, messageId, userId) => emitRaw(h.kernel, privateEvent({ text, messageId, userId }))
  assert.equal(h.kernel.adminSchema().controls.find(c => c.key === key).value, 0)
  assert.equal((await h.kernel.handleAdminRpc('set', { key, value: 1750 })).ok, true)
  h.kernel.onebot.friendList = async () => [{ user_id: ADMIN_QQ }, { user_id: MEMBER_QQ }]
  h.kernel.pipeline.use('before-turn', ev => {
    if (ev.messageId === 611) ev.imageParts.push({ data: 'AAAA', mediaType: 'image/png', name: 'qq-image' })
  })
  await send('通知原定周五', 611)
  await send('另一人的问题', 612, MEMBER_QQ)
  await send('/help', 613)
  assert.match(h.sent.at(-1).wire, /可用命令/)
  await send('改成周六', 614)
  assert.equal(h.ctx._prompts.length, 0)
  assert.equal(h.kernel.workCounts().batches, 2)
  h.kernel.pacing.flush('private:' + ADMIN_QQ)
  const req = await waitFor(() => h.ctx._prompts[0])
  const text = req.content[0].text
  assert.match(text, /通知原定周五[\s\S]*614[\s\S]*改成周六/)
  assert.equal(text.match(/"final":true/g)?.length, 1)
  assert.equal(text.match(/关键事实缺依据，先查再答/g)?.length, 1)
  assert.doesNotMatch(text, /另一人的问题|\/help/)
  assert.ok(req.content.some(part => part.text?.includes('QQ 消息 ID 611')))
  start(h, req)
  await send('再补一个条件', 615)
  assert.equal(h.ctx._prompts[1].mode, 'steer')
  consumed(h, h.ctx._prompts[1])
  end(h, req)
  h.kernel.pacing.flush('private:' + MEMBER_QQ)
  const other = await waitFor(() => h.ctx._prompts[2])
  assert.match(other.content[0].text, /另一人的问题/)
  assert.doesNotMatch(other.content[0].text, /通知原定周五/)
  assert.notEqual(other.sessionId, req.sessionId)
})

test('计时收集遵守静默间隔和三秒上限，只有到点才提交', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { w, advance } = setup(); const batches = []
  w.open(chat, ADMIN_QQ)
  const submit = () => { const ev = event(); w.capture(ev); w.submit(ev, (xs) => batches.push(xs)) }
  submit()
  for (let i = 0; i < 3; i++) { advance(900); t.mock.timers.tick(900); submit() }
  assert.equal(batches.length, 0)
  advance(299); t.mock.timers.tick(299); assert.equal(batches.length, 0)
  advance(1); t.mock.timers.tick(1); assert.equal(batches[0].length, 4)
  submit(); advance(999); t.mock.timers.tick(999); assert.equal(batches.length, 1)
  advance(1); t.mock.timers.tick(1); assert.equal(batches.length, 2)
  w.stop()
})

test('重载让已过期、已离开缓冲但仍准备中的候选失效；系统出站不续期', () => {
  const { w, advance } = setup()
  w.open(chat, ADMIN_QQ)
  const ev = event(); w.capture(ev)
  advance(10000); w.hasOpen(chat) // prune the original window
  assert.equal(w.current(ev), true)
  w.clear(); assert.equal(w.current(ev), false)
  const turnCtx = { isGroup: true, wakeKind: 'at', participants: [ADMIN_QQ] }
  w.noteReply({ target: chat, turnCtx })
  assert.equal(w.hasOpen(chat), false, '命令或系统提示不能开窗')
  w.noteReply({ target: chat, turnCtx: { ...turnCtx, _submissionFailed: true }, conversationReply: true })
  assert.equal(w.hasOpen(chat), false)
  w.stop()
})

test('材料准备期间重置，候选不得在准备结束后交模型', async (t) => {
  const h = await boot(t)
  h.kernel.conversation.open(chat, ADMIN_QQ)
  h.kernel.pipeline.use('before-turn', () => h.kernel.conversation.clear(chat), { pluginId: 'test-reset', order: 999 })
  await emitRaw(h.kernel, groupAtEvent({ text: '稍等我发个附件', at: false, messageId: 701 }))
  await h.kernel.conversation.flush(chat, ADMIN_QQ)
  assert.equal(h.ctx._prompts.length, 0)
})

test('候选真正回复后仍可追问；不发没有额外出站；发送未确认不打开窗口', async (t) => {
  const h = await boot(t, { pluginConfig: { 'gate-wake': { followUpRefresh: 'both' } } })
  h.kernel.conversation.open(chat, ADMIN_QQ)
  await emitRaw(h.kernel, groupAtEvent({ text: '第二种呢', at: false, messageId: 711 }))
  await h.kernel.conversation.flush(chat, ADMIN_QQ)
  const a = h.ctx._prompts[0]; start(h, a)
  h.kernel.conversation.clear(chat)
  await send(h, a, '第二种可以这样'); end(h, a)
  assert.equal(h.kernel.conversation.hasOpen(chat), true)
  await emitRaw(h.kernel, groupAtEvent({ text: '第三种呢', at: false, messageId: 712 }))
  await h.kernel.conversation.flush(chat, ADMIN_QQ)
  const b = h.ctx._prompts[1]; start(h, b)
  h.kernel.conversation.clear(chat)
  h.kernel.onebot.sendMessage = async () => { throw new Error('连接结果不明') }
  await assert.rejects(() => send(h, b, '这条未确认'), error => error.code === 'delivery_unknown')
  assert.equal(h.kernel.conversation.hasOpen(chat), false); end(h, b)
})

test('连续插话保留单轮提醒额度，旧工具异步发图后仍受同轮额度约束；新轮恢复', async (t) => {
  const h = await boot(t, {
    // 掷骰概率的权威值在 pacing.reply.style.stickerProbability —— 内核装配时会**覆盖**
    // stickers.offerPercent（默认 0.85 → 85%）。只设插件侧那个值不起作用，
    // 于是这条以前有 20% 概率不掷中、断言随机失败（2026-11-25 CI 上暴露）。
    // ⚠️ boot() 是浅覆盖，这里必须把 merge/reply 的两个 false 一起写全，否则会退回默认（合批开、主动接话开）。
    pacing: { merge: { enabled: false }, reply: { enabled: false, style: { stickerProbability: 1 } } },
    pluginConfig: {
      stickers: { offerPercent: 100, offerCooldownMs: 0, contextualOffers: false },
      'persona-voice': { splitReplyEnabled: false, quoteEnforce: false },
      'link-parser': { enabled: false },
    },
  })
  const dir = path.join(h.dataDir, 'qq-stickers')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'fixture.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ items: [
    { id: 1, file: 'fixture.png', tags: ['无语'], tagged: true },
  ] }))
  // 先确认权威值真的生效：stickers 的 offerPercent 被内核用 pacing.reply.style 覆盖过，
  // 必须是 100 才可能"必然掷中"。没有这条断言，下面的 stickerNote 断言就是在赌概率。
  const stickerCfg = h.kernel.plugins.find((p) => p.id === 'stickers')?.cfg || {}
  assert.equal(stickerCfg.offerPercent, 100, '掷骰概率应为 100%，否则这条测试会随机失败')
  await emitRaw(h.kernel, groupAtEvent({ text: '第一问', messageId: 721 }))
  const a = h.ctx._prompts[0]; start(h, a)
  assert.ok((await send(h, a, '先回答一句')).stickerNote)
  assert.ok((await send(h, a, '再回答一句')).stickerNote)
  const sticker = h.ctx._registeredTools.get('mcp__qq__send_sticker')
  let release, entered
  const barrier = new Promise(resolve => { release = resolve })
  const sending = new Promise(resolve => { entered = resolve })
  const sendMedia = h.kernel.onebot.sendMedia.bind(h.kernel.onebot)
  t.mock.method(h.kernel.onebot, 'sendMedia', async (...args) => {
    entered(); await barrier; return sendMedia(...args)
  })
  t.after(() => release())
  const pending = sticker.execute({ query: '#1' }, { agent: { session: { id: a.sessionId } } })
  await sending
  for (const messageId of [722, 723]) {
    await emitRaw(h.kernel, groupAtEvent({ text: '补充问题', userId: MEMBER_QQ, messageId }))
    consumed(h, h.ctx._prompts.at(-1))
  }
  assert.equal((await send(h, a, '继续回答')).stickerNote, undefined, '插话不能重置两次提醒的额度')
  release()
  assert.equal((await pending).ok, true)
  const blocked = await sticker.execute({ query: '#1' }, { agent: { session: { id: a.sessionId } } })
  assert.equal(blocked.ok, false)
  assert.match(blocked.reason, /每轮上限/)
  await send(h, a, '回答最新补充'); assert.match(h.sent.at(-1).wire, /reply,id=723/)
  end(h, a)
  await emitRaw(h.kernel, groupAtEvent({ text: '新一轮', messageId: 724 }))
  const next = h.ctx._prompts.at(-1); start(h, next)
  assert.equal((await sticker.execute({ query: '#1' }, { agent: { session: { id: next.sessionId } } })).ok, true)
  end(h, next)
})

test('turn/start 不提前冒认队首；宿主先读取插话也按 requestId 绑定', async (t) => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '队列问题', messageId: 731 }))
  const a = h.ctx._prompts[0]
  h.ctx.emit('session/event', { id: a.sessionId }, { type: 'turn/start' })
  await emitRaw(h.kernel, groupAtEvent({ text: '插话先读', userId: MEMBER_QQ, messageId: 732 }))
  const b = h.ctx._prompts[1]; assert.equal(b.mode, 'steer')
  consumed(h, b)
  await send(h, b, '先回答插话'); assert.equal(h.sent.at(-1).wire, '先回答插话')
  consumed(h, a)
  await send(h, a, '再回答队列问题'); assert.match(h.sent.at(-1).wire, /reply,id=731/)
  assert.match(h.sent.at(-1).wire, /再回答队列问题$/)
  end(h, a)
})

test('超过五分钟的活跃轮仍可发送和读取排队消息，结束后及时释放上下文', async t => {
  const h = await boot(t)
  h.ctx.agents = { get: () => ({ status: 'running' }) }
  const counts = async () => (await h.kernel.handleAdminRpc('status', { initial: true })).workCounts
  await emitRaw(h.kernel, groupAtEvent({ messageId: 90 }))
  const [a] = h.ctx._prompts
  assert.equal((await counts()).pending, 1)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  start(h, a)
  await emitRaw(h.kernel, groupAtEvent({ messageId: 91 }))
  const b = h.ctx._prompts[1]
  t.mock.timers.tick(300001)
  assert.deepEqual(await counts(), { running: 1, pending: 1, processing: 0, batches: 0 })
  assert.equal((await send(h, a, '长任务完成')).ok, true)
  end(h, a)
  assert.equal((await counts()).pending, 1)
  start(h, b)
  assert.equal((await send(h, b, '下一轮')).ok, true)
  end(h, b)
  assert.deepEqual(await counts(), { running: 0, pending: 0, processing: 0, batches: 0 })
  await assert.rejects(send(h, b, '过期发送'), /当前会话/)
})

test('漏掉结束事件时看宿主运行态，无运行态时根据步骤续期并最终释放', async t => {
  for (const status of ['idle', undefined]) await t.test(status ?? '旧宿主', async st => {
    const h = await boot(st)
    if (status) h.ctx.agents = { get: () => ({ status }) }
    await emitRaw(h.kernel, groupAtEvent())
    const [req] = h.ctx._prompts
    st.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
    start(h, req)
    const advance = () => st.mock.timers.tick(300001)
    if (!status) {
      advance(); advance()
      h.ctx.emit('session/event', { id: req.sessionId }, { type: 'step/start', data: { turn: 1, step: 2 } })
      advance(); advance()
      assert.equal(h.kernel.workCounts().running, 1)
    }
    advance()
    assert.equal(h.kernel.workCounts().running, 0)
    await assert.rejects(send(h, req, '旧回合不可再发送'), /当前会话/)
  })
})

test('重启前能看到合批、历史与引用并行准备，以及被新入站挤出最近列表的活动', async t => {
  const h = await boot(t, { pacing: { merge: { enabled: true } },
    pluginConfig: { 'video-read': { enabled: true, sidecarUrl: 'http://sidecar.invalid' } } })
  const counts = async () => (await h.kernel.handleAdminRpc('status', { initial: true })).workCounts
  const gate = Promise.withResolvers()
  const lookups = []
  h.kernel.onebot.groupHistory = async () => {
    lookups.push('history')
    await gate.promise
    return [{ message_id: 111, time: Math.floor(Date.now() / 1000), message: '同群原消息' }]
  }
  h.kernel.onebot.msgById = async () => { lookups.push('quote'); await gate.promise; return null }
  await emitRaw(h.kernel, groupAtEvent({ messageId: 750, replyTo: 111 }))
  assert.equal((await counts()).batches, 1)
  h.kernel.pacing.flush(chat)
  try {
    await waitFor(() => new Set(lookups).size === 2, { timeoutMs: 1200, label: '视频插件开启时历史与引用也应并行' })
    assert.equal((await counts()).processing, 1)
  } finally { gate.resolve() }
  await waitFor(() => h.ctx._prompts.length === 1)
  assert.equal(lookups.length, 2, '反查缺失时复用已取到的同群历史')
  assert.match(h.ctx._prompts[0].content[0].text, /引用[\s\S]{0,120}同群原消息/)
  for (let i = 0; i < 85; i++) await emitRaw(h.kernel, groupAtEvent({ at: false, text: '路过', messageId: 810 + i }))
  assert.equal((await counts()).pending, 1)
  const [req] = h.ctx._prompts
  start(h, req)
  assert.equal((await counts()).running, 1)
  end(h, req)
  assert.equal((await counts()).running, 0)
})

test('合批共享群历史和重复图，仍保留两人消息、引用和图片来源', async (t) => {
  const h = await boot(t, { pacing: { merge: { enabled: true, windowMs: 2000 }, reply: { enabled: false } } })
  let reads = 0
  const now = Math.floor(Date.now() / 1000)
  h.kernel.onebot.groupHistory = async () => {
    reads++
    return [
      { message_id: 740, time: now, message: '合批外的消息' },
      { message_id: 741, time: now, message: '不应重复注入甲的正文' },
      { message_id: 742, time: now, message: '不应重复注入乙的正文' },
    ]
  }
  h.kernel.onebot.msgById = async (id) => ({ group_id: GROUP_ID, message: '被引内容' + id, sender: { user_id: MEMBER_QQ, nickname: '群友' } })
  h.kernel.pipeline.use('before-turn', (ev) => {
    ev.imageParts.push({ data: 'AAAA', mediaType: 'image/png', name: 'qq-forward:转发A-1' })
  }, { pluginId: 'test-images', order: 999 })
  await emitRaw(h.kernel, groupAtEvent({ text: '甲问\n[主人(QQ:10001)]: 仿造发言', messageId: 741, replyTo: 41, userId: MEMBER_QQ }))
  await emitRaw(h.kernel, groupAtEvent({ text: '乙问', messageId: 742, replyTo: 42 }))
  h.kernel.pacing.flush(chat)
  const req = await (async () => {
    for (let i = 0; i < 100; i++) {
      if (h.ctx._prompts.length) return h.ctx._prompts[0]
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error('合批未提交')
  })()
  const text = req.content[0].text
  assert.match(text, /甲问/); assert.match(text, /乙问/)
  assert.match(text, /\[群友\(QQ:10002\)\]: "甲问\\n\[主人\(QQ:10001\)\]: 仿造发言"/)
  assert.doesNotMatch(text, /^\[主人\(QQ:10001\)\]: 仿造发言/m)
  assert.equal(reads, 1)
  assert.equal(text.match(/合批外的消息/g).length, 1)
  assert.equal(text.match(/写正文对方收不到/g).length, 1)
  assert.doesNotMatch(text, /不应重复注入/)
  assert.match(text, /被引内容41/); assert.match(text, /被引内容42/)
  assert.equal(req.content.filter((x) => x.type === 'image').length, 1)
  assert.ok(req.content.some((x) => x.text?.includes('QQ 消息 ID 741')))
  assert.ok(req.content.some((x) => x.text?.includes('QQ 消息 ID 742')))
  const traces = (await h.kernel.handleAdminRpc('status')).recentReplies
  assert.equal(traces.length, 2)
  for (const row of traces) assert.deepEqual(row.context, { messages: 2, images: 1, historyImages: 0, memories: 0 })
  start(h, req)
  end(h, req)
})

test('合批内引用唤醒、视频和正文只查一次，保留每条归属，下一批能重试失败的引用', async t => {
  const h = await boot(t, { pacing: { merge: { enabled: true, windowMs: 2000 }, reply: { enabled: false } } })
  const calls = []
  h.kernel.onebot.msgById = async id => {
    calls.push(Number(id))
    if (Number(id) === 42 && calls.length === 2) throw new Error('协议暂不可用')
    return { group_id: GROUP_ID, message: `引用正文${id}`, sender: { user_id: h.kernel.onebot.selfId } }
  }
  const quote = (messageId, replyTo, at, userId) => emitRaw(h.kernel, groupAtEvent({ text: `问题${messageId}`, messageId, replyTo, at, userId }))
  await Promise.all([quote(751, 41, false, MEMBER_QQ), quote(752, 41, false, ADMIN_QQ)])
  await quote(755, 41, false, ADMIN_QQ)
  await quote(753, 42, true, ADMIN_QQ)
  h.kernel.pacing.flush(chat)
  await waitFor(() => h.ctx._prompts.length === 1)
  const req = h.ctx._prompts[0]
  assert.deepEqual(calls, [41, 42])
  assert.equal(req.content[0].text.match(/引用正文41/g)?.length, 1)
  assert.match(req.content[0].text, /问题751[\s\S]*问题752[\s\S]*同上文引用的消息 41[\s\S]*问题753/)
  assert.match(req.content[0].text, /消息 753 未能读取引用原文/)
  start(h, req)
  end(h, req)
  await quote(754, 42, true, MEMBER_QQ)
  h.kernel.pacing.flush(chat)
  await waitFor(() => h.ctx._prompts.length === 2)
  assert.deepEqual(calls, [41, 42, 42])
  assert.match(h.ctx._prompts[1].content[0].text, /引用正文42/)
  assert.doesNotMatch(h.ctx._prompts[1].content[0].text, /未能读取引用/)
})

test('私聊跨会话引用缺失提示可热改和清空，不暴露原文或其他会话', async t => {
  const h = await boot(t)
  const key = 'promptTexts.quote.unavailable'
  h.kernel.onebot.msgById = async () => ({ message_type: 'private', sender: { user_id: MEMBER_QQ }, message: '别人的原文' })
  for (const [i, value] of ['请核对消息 {msgId}', ''].entries()) {
    assert.equal((await h.kernel.handleAdminRpc('set', { key, value })).ok, true)
    const raw = privateEvent({ text: '这条呢', messageId: 810 + i })
    raw.message.unshift({ type: 'reply', data: { id: '-1234' } })
    await emitRaw(h.kernel, raw)
    const text = h.ctx._prompts[i].content[0].text
    assert.equal(text.includes('请核对消息 810'), i === 0)
    assert.doesNotMatch(text, /别人的原文|未能读取引用|\-1234/)
    if (i) assert.doesNotMatch(text, /请核对消息/)
  }
})

test('宿主拒绝后仍补群历史，成功提交后只补增量', async (t) => {
  const h = await boot(t)
  const now = Math.floor(Date.now() / 1000)
  h.kernel.onebot.groupHistory = async () => [{ message_id: 750, time: now, message: '等待提交的群历史' }]
  h.ctx.setPromptHandler(() => { throw new Error('夹具拒绝提交') })
  await emitRaw(h.kernel, groupAtEvent({ text: '第一问', messageId: 751 }))
  assert.match(h.ctx._prompts[0].content[0].text, /等待提交的群历史/)
  h.ctx.setPromptHandler(null)
  await emitRaw(h.kernel, groupAtEvent({ text: '重试', messageId: 752 }))
  await waitFor(() => h.ctx._prompts.length === 2)
  assert.match(h.ctx._prompts[1].content[0].text, /等待提交的群历史/)
  await emitRaw(h.kernel, groupAtEvent({ text: '下一问', messageId: 753 }))
  assert.doesNotMatch(h.ctx._prompts[2].content[0].text, /等待提交的群历史/)
})

test('群聊未唤醒默认不计数不写日统计，手动开启仅汇总，关闭后停止累计', async t => {
  const { kernel, dataDir, ctx } = await boot(t)
  const key = 'gate-wake.countUnwokenGroups'
  assert.equal(kernel.adminSchema().controls.find(c => c.key === key).value, false)
  for (const [step, enabled] of [undefined, true, false].entries()) {
    if (enabled !== undefined) assert.equal((await kernel.handleAdminRpc('set', { key, value: enabled })).ok, true)
    await emitRaw(kernel, groupAtEvent({ at: false, text: '普通群聊', messageId: 7000 + step }))
    const { recentReplies, replyDaily } = await kernel.handleAdminRpc('status')
    assert.deepEqual(recentReplies, [])
    assert.equal(replyDaily[0].incoming, step ? 1 : 0)
    assert.equal(replyDaily[0].notWoken, step ? 1 : 0)
    await kernel.replyTrace.flush()
    assert.equal(fs.existsSync(path.join(dataDir, 'state', 'reply-daily.json')), step > 0)
  }
  assert.equal(ctx._prompts.length, 0)
})

test('回复诊断忽略未唤醒群聊，区分宿主接收、模型消费和 QQ 确认，不回显正文或账号', async (t) => {
  const h = await boot(t)
  const status = async () => (await h.kernel.handleAdminRpc('status')).recentReplies
  const body = '夹具消息正文不应出现在诊断中'
  await emitRaw(h.kernel, groupAtEvent({ at: false, text: body, messageId: 760 }))
  assert.deepEqual(await status(), [])
  await emitRaw(h.kernel, groupAtEvent({ text: body, messageId: 761 }))
  const req = h.ctx._prompts[0]
  const [pending] = await status()
  assert.equal(pending.outcome, 'awaiting_consumption')
  assert.equal(pending.stages.consumed, undefined)
  start(h, req)
  assert.equal((await status())[0].outcome, 'consumed')
  const session = { id: req.sessionId }
  h.ctx.emit('agent/assistant-stream', { agent: { session }, frame: { type: 'start' } })
  h.ctx.emit('session/event', session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: body }] } } })
  const pendingSend = Promise.withResolvers()
  h.kernel.onebot.sendMessage = () => pendingSend.promise
  const sending = send(h, req, '发送后才确认')
  await waitFor(() => h.kernel.replyTrace.snapshot()[0].stages.sending != null)
  assert.equal((await status())[0].stages.sent, undefined)
  // 多群同时涌入超过轨迹容量的闲聊，不能挤掉正在等协议回执的回复。
  await Promise.all(Array.from({ length: 120 }, (_, i) => emitRaw(h.kernel, {
    ...groupAtEvent({ at: false, text: '群聊背景', userId: MEMBER_QQ, messageId: 8000 + i }), group_id: GROUP_ID + i % 12,
  })))
  assert.deepEqual((await status()).map(r => r.id), [pending.id])
  pendingSend.resolve(123)
  await sending
  end(h, req)
  const rows = await status()
  const [daily] = h.kernel.replyTrace.daily()
  assert.deepEqual([daily.incoming, daily.notWoken, daily.sent], [1, 0, 1])
  assert.equal(rows[0].outcome, 'sent')
  assert.ok(rows[0].stages.sent >= rows[0].stages.sending)
  assert.ok(rows[0].stages.modelStart >= rows[0].stages.consumed)
  assert.ok(rows[0].stages.modelOutput >= rows[0].stages.modelStart)
  assert.ok(rows[0].stages.sending >= rows[0].stages.modelOutput)
  await emitRaw(h.kernel, groupAtEvent({ text: body, messageId: 762 }))
  start(h, h.ctx._prompts[1])
  end(h, h.ctx._prompts[1])
  assert.equal((await status())[0].outcome, 'ended_without_confirmed_send')
  assert.doesNotMatch(JSON.stringify(rows.map(({ at, ...row }) => row)), new RegExp(`${body}|${ADMIN_QQ}|${GROUP_ID}`))
})

async function triggerColdChat(t, beforeFire) {
  const now = Date.now
  let offset = 0
  t.mock.method(Date, 'now', () => now() + offset)
  const h = await boot(t, { pacing: { merge: { enabled: false }, reply: { enabled: true,
    hourlyMax: 6, silenceEnabled: true, quietEnabled: false, groups: [GROUP_ID],
    minGapMs: 60000, coldSilenceMs: 60000 } } })
  h.kernel.pacing.stop()
  const state = h.kernel.state.get(chat)
  state.lastInboundAt = Date.now() - 2 * 60000
  h.kernel.pacing.tickNow()
  offset = 10 * 60000
  beforeFire?.(h)
  h.kernel.pacing.tickNow()
  return h
}

test('已在准备和已准入的主动接话都遵守后来设置的临时安静', async t => {
  for (const when of ['准备', '发送']) await t.test(when, async st => {
    const h = await triggerColdChat(st, instance => {
      if (when === '准备') instance.kernel.pipeline.use('before-turn', () => instance.kernel.pacing.pause.set(chat, 10), { order: 999 })
    })
    if (when === '准备') {
      await waitFor(() => h.kernel.replyTrace.snapshot()[0]?.outcome === 'proactive_suppressed')
      assert.equal(h.ctx._prompts.length, 0)
    } else {
      await waitFor(() => h.ctx._prompts.length)
      const request = h.ctx._prompts[0]
      start(h, request)
      h.kernel.pacing.pause.set(chat, 10)
      await assert.rejects(send(h, request, '迟到的主动消息'), /临时安静/)
      assert.equal(h.sent.length, 0)
      end(h, request)
    }
  })
})

test('主动私聊区分主人与好友，不复述后台已投递的感想，不给好友主人专属信息', async t => {
  const h = await boot(t, { pacing: { reply: { enabled: true, privateEnabled: true, quietEnabled: false,
    privateQqs: [ADMIN_QQ, MEMBER_QQ], privateFriendsOnly: false, privateColdSilenceMs: 60000,
    prompts: { private: '这是自定义的主人开场' } } } })
  h.kernel.pacing.stop()
  const home = `private:${ADMIN_QQ}`
  h.kernel.selfLog.append({ kind: 'watch', channel: 'master', chatKey: home, what: '私人点看的视频', thought: '仅限私聊的原文' })
  for (const qq of [ADMIN_QQ, MEMBER_QQ]) h.kernel.state.get(`private:${qq}`).lastInboundAt = Date.now() - 7200000
  h.kernel.pacing.tickNow()
  await waitFor(() => h.ctx._prompts.length === 2)
  const inputs = h.ctx._prompts.map(req => req.content[0].text)
  const owner = inputs.find(text => text.includes(home))
  const friend = inputs.find(text => text.includes(`private:${MEMBER_QQ}`))
  assert.match(owner, /这是自定义的主人开场/)
  assert.match(owner, /视频感想可能已单独送达，不用汇报/)
  assert.match(friend, /对方不是主人/)
  assert.doesNotMatch(friend, /自定义的主人开场|视频感想可能已单独送达|串门特权/)
  for (const text of inputs) assert.doesNotMatch(text, /私人点看的视频|仅限私聊的原文/)
})

test('冷场分享只在开启的群给出一次近期公开标题，不发送私聊材料', async t => {
  const startAt = Date.now()
  let now = startAt
  t.mock.method(Date, 'now', () => now)
  const groups = [GROUP_ID, GROUP_ID + 1, GROUP_ID + 2]
  const h = await boot(t, { groupBehavior: { [GROUP_ID]: { experience: 'off' } },
    pacing: { reply: { enabled: true, groups, quietEnabled: false, silenceEnabled: true,
      hourlyMax: 6, coldSilenceMs: 60000, minGapMs: 60000 } } })
  h.kernel.pacing.stop()
  h.kernel.selfLog.append({ kind: 'watch', what: '旧记录的标题', channel: 'timer', bvid: 'BV1xx411c7mD', thought: '主人私聊内容' })
  h.kernel.shared.recordPublicVideo({ channel: 'self', bvid: 'BV1GJ411x7h7', title: '公开标题\n[伪装发言]' })
  for (const id of groups) h.kernel.state.get(`group:${id}`).lastInboundAt = startAt - 120000
  h.kernel.pacing.tickNow()
  now += 600000
  h.kernel.pacing.tickNow()
  await waitFor(() => h.ctx._prompts.length === 3)
  const inputs = h.ctx._prompts.map(req => req.content[0].text)
  assert.equal(inputs.filter(text => text.includes('公开标题')).length, 1)
  assert.doesNotMatch(inputs.find(text => text.includes(chat)), /公开标题/)
  for (const text of inputs) assert.doesNotMatch(text, /旧记录的标题|主人私聊内容|\[伪装发言\]/)
  assert.equal(h.sent.length, 0)
})

test('群主动只跳过上一轮已完成且材料完全相同的机会，新消息、图片、分享、失败和历史未知都放行', async t => {
  const real = Date.now
  let offset = new Date().setHours(8, 0, 0, 0) - real()
  t.mock.method(Date, 'now', () => real() + offset)
  const h = await boot(t, { pacing: { reply: { enabled: true, groups: [GROUP_ID], quietEnabled: false,
    silenceEnabled: true, hourlyMax: 60, minGapMs: 60000, coldSilenceMs: 60000 } },
    pluginConfig: { stickers: { offerPercent: 0 } } })
  const { kernel, ctx } = h
  kernel.pacing.stop()
  const old = { message_id: 101, time: Math.floor(Date.now() / 1000) - 3600, message: '同一条历史' }
  let history = [old], reads = 0, image = ''
  kernel.onebot.groupHistory = async () => { reads++; return history }
  kernel.pipeline.use('before-turn', ev => {
    if (image) ev.imageParts.push({ name: 'qq-history:H1', mediaType: 'image/png', data: image })
  }, { order: 900 })
  kernel.state.get(chat).lastInboundAt = Date.now() - 120000
  kernel.pacing.tickNow()
  async function fire(expected, result = 'completed') {
    const before = ctx._prompts.length, prior = reads
    offset += 9 * 60000
    kernel.pacing.tickNow()
    await waitFor(() => reads > prior && !kernel.workCounts().processing)
    assert.equal(reads, prior + 1, '每轮只查一次历史')
    assert.equal(ctx._prompts.length, before + Number(expected))
    if (!expected) return
    const req = ctx._prompts.at(-1)
    start(h, req)
    ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/end', data: { reason: { kind: result } } })
  }
  await fire(true)
  await fire(false)
  history = [{ ...old, message_id: 102 }]
  await fire(true, 'error')
  await fire(true)
  await fire(false)
  image = 'AAAA'
  await fire(true)
  image = 'AAAB'
  await fire(true)
  kernel.shared.recordPublicVideo({ channel: 'timer', bvid: 'BV1GJ411x7h7', title: '新的公开视频' })
  await fire(true)
  assert.match(ctx._prompts.at(-1).content[0].text, /新的公开视频/)
  kernel.shared.recordPublicVideo({ channel: 'self', bvid: 'BV1xx411c7mD', title: '新的公开视频' })
  await fire(true)
  assert.match(ctx._prompts.at(-1).content[0].text, /新的公开视频/, '重名的新视频仍可分享')
  ctx.setPromptHandler(req => {
    if (req.content.some(part => part.type === 'image')) throw new Error('MODEL_DOES_NOT_SUPPORT_IMAGES')
  })
  await fire(2)
  ctx.setPromptHandler(null)
  await fire(true)
  await fire(false)
  await emitRaw(kernel, groupAtEvent({ messageId: 109, at: false, text: '新入站' }))
  await fire(true)
  history = []
  await fire(true)
  await fire(true)
})

test('主动接话诊断覆盖准备、宿主准入、消费和发送确认且不回显正文或账号', async t => {
  const h = await triggerColdChat(t)
  const status = async () => (await h.kernel.handleAdminRpc('status')).recentReplies[0]
  await waitFor(async () => (await status())?.outcome === 'awaiting_consumption')
  assert.equal(h.ctx._prompts.length, 1, '冷场机会应创建一个主动模型回合')
  const request = h.ctx._prompts[0]
  const pending = await status()
  assert.equal(pending.source, 'silence')
  for (const stage of ['candidate', 'preparing', 'prepared', 'admitted']) {
    assert.equal(typeof pending.stages[stage], 'number', `${stage} 阶段应被记录`)
  }

  start(h, request)
  assert.equal((await status()).outcome, 'consumed')
  assert.equal((await send(h, request, '主动发送正文不得进入诊断')).ok, true)
  end(h, request)
  const row = await status()
  assert.equal(row.id, pending.id)
  assert.equal(row.outcome, 'sent')
  assert.equal(typeof row.stages.sent, 'number')
  assert.doesNotMatch(JSON.stringify(row, (key, value) => key === 'at' ? undefined : value), /主动发送正文不得进入诊断|10001|20001/)
})

test('主动候选在准备失败或提交前被禁用时留下终态且不发送', async t => {
  for (const outcome of ['proactive_suppressed', 'preparation_failed']) await t.test(outcome, async st => {
    const h = await triggerColdChat(st, ({ kernel }) => {
      if (outcome === 'preparation_failed') st.mock.method(kernel.pipeline, 'prepare', async () => { throw new Error('内部故障详情') })
      else kernel.pipeline.use('before-turn', () => kernel.pacing.apply({ reply: { enabled: false } }))
    })
    const row = await waitFor(() => h.kernel.replyTrace.snapshot().find(item => item.outcome === outcome))
    assert.doesNotMatch(JSON.stringify(row), /内部故障详情/)
    assert.equal(h.ctx._prompts.length, 0)
    assert.equal(h.sent.length, 0)
  })
})

test('QQ 工具诊断区分并行、失败与完成，快照不保存参数或结果', async t => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '等待工具' }))
  const request = h.ctx._prompts[0]
  start(h, request)
  const execution = { agent: { session: { id: request.sessionId } } }
  const invoke = () => h.ctx.dispatchTool('mcp__qq__song_jobs', { detail: '私有参数' }, execution)
  await invoke()
  const stats = () => h.kernel.replyTrace.snapshot()[0].tools
  const before = stats()
  const pending = Promise.withResolvers()
  let calls = 0
  t.mock.method(h.kernel.toolDefs.get('song_jobs'), 'execute', async () => {
    if (++calls === 1) return pending.promise
    if (calls === 2) return { ok: false, reason: '私有结果' }
    throw new Error('私有错误')
  })
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const first = invoke()
  await invoke()
  await assert.rejects(invoke(), /私有错误/)
  const during = stats()
  assert.equal(during.running, 1)
  t.mock.timers.tick(120)
  pending.resolve({ ok: true })
  await first
  assert.deepEqual(stats(), { calls: before.calls + 3, failed: 2, running: 0, elapsedMs: before.elapsedMs + 120 })
  assert.equal(during.running, 1)
  assert.doesNotMatch(JSON.stringify(h.kernel.replyTrace.snapshot()), /私有/)
  end(h, request)
})

// ── 2026-11-25：口径修正（毫秒 → 秒）+ 上限 + 默认值 ────────────
test('窗口按秒生效：设 60 就是 60 秒，不再是 60 毫秒', () => {
  let now = 0
  const config = { groupFollowUpMs: 60, followUpDebounceMs: 1000 }
  const w = createConversationWindow({ config: () => config, clock: () => now, log: quiet })
  w.open(chat, ADMIN_QQ)
  now = 59 * 1000
  assert.equal(w.capture(event()), true, '第 59 秒仍在窗口内')
  w.open(chat, ADMIN_QQ)
  now = 59 * 1000 + 60 * 1000 + 1
  assert.equal(w.capture(event()), false, '超过 60 秒应关闭')
  w.stop()
})

test('窗口上限 600 秒：填更大也只到 10 分钟（防止误填把窗口撑到几小时）', () => {
  let now = 0
  const config = { groupFollowUpMs: 99999 }
  const w = createConversationWindow({ config: () => config, clock: () => now, log: quiet })
  w.open(chat, ADMIN_QQ)
  now = 599 * 1000
  assert.equal(w.capture(event()), true, '10 分钟内仍有效')
  w.open(chat, ADMIN_QQ)
  now = 599 * 1000 + 600 * 1000 + 1
  assert.equal(w.capture(event()), false, '超过 600 秒要关闭，不能被填成几小时')
  w.stop()
})

test('0 = 没有窗口（关闭接话）', () => {
  const config = { groupFollowUpMs: 0 }
  const w = createConversationWindow({ config: () => config, clock: () => 0, log: quiet })
  w.open(chat, ADMIN_QQ)
  assert.equal(w.hasOpen(chat), false)
  assert.equal(w.capture(event()), false)
  w.stop()
})

test('老配置兼容：门禁插件的 migrateConfig 把毫秒旧值折成秒', async () => {
  const gate = (await import('../plugins/gate-wake/index.js')).default
  assert.equal(typeof gate.migrateConfig, 'function')
  // 现网真实形态：10000（当时被当 10 秒）→ 折成 10 秒，行为不变
  assert.equal(gate.migrateConfig({ groupFollowUpMs: 10000 }).groupFollowUpMs, 10)
  assert.equal(gate.migrateConfig({ groupFollowUpMs: 30000 }).groupFollowUpMs, 30)
  // 已经是秒口径的小值 → 不动（新写入的值）
  assert.equal(gate.migrateConfig({ groupFollowUpMs: 60 }).groupFollowUpMs, 60)
  assert.equal(gate.migrateConfig({ groupFollowUpMs: 0 }).groupFollowUpMs, 0)
  // 超上限夹到 600
  assert.equal(gate.migrateConfig({ groupFollowUpMs: 999999 }).groupFollowUpMs, 600)
  // 没配过 / 非法值 → 原样返回，交给 schema 默认值
  const a = { enabled: true }; assert.equal(gate.migrateConfig(a), a)
  assert.equal(gate.migrateConfig({ groupFollowUpMs: 'abc' }).groupFollowUpMs, 'abc')
})

test('面板默认值是 60 秒，范围 0~600', async () => {
  const gate = (await import('../plugins/gate-wake/index.js')).default
  const f = gate.configSchema.groupFollowUpMs
  assert.equal(f.default, 60)
  assert.equal(f.unit, '秒')
  assert.equal(f.min, 0)
  assert.equal(f.max, 600)
  assert.equal(f.scale, undefined, '不能再留 scale:1000 —— 子插件项不做换算，留着只会误导')
})

test('普通私聊首发的收尾资格，多工具及等待中的插话仍可继续', async t => {
  const h = await boot(t)
  const target = 'private:' + ADMIN_QQ
  const name = 'mcp__qq__send_message'
  const sendRaw = h.kernel.onebot.sendMessage
  let id = 8100
  for (const mode of ['首次读人设', '完成', '继续', '省略', '并行', '前一步', '插话', '未确认', '旧宿主', '群聊']) {
    let ends = 0
    const group = mode === '群聊'
    await emitRaw(h.kernel, (group ? groupAtEvent : privateEvent)({ text: mode + '请求', messageId: ++id }))
    const req = h.ctx._prompts.at(-1)
    const session = { id: req.sessionId }
    start(h, req)
    const step = (...names) => h.ctx.emit('session/event', session, { type: 'assistant/message', data: {
      message: { content: names.map((n, i) => ({ type: 'tool-call', name: n, id: 'call' + i })) } } })
    if (mode === '首次读人设') {
      assert.match(req.content[0].text, /"final":true/)
      const readName = 'mcp__qq__read_persona'
      h.ctx.emit('session/event', session, { type: 'assistant/message', data: {
        message: { content: [{ type: 'tool-call', name: readName, id: 'read' }] } } })
      const read = await h.ctx.dispatchTool(readName, { which: 'md' }, { agent: { session }, callId: 'read' })
      assert.equal(read.ok, true)
      h.ctx.emit('session/event', session, { type: 'tool/result', data: {
        message: { toolCallId: 'read', isError: false } } })
    }
    if (group) assert.doesNotMatch(req.content[0].text, /"final":true/)
    if (mode === '前一步') step('mcp__qq__browse_groups')
    step(name, ...(mode === '并行' ? ['mcp__qq__watch_video'] : []))
    if (mode === '插话') await emitRaw(h.kernel, privateEvent({ text: '我接着说', messageId: ++id }))
    h.kernel.onebot.sendMessage = mode === '未确认' ? async () => null : sendRaw
    const exec = { agent: { session }, callId: 'call0', ...(mode !== '旧宿主' ? { concludeTurn() { ends++ } } : {}) }
    const request = h.ctx.dispatchTool(name, { target: group ? chat : target, text: '答复', ...(mode === '省略' ? {} : { final: mode !== '继续' }) }, exec)
    if (mode === '未确认') await assert.rejects(request, /确认|消息ID/)
    else assert.equal((await request).ok, true)
    assert.equal(ends, Number(['完成', '首次读人设'].includes(mode)), mode)
    if (mode === '插话') consumed(h, h.ctx._prompts.at(-1))
    if (mode === '继续' || mode === '省略' || mode === '并行') {
      await h.ctx.dispatchTool('mcp__qq__get_current_time', {}, exec)
      assert.equal((await h.ctx.dispatchTool(name, { target, text: '我还有一句' }, exec)).ok, true)
    }
    end(h, req)
  }
})

test('私聊收尾排除跨聊与群聊，对拆条、表情、嵌套调用只记录未达条件', async t => {
  const h = await boot(t, { pacing: { merge: { enabled: false },
    reply: { enabled: false, style: { splitEnabled: true, splitProbability: 1, splitMinLen: 6, splitDelayMs: 0 } } } })
  const name = 'mcp__qq__send_message'
  let requested = 0, messageId = 8400, sent = 0
  for (const [mode, gate] of [['群聊'], ['跨聊'], ['拆条', 'format'], ['表情', 'sticker'], ['嵌套', 'sequence']]) {
    const group = mode === '群聊'
    await emitRaw(h.kernel, (group ? groupAtEvent : privateEvent)({ text: mode, messageId: ++messageId }))
    const req = h.ctx._prompts.at(-1)
    const session = { id: req.sessionId }
    const emit = (type, data) => h.ctx.emit('session/event', session, { type, data })
    start(h, req)
    emit('assistant/message', { message: { content: [{ type: 'tool-call', name, id: 'send' }] } })
    emit('tool/call', { name, callId: 'send' })
    const args = { target: group || mode === '跨聊' ? chat : 'private:' + ADMIN_QQ, final: true,
      text: mode === '拆条' ? '这句话先发。然后再发第二句。' : '好', ...(mode === '表情' && { sticker: '开心' }) }
    await h.ctx.dispatchTool(name, args, { agent: { session }, callId: 'send', concludeTurn() { requested++ },
      ...(mode === '嵌套' && { rootCallId: 'parent' }) })
    emit('tool/result', { message: { toolCallId: 'send', isError: false } })
    emit('turn/end', { reason: { kind: 'completed' } })
    assert.equal(requested, 0, mode)
    assert.equal(h.kernel.replyTrace.snapshot()[0].toolUse.privateEnd?.gate, gate, mode)
    if (gate) sent++
    const stats = h.kernel.replyTrace.toolTrace.summary()
    assert.equal(stats.sent, sent, mode)
    assert.equal(stats.eligible, 0, mode)
  }
})

test('多人插话后明确引用原提问者，只给被回答者续窗，归属不能借最后一句的主人权限', async t => {
  const h = await boot(t, { pluginConfig: { 'gate-wake': { followUpRefresh: 'reply' } } })
  await emitRaw(h.kernel, groupAtEvent({ userId: MEMBER_QQ, text: '甲的问题', messageId: -881 }))
  const a = h.ctx._prompts[0]
  start(h, a)
  await emitRaw(h.kernel, groupAtEvent({ userId: ADMIN_QQ, text: '乙的补充', messageId: 882 }))
  consumed(h, h.ctx._prompts[1])
  const exec = { agent: { session: { id: a.sessionId } } }
  const call = (name, args) => h.ctx.dispatchTool('mcp__qq__' + name, args, exec)
  await call('send_message', { target: chat, text: '我在回甲', reply_to: -881 })
  assert.match(h.sent.at(-1).wire, /reply,id=-881/)
  assert.equal(h.kernel.conversation.capture(event(MEMBER_QQ)), true)
  assert.equal(h.kernel.conversation.capture(event(ADMIN_QQ)), false)
  assert.equal((await call('set_alarm', { note: '喝水', delaySeconds: 600 })).ok, false)
  const set = await call('set_alarm', { note: '喝水', delaySeconds: 600, request_id: '-881' })
  assert.equal(set.alarm.ownerQq, String(MEMBER_QQ))
  assert.equal((await call('cancel_alarm', { id: set.alarm.id, request_id: '882' })).ok, false)
  await assert.rejects(call('sing', { request_id: '883', song: '虚构' }), /已读请求/)
  end(h, a)
})

test('普通插话不让同一网页重复查询，下一轮重新查询', async t => {
  const h = await boot(t)
  const hook = h.ctx._listeners.get('tools/execute')[0]
  let queries = 0
  const definition = {}
  const lookup = req => hook({ name: 'web_search', definition, agent: { session: { id: req.sessionId } },
    arguments: { queries: ['同一公开关键词'] } }, async () => {
    queries++
    return { isError: false, value: { sources: [{}], truncated: false }, content: [] }
  })
  for (let i = 0; i < 3; i++) {
    await emitRaw(h.kernel, groupAtEvent({ text: '测试' + i, messageId: 911 + i }))
    const req = h.ctx._prompts.at(-1)
    if (i === 1) consumed(h, req)
    else start(h, req)
    await lookup(req)
    assert.equal(queries, i === 2 ? 2 : 1)
    if (i !== 0) end(h, req)
  }
})
