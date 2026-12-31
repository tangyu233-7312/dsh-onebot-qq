import test from 'node:test'
import assert from 'node:assert/strict'
import { ADMIN_QQ, GROUP_ID, MEMBER_QQ, bootKernel, emitRaw, groupAtEvent, privateEvent } from './helpers.mjs'
import { OneBotAdapter } from '../kernel/onebot-adapter.js'
import { normalizeEvent } from '../kernel/format.js'
import { appendQuotedMessage } from '../kernel/quoted-message.js'
import { createVoiceLines } from '../plugins/voice/lines.js'

const group = 'group:' + GROUP_ID
const self = 999999
const reply = id => ({ type: 'reply', data: { id: String(id) } })
const text = text => ({ type: 'text', data: { text } })
async function setup(t, pluginConfig = {}, extra = {}) {
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false }, reply: { enabled: false } },
    pluginConfig, ...extra } })
  t.after(() => h.dispose())
  h.event = event => emitRaw(h.kernel, event)
  h.turn = async event => {
    const before = h.ctx._prompts.length
    await h.event(event)
    assert.equal(h.ctx._prompts.length, before + 1)
    const p = h.ctx._prompts.at(-1)
    const session = { id: p.sessionId }
    const emit = (type, data) => h.ctx.emit('session/event', session, { type, data })
    emit('turn/start')
    emit('user/message', { source: { rpcId: p.requestId } })
    return { body: p.content[0].text, end: () => emit('turn/end', { reason: { kind: 'completed' } }),
      call: (args, tool = 'send_message', options = {}) => h.ctx.dispatchTool('mcp__qq__' + tool, args,
        { agent: { session }, ...options }) }
  }
  return h
}

test('贴回应只对当轮本群的真实负消息号生效，并发与冷却都不重复，不产生新气泡', async t => {
  const h = await setup(t)
  const calls = []
  h.kernel.onebot._post = async (api, args) => {
    calls.push([api, args])
    return { status: 200, data: { status: 'ok', retcode: 0, data: null } }
  }
  const first = await h.turn(groupAtEvent({ messageId: -31 }))
  const args = { target: group, text: '', reply_to: -31, reaction: '赞' }
  for (const patch of [{ target: 'group:8' }, { reply_to: -32 }, { reaction: '128077' }, { text: '附话' }, { face: '笑哭' }]) {
    assert.equal((await first.call({ ...args, ...patch })).blocked, true)
  }
  assert.equal((await first.call(args, 'send_message', { signal: AbortSignal.abort() })).blocked, true)
  const pair = await Promise.all([first.call(args), first.call(args)])
  assert.equal(pair.filter(r => r.mode === 'reaction').length, 1)
  first.end()
  const next = await h.turn(groupAtEvent({ messageId: -32 }))
  assert.ok((await next.call({ ...args, reply_to: -32 })).blocked)
  next.end()
  const dm = await h.turn(privateEvent({ messageId: -31 }))
  assert.ok((await dm.call({ ...args, target: 'private:' + ADMIN_QQ })).blocked)
  assert.deepEqual(calls, [['set_msg_emoji_like', { message_id: -31, emoji_id: '128077', set: true }]])
  assert.equal(h.sent.length, 0)
})

test('主动戳只认已读消息和真实好友，不借引用换人、混发或触发互戳循环', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await setup(t, { 'private-friend-gate': { replyTempSession: true } })
  const calls = []
  h.kernel.onebot.friendList = async () => [{ user_id: MEMBER_QQ }]
  h.kernel.onebot.poke = OneBotAdapter.prototype.poke
  h.kernel.onebot._post = async (api, params) => {
    calls.push([api, params])
    return { status: 200, data: { status: 'ok', retcode: 0 } }
  }
  const first = await h.turn(groupAtEvent({ messageId: -71, replyTo: 70, userId: MEMBER_QQ }))
  const args = { target: group, text: '', reply_to: -71, poke: true }
  for (const patch of [{ target: 'group:8' }, { reply_to: 70 }, { reaction: '赞' }, { text: '附话' }, { face: '笑哭' }, { sticker: '开心' }]) {
    assert.equal((await first.call({ ...args, ...patch })).blocked, true)
  }
  const pair = await Promise.all([first.call(args), first.call(args)])
  assert.equal(pair.filter(r => r.ok && r.mode === 'poke').length, 1)
  first.end()
  assert.equal(h.kernel.replyTrace.snapshot()[0].outcome, 'sent')
  const pokeBack = () => h.event({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
    group_id: GROUP_ID, user_id: MEMBER_QQ, target_id: self })
  now += 9999
  await pokeBack()
  assert.equal(calls.length, 1)
  assert.equal(h.sent.length, 0)
  now++
  await pokeBack()
  assert.equal(calls.length, 2)
  assert.equal(h.sent.length, 1)
  assert.equal(h.ctx._prompts.length, 1)
  const dm = { ...args, target: 'private:' + MEMBER_QQ, reply_to: 73 }
  const temp = await h.turn({ ...privateEvent({ messageId: 72, userId: MEMBER_QQ }), sub_type: 'group' })
  assert.equal((await temp.call({ ...dm, reply_to: 72 })).blocked, true)
  temp.end()
  const friend = await h.turn({ ...privateEvent({ messageId: 73, userId: MEMBER_QQ }), sub_type: 'friend' })
  assert.equal((await friend.call({ ...dm, reply_to: 72 })).blocked, true)
  assert.equal((await friend.call(dm)).mode, 'poke')
  friend.end()
  // 主人可以私聊，但模拟好友列表中没有主人，不能仅凭消息自报的 friend 通道戳人。
  const owner = await h.turn({ ...privateEvent({ messageId: 74 }), sub_type: 'friend' })
  assert.equal((await owner.call({ ...dm, target: 'private:' + ADMIN_QQ, reply_to: 74 })).blocked, true)
  owner.end()
  const inGroup = ['send_poke', { group_id: GROUP_ID, user_id: MEMBER_QQ }]
  assert.deepEqual(calls, [inGroup, inGroup, ['send_poke', { user_id: MEMBER_QQ }]])
  assert.equal(h.sent.length, 1)
})

test('主动戳遵守群表情权限和热改开关，投递未确认不重试，仍冷却五分钟', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await setup(t, {}, { groupBehavior: { [GROUP_ID + 1]: { sticker: 'off' } } })
  const calls = []
  h.kernel.onebot.poke = async (chat, user) => { calls.push([chat, Number(user)]); return false }
  const args = { target: group, text: '', reply_to: 81, poke: true }
  const closed = await h.turn({ ...groupAtEvent({ messageId: 80 }), group_id: GROUP_ID + 1 })
  assert.equal((await closed.call({ ...args, target: 'group:' + (GROUP_ID + 1), reply_to: 80 })).blocked, true)
  closed.end()
  const late = await h.turn({ ...groupAtEvent({ messageId: 79 }), time: Math.floor(now / 1000) - 1860 })
  assert.equal((await late.call({ ...args, reply_to: 79 })).blocked, true)
  late.end()
  const first = await h.turn(groupAtEvent({ messageId: 81 }))
  h.kernel.onebot.selfId = self + 1
  assert.equal((await first.call(args)).blocked, true)
  h.kernel.onebot.selfId = self
  const enable = value => h.kernel.handleAdminRpc('set', { key: 'gate-wake.activePoke', value })
  assert.ok((await enable(false)).ok)
  assert.equal((await first.call(args)).blocked, true)
  assert.ok((await enable(true)).ok)
  assert.equal((await first.call(args)).ok, false)
  assert.equal((await first.call(args)).blocked, true)
  first.end()
  assert.equal(h.kernel.replyTrace.snapshot()[0].outcome, 'send_unconfirmed')
  now += 299999
  const next = await h.turn(groupAtEvent({ messageId: 82 }))
  assert.equal((await next.call({ ...args, reply_to: 82 })).blocked, true)
  assert.deepEqual(calls, [[group, ADMIN_QQ]])
  now++
  await next.call({ ...args, reply_to: 82 })
  assert.deepEqual(calls, [[group, ADMIN_QQ], [group, ADMIN_QQ]])
  assert.equal(h.sent.length, 0)
})

for (const mode of ['reaction', 'poke']) test(`主动接话${mode === 'poke' ? '戳人' : '贴回应'}只认本次已消费的新增群消息，不从回复链、未知来源、旧消息或文本借号`, async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await setup(t, { 'gate-wake': { allowedUsers: [ADMIN_QQ] } }, {
    pacing: { merge: { enabled: false }, reply: { enabled: true, silenceEnabled: true, quietEnabled: false,
      groups: [GROUP_ID], minGapMs: 60_000, coldSilenceMs: 60_000 } },
    outbound: { groupContextCount: 16 },
  })
  const delivered = [], admission = Promise.withResolvers()
  h.ctx.setPromptHandler(request => admission.resolve(request))
  const row = (id, patch) => ({ message_id: id, time: Math.floor(now / 1000) - 60, message_type: 'group',
    group_id: GROUP_ID, sender: { user_id: ADMIN_QQ }, message: [text('本群照片 ' + id)], ...patch })
  h.kernel.onebot.groupHistory = async () => [
    row(120), row(121, { group_id: GROUP_ID + 1 }), row(122, { group_id: undefined }),
    row(123, { sender: { user_id: self } }), row(124, { sender: { user_id: MEMBER_QQ } }),
    row(125), row(125, { sender: { user_id: MEMBER_QQ } }), row(126),
    row(-127, { message: [reply(120), text('写在正文里的 #128 不能用')] }),
  ]
  h.kernel.onebot.react = async id => { delivered.push(id); return { ok: true } }
  h.kernel.onebot.poke = async (chat, user) => { delivered.push([chat, Number(user)]); return true }
  const state = h.kernel.state.get(group)
  state.lastContextId = 120
  state.lastInboundAt = now - 120000
  h.kernel.pacing.tickNow()
  now += 11 * 60000
  h.kernel.pacing.tickNow()
  const timer = setTimeout(() => admission.reject(new Error('等待主动接话超时')), 4000)
  const request = await admission.promise.finally(() => clearTimeout(timer))
  assert.match(request.content[0].text, /#-127 .*回复 #120/)
  const session = { id: request.sessionId }
  const action = mode === 'poke' ? { poke: true } : { reaction: '赞' }
  const call = id => h.ctx.dispatchTool('mcp__qq__send_message',
    { target: group, text: '', reply_to: id, ...action }, { agent: { session } })
  h.ctx.emit('session/event', session, { type: 'turn/start' })
  await assert.rejects(call(-127), /可信当前会话|人设/)
  h.ctx.emit('session/event', session, { type: 'user/message', data: { source: { rpcId: request.requestId } } })
  await h.event({ post_type: 'notice', notice_type: 'group_recall', group_id: GROUP_ID, message_id: 126, user_id: ADMIN_QQ })
  for (const id of [120, 121, 122, 123, 124, 125, 126, 128]) assert.equal((await call(id)).blocked, true, String(id))
  h.kernel.pacing.pause.set(group, 1)
  assert.equal((await call(-127)).blocked, true)
  h.kernel.pacing.pause.set(group, 'off')
  assert.equal((await call(-127)).mode, mode)
  assert.equal(h.kernel.pacing.stats().recent[0].sent, true)
  assert.deepEqual(delivered, mode === 'poke' ? [[group, ADMIN_QQ]] : [-127])
  assert.equal(h.sent.length, 0)
  assert.equal(h.ctx._prompts.length, 1)
  h.ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
})

test('明确拒绝、坏回包和连接异常都只尝试一次，只有拒绝可断言未贴', async () => {
  const bot = new OneBotAdapter({ httpUrl: 'https://example.invalid' })
  for (const [response, field] of [
    [{ status: 200, data: { status: 'failed', retcode: 1404 } }, 'rejected'],
    [{ status: 200, data: { status: 'ok' } }, 'unknown'],
    [null, 'unknown'],
  ]) {
    let attempts = 0
    bot._post = async () => { attempts++; if (!response) throw new Error('断线'); return response }
    assert.equal((await bot.react(-3, '128077'))[field], true)
    assert.equal(attempts, 1)
  }
})

test('群权限和热改开关在贴之前再次核对，不向协议端提交受限动作', async t => {
  const h = await setup(t, {}, { groupBehavior: { [GROUP_ID]: { sticker: 'off' } } })
  let calls = 0
  h.kernel.onebot.react = async () => { calls++; return { ok: true } }
  const first = await h.turn(groupAtEvent({ messageId: 31 }))
  const args = { target: group, text: '', reply_to: 31, reaction: '赞' }
  assert.equal((await first.call(args)).blocked, true)
  first.end()
  const other = await h.turn({ ...groupAtEvent({ messageId: 32 }), group_id: Number(GROUP_ID) + 1 })
  const edited = await h.kernel.handleAdminRpc('set', { key: 'stickers.groupReactions', value: false })
  assert.ok(edited.ok)
  assert.equal((await other.call({ ...args, target: 'group:' + (Number(GROUP_ID) + 1), reply_to: 32 })).blocked, true)
  assert.equal(calls, 0)
})

test('只接收本群已确认消息的增减反馈，白名单、取消、去重和撤回均生效，通知不唤醒', async t => {
  const h = await setup(t, { 'gate-wake': { allowedUsers: [ADMIN_QQ] } })
  const first = await h.turn(groupAtEvent({ messageId: -1 }))
  const sent = await first.call({ target: group, text: '好' })
  first.end()
  const notice = { post_type: 'notice', notice_type: 'group_msg_emoji_like', sub_type: 'add',
    group_id: GROUP_ID, user_id: ADMIN_QQ, message_id: sent.message_id, likes: [{ emoji_id: '128077', count: 1 }] }
  for (const patch of [{ group_id: GROUP_ID + 1 }, { message_id: -9 }, { user_id: self }, { user_id: 404 }]) {
    await h.event({ ...notice, ...patch })
  }
  await h.event(notice)
  await h.event({ ...notice, sub_type: 'remove' })
  const check = async (messageId, expected) => {
    const turn = await h.turn(groupAtEvent({ messageId, text: '下一条 ' + messageId }))
    assert.equal(turn.body.includes('本群对你消息的表情回应'), !!expected)
    if (expected) assert.ok(turn.body.includes(expected))
    turn.end()
  }
  await check(-2, null)
  await h.event(notice)
  await h.event(notice)
  assert.equal(h.ctx._prompts.length, 2)
  await check(-3, '#' + sent.message_id + ' 赞')
  await check(-4, null)
  await h.event({ ...notice, sub_type: 'remove' })
  await check(-5, '已取消')
  await h.event({ ...notice, notice_type: 'group_recall', user_id: self })
  await h.event(notice)
  await check(-6, null)
  assert.equal(h.sent.length, 1)
})

test('直接引用最多补一层同会话文字，拒绝跨群、跨私聊、循环和附件授权', async () => {
  for (const dm of [false, true]) for (const state of ['ok', 'foreign', 'cycle', 'off']) {
    const event = dm ? privateEvent() : groupAtEvent()
    event.message.unshift(reply(-2))
    const ev = normalizeEvent(event, self, ADMIN_QQ)
    const calls = []
    const onebot = { selfId: self, async msgById(id) {
      calls.push(String(id))
      const foreign = Number(id) === -3 && state === 'foreign'
      const origin = dm ? { message_type: 'private', user_id: foreign ? 33 : ADMIN_QQ }
        : { message_type: 'group', group_id: foreign ? 33 : GROUP_ID }
      return { ...origin, message_id: Number(id), message: Number(id) === -2
        ? [reply(-3), text('直接原话')] : [reply(state === 'cycle' ? -2 : -4), text('上层原话不要超长'),
          { type: 'image', data: { file: '外层图' } }, { type: 'file', data: { file: '外层.txt' } }] }
    } }
    await appendQuotedMessage(ev, { onebot, parentQuoteChars: state === 'off' ? 0 : 4 })
    assert.deepEqual(calls, state === 'off' ? ['-2'] : ['-2', '-3'])
    assert.equal(ev._scratch.quotedBody, '直接原话')
    assert.equal(ev.hint.join('').includes('上层原话…'), state === 'ok')
    assert.equal(ev.images.length, 0)
    assert.equal(ev._scratch.replyFiles, undefined)
  }
})

test('群上文已有被引原话时不再反查或追加一份', async t => {
  const h = await setup(t)
  const source = { ...groupAtEvent({ messageId: -3, text: '原始问题', at: false }), time: Math.floor(Date.now() / 1000) }
  const middle = { ...source, message_id: -2, message: [reply(-3), text('上一句')] }
  h.kernel.onebot.groupHistory = async () => [source, middle]
  const queries = []
  h.kernel.onebot.msgById = async id => { queries.push(Number(id)); return middle }
  const turn = await h.turn(groupAtEvent({ messageId: -1, replyTo: -2 }))
  assert.match(turn.body, /原始问题/)
  assert.doesNotMatch(turn.body, /当时回复的是/)
  assert.deepEqual(queries, [-2])
})

test('语音台词只保留已确认回执，过期、跨群、被撤回和换号后拒绝重演', t => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const bot = { cfg: { ttsEnabled: true, ttsQuoteMinutes: 1 }, selfId: self, prompt: (_, vars) => vars.text }
  const lines = createVoiceLines(bot)
  t.after(() => lines.forget())
  const msg = { target: group, messageId: -42, deliveryOutcome: 'acknowledged' }
  function quote(chatKey = group) {
    const ev = { chatKey, wake: { kind: 'quote' }, hint: [], replyToId: -42, rawSegments: [reply(-42)],
      _scratch: { replyAuthorQq: self, replyRawSegments: [{ type: 'record' }] } }
    lines.describe(ev)
    return ev.hint.join('')
  }
  lines.remember({ ...msg, deliveryOutcome: 'unknown' }, '未确认')
  assert.equal(quote(), '')
  lines.remember(msg, '清晨')
  assert.equal(quote('group:2'), '')
  assert.equal(quote(), '清晨')
  bot.selfId++
  assert.equal(quote(), '')
  bot.selfId--
  now += 60000
  assert.equal(quote(), '')
  lines.remember(msg, '夜色')
  lines.forget(group, -42)
  assert.equal(quote(), '')
})

test('引用已发送的私聊语音可看到纯台词，明确重演时只换语气，撤回后失效', async t => {
  const h = await setup(t, { voice: { ttsEnabled: true, ttsPerTurn: 2, remoteUrl: 'https://example.invalid' } })
  const spoken = []
  t.mock.method(globalThis, 'fetch', async (url, params) => {
    const route = new URL(url).pathname
    if (route === '/health') return { ok: true }
    if (route === '/tts') {
      spoken.push(JSON.parse(params.body).text)
      return { ok: true, text: async () => JSON.stringify({ ok: true, wav: 'AAAA' }) }
    }
    if (route === '/to-silk') return { ok: true, json: async () => ({ ok: true, silk: 'AAAA', seconds: 1 }) }
    throw new Error('模拟服务不支持的操作')
  })
  h.kernel.onebot.sendMedia = async () => -19 - spoken.length
  const first = await h.turn(privateEvent())
  assert.ok((await first.call({ text: '(轻声)天晴啦' }, 'speak')).ok)
  first.end()
  assert.ok((await h.kernel.handleAdminRpc('set', { key: 'stickers.reactionCooldownSec', value: 40 })).ok)
  h.kernel.onebot.msgById = async () => ({ message_type: 'private', sender: { user_id: self },
    message_id: -20, target_id: ADMIN_QQ, message: [{ type: 'record', data: {} }] })
  const event = privateEvent({ messageId: 6032, text: '换个语气' })
  event.message.unshift(reply(-20))
  const next = await h.turn(event)
  assert.match(next.body, /本机语音 -20 的台词.*天晴啦/)
  assert.doesNotMatch(next.body, /轻声/)
  assert.equal((await next.call({ text: '', replay: -21 }, 'speak')).ok, false)
  assert.ok((await next.call({ text: '(得意)', replay: -20 }, 'speak')).ok)
  await h.event({ post_type: 'notice', notice_type: 'friend_recall', user_id: self, message_id: -20 })
  assert.equal((await next.call({ text: '', replay: -20 }, 'speak')).ok, false)
  assert.deepEqual(spoken, ['(轻声)天晴啦', '(得意)天晴啦'])
})
