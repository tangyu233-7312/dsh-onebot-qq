import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { writeJsonFileSync } from '../platform/atomic.js'
import { DeliveryError } from '../kernel/onebot-adapter.js'
import { bootKernel, tmpDir, emitRaw, groupAtEvent, privateEvent, ADMIN_QQ, GROUP_ID, MEMBER_QQ } from './helpers.mjs'

const chatKey = 'group:' + GROUP_ID
async function boot(t, { scope = chatKey, owner = String(ADMIN_QQ) } = {}) {
  const dataDir = tmpDir('alarm-boundary'), now = Date.now()
  writeJsonFileSync(path.join(dataDir, 'state', 'alarms.json'), { version: 1, alarms: [
    { id: 'due', chatKey: scope, ownerQq: owner, note: '提醒喝水', dueAt: now - 10,
      status: 'scheduled', version: 1, depth: 0, createdAt: now, updatedAt: now },
    { id: 'later', chatKey: scope, ownerQq: owner, note: '后面的提醒', dueAt: now + 300000,
      status: 'scheduled', version: 1, depth: 0, createdAt: now, updatedAt: now },
  ] })
  const h = await bootKernel({ dataDir, config: {
    pacing: { merge: { enabled: false }, reply: { enabled: false } },
    pluginConfig: { 'persona-voice': { splitReplyEnabled: false }, 'link-parser': { enabled: false } },
  } })
  h.kernel.onebot.health = () => ({ linked: true, qqLoggedIn: true })
  t.after(() => { h.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }) })
  return h
}
function consume(h, req, start = false) {
  if (start) h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
  h.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
}
const finish = (h, req) => h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/end' })
const execute = (h, req, name, args) => h.ctx.dispatchTool('mcp__qq__' + name, args,
  { agent: { session: { id: req.sessionId } } })

const dm = 'private:' + ADMIN_QQ
const reply = id => ({ type: 'reply', data: { id: String(id) } })
const set = { note: '核对安排', delaySeconds: 60 }
const remind = { target: dm, text: '到时间了，记得核对安排。', reply_to: 777 }
const quoteRequest = () => {
  const raw = { ...privateEvent({ messageId: 801, text: '一分钟后提醒我核对这个' }), sub_type: 'friend' }
  raw.message.unshift(reply(-210))
  return raw
}
async function quotedAlarm(t, { original = {}, modify, steer = false, batch = false, restart = false, update } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const source = { message_type: 'private', message_id: -210, sender: { user_id: ADMIN_QQ },
    time: Math.floor(Date.now() / 1000) - 40, message: '课表原文只应出现在设钟轮', ...original }
  const dataDir = tmpDir('alarm-quote')
  const start = async () => {
    const h = await bootKernel({ dataDir, config: { pacing: { merge: { enabled: batch, privateWindowMs: batch ? 1000 : 0 } }, pluginConfig: {
      alarms: { pollSeconds: 30 }, 'link-parser': { enabled: false },
    } } })
    h.kernel.onebot.health = () => ({ linked: true, qqLoggedIn: true })
    h.kernel.onebot.msgById = async id => Number(id) === -210 ? source : null
    return h
  }
  let h = await start()
  t.after(() => h.dispose())
  const raw = quoteRequest()
  modify?.(raw)
  if (batch) await emitRaw(h.kernel, { ...privateEvent({ messageId: 800, text: '还要记得别的事' }), sub_type: 'friend' })
  await emitRaw(h.kernel, raw)
  if (batch) {
    assert.equal(h.ctx._prompts.length, 0)
    const submitted = Promise.withResolvers()
    h.ctx.setPromptHandler(() => submitted.resolve())
    h.kernel.pacing.flush(dm)
    await submitted.promise
    assert.match(h.ctx._prompts[0].content[0].text, /还要记得别的事[\s\S]*核对这个/)
  }
  const req = h.ctx._prompts[0]
  consume(h, req, true)
  if (steer) {
    await emitRaw(h.kernel, privateEvent({ messageId: 802, text: '再补一句' }))
    consume(h, h.ctx._prompts.at(-1))
  }
  const made = await execute(h, req, 'set_alarm', { ...set, reply_to: 777, quote: { id: 777 } })
  assert.ok(made.ok)
  assert.equal(made.alarm.quote, undefined)
  assert.doesNotMatch(fs.readFileSync(path.join(dataDir, 'state', 'alarms.json'), 'utf8'), /课表原文/)
  if (update) assert.ok((await execute(h, req, 'update_alarm', { id: made.alarm.id, ...update })).ok)
  finish(h, req)
  if (restart) { await h.dispose(); h = await start() }
  t.mock.timers.tick((update?.delaySeconds ?? 60) * 1000)
  await h.kernel.shared.alarms.tick()
  const alarm = h.ctx._prompts.at(-1)
  assert.doesNotMatch(JSON.stringify(alarm.content), /课表原文/)
  consume(h, alarm, true)
  assert.equal(h.kernel.turnBySession.get(alarm.sessionId)?.alarmId, made.alarm.id)
  return { ...h, source, alarm, send: () => execute(h, alarm, 'send_message', remind) }
}

test('单条好友私聊设钟经改期和重启后仍引用直接原消息，忽略模型号码，只投递一次', async t => {
  const h = await quotedAlarm(t, { update: { delaySeconds: 120 }, restart: true })
  const lookups = []
  h.kernel.onebot.msgById = async id => { lookups.push(id); return h.source }
  await assert.rejects(execute(h, h.alarm, 'speak', { text: '核对' }), /send_message/)
  await h.send()
  assert.deepEqual(lookups, [-210])
  assert.deepEqual(h.sent, [{ kind: 'msg', target: dm, wire: '[CQ:reply,id=-210] ' + remind.text }])
  await assert.rejects(h.send(), /闹钟/)
  assert.equal(h.sent.length, 1)
})

test('引用机器人发给本人的消息时，须能核实收件人，只挂直接原话', async t => {
  for (const target of [ADMIN_QQ, MEMBER_QQ, null]) await t.test(String(target), async t => {
    const h = await quotedAlarm(t, { original: { sender: { user_id: 999999 }, target_id: target,
      message: [reply(-211), { type: 'text', data: { text: '这句才是原话' } }] } })
    await h.send()
    assert.deepEqual(h.sent.map(row => row.wire), [(target === ADMIN_QQ ? '[CQ:reply,id=-210] ' : '') + remind.text])
  })
})

test('设钟时来源不唯一或改了事项，到点不借用其他引用或模型提供的号码', async t => {
  for (const [label, opts] of [
    ['未引用', { modify: raw => raw.message.shift() }],
    ['重复引用段', { modify: raw => raw.message.unshift(reply(-211)) }],
    ['私聊临时通道', { modify: raw => { raw.sub_type = 'group' } }],
    ['插话混入', { steer: true }],
    ['多条合批', { batch: true }],
    ['来源缺少时间', { original: { time: undefined } }],
    ['改了提醒内容', { update: { note: '另一件事', delaySeconds: 60 } }],
  ]) await t.test(label, async t => {
    const h = await quotedAlarm(t, opts)
    let queries = 0
    h.kernel.onebot.msgById = async () => { queries++; return h.source }
    await h.send()
    assert.equal(queries, 0)
    assert.deepEqual(h.sent.map(item => item.wire), [remind.text])
  })
})

test('私聊到点重查同一条原消息，归属或版本不符、撤回、超时及关闭都退回单条普通文字', async t => {
  for (const [label, patch] of [
    ['不同好友', { sender: { user_id: MEMBER_QQ } }], ['另一条消息', { message_id: 233 }],
    ['同号但时间变了', { time: 1 }], ['缺失原始号码', { message_id: null }],
    ['群消息', { message_type: 'group', group_id: GROUP_ID }], ['协议异常'], ['超时'], ['关闭'], ['撤回'], ['重置'],
  ]) await t.test(label, async t => {
    const h = await quotedAlarm(t)
    if (label === '关闭') assert.ok((await h.kernel.handleAdminRpc('set', { key: 'alarms.quotePrivate', value: false })).ok)
    if (label === '重置') h.kernel.shared.cancelPendingReplies(dm, { reset: true })
    if (label === '撤回') await emitRaw(h.kernel, { post_type: 'notice', notice_type: 'friend_recall', user_id: ADMIN_QQ, message_id: -210 })
    h.kernel.onebot.msgById = async () => {
      if (label === '协议异常') throw Error('读取失败')
      if (label === '超时') return new Promise(() => {})
      return { ...h.source, ...patch }
    }
    await h.send()
    assert.deepEqual(h.sent, [{ kind: 'msg', target: dm, wire: remind.text }])
  })
})

test('已引用的提醒未获确认不重放，明确拒绝后纠正不重复挂引用', async t => {
  for (const rejected of [false, true]) await t.test(rejected ? '明确拒绝' : '未确认', async t => {
    const h = await quotedAlarm(t)
    const sends = []
    h.kernel.onebot.sendMessage = async (_, wire) => {
      sends.push(wire)
      if (sends.length > 1) return 888
      if (rejected) throw new DeliveryError('拒绝', { outcome: 'rejected' })
      return null
    }
    await assert.rejects(h.send())
    if (rejected) await h.send()
    else await assert.rejects(h.send(), /闹钟/)
    assert.match(sends[0], /CQ:reply,id=-210/)
    assert.deepEqual(sends.slice(1), rejected ? [remind.text] : [])
  })
})

test('原消息复核期间撤回只脱钩，取消则不发送', async t => {
  for (const cancel of [false, true]) await t.test(cancel ? '取消' : '撤回', async t => {
    const h = await quotedAlarm(t)
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    h.kernel.onebot.msgById = () => { started.resolve(); return release.promise }
    const pending = h.send()
    await started.promise
    if (cancel) h.kernel.shared.alarms.cancel({ id: h.kernel.shared.alarms.snapshot()[0].id },
      { chatKey: dm, participants: [String(ADMIN_QQ)] })
    else await emitRaw(h.kernel, { post_type: 'notice', notice_type: 'friend_recall', user_id: ADMIN_QQ, message_id: -210 })
    release.resolve(h.source)
    if (cancel) await assert.rejects(pending, /闹钟/)
    else await pending
    assert.deepEqual(h.sent.map(item => item.wire), cancel ? [] : [remind.text])
  })
})

test('自主私聊无请求者时仍按真实会话对象检查好友门禁', async t => {
  const h = await boot(t, { scope: 'private:' + MEMBER_QQ, owner: '0' })
  h.kernel.state.privateFriendGate = { at: Date.now(), ids: new Set([ADMIN_QQ]), failedAt: 0 }
  await h.kernel.shared.alarms.tick()
  assert.equal(h.ctx._prompts.length, 0)
  assert.equal(h.kernel.shared.alarms.snapshot().find(a => a.id === 'due').status, 'blocked')
})

test('用户正在处理时延后闹钟；用户结束后独立唤醒，不混入steer', async t => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '请先回答当前问题', messageId: 101 }))
  const human = h.ctx._prompts[0]; consume(h, human, true)
  await h.kernel.shared.alarms.tick()
  assert.equal(h.ctx._prompts.length, 1)
  assert.equal(h.kernel.shared.alarms.snapshot().find(a => a.id === 'due').status, 'scheduled')
  await execute(h, human, 'send_message', { target: chatKey, text: '这是当前问题的回答' })
  finish(h, human)
  await h.kernel.shared.alarms.tick()
  const alarm = h.ctx._prompts.at(-1)
  assert.equal(h.ctx._prompts.length, 2)
  assert.equal(alarm.mode, 'queue')
  consume(h, alarm, true)
  assert.equal(h.kernel.turnBySession.get(alarm.sessionId).alarmId, 'due')
})

test('提醒pending或运行时用户输入排下一轮，取消回执正常发送且不继承alarm身份', async t => {
  const h = await boot(t)
  await h.kernel.shared.alarms.tick()
  const alarm = h.ctx._prompts[0]; consume(h, alarm, true)
  await emitRaw(h.kernel, groupAtEvent({ text: '不用提醒后面的事项了', messageId: 102 }))
  const human = h.ctx._prompts.at(-1)
  assert.equal(human.mode, 'queue')
  await execute(h, alarm, 'send_message', { target: chatKey, text: '喝水的时间到了。' })
  finish(h, alarm); consume(h, human, true)
  assert.equal(h.kernel.turnBySession.get(human.sessionId).alarmId, undefined)
  const cancelled = await execute(h, human, 'cancel_alarm', { id: 'later' })
  assert.equal(cancelled.alarm.status, 'cancelled')
  await execute(h, human, 'send_message', { target: chatKey, text: '后面的提醒已经关掉了。' })
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1].wire, /已经关掉/)
})

test('宿主意外强制混合消费时，两个顺序都不丢取消门禁、不发送旧提醒', async t => {
  for (const alarmFirst of [true, false]) {
    const h = await boot(t)
    await h.kernel.shared.alarms.tick()
    const alarm = h.ctx._prompts[0]
    await emitRaw(h.kernel, groupAtEvent({ text: '不用提醒了', messageId: 103 }))
    const human = h.ctx._prompts.at(-1)
    consume(h, alarmFirst ? alarm : human, true)
    consume(h, alarmFirst ? human : alarm)
    assert.equal(h.kernel.turnBySession.get(alarm.sessionId)._alarmConflict, true)
    assert.equal((await execute(h, human, 'cancel_alarm', { id: 'due' })).ok, true)
    await assert.rejects(execute(h, human, 'send_message', { target: chatKey, text: '已经取消的旧提醒' }), /混合|混入/)
    assert.equal(h.sent.length, 0)
  }
})

test('QQ内核实际挂接网页策略：同轮重复只执行一次，闲聊不注入补查提示', async t => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '下午好呀', messageId: 104 }))
  const req = h.ctx._prompts[0]; consume(h, req, true)
  assert.doesNotMatch(req.content[0].text, /联网补查/)
  const hooks = h.ctx._listeners.get('tools/execute') || []
  assert.equal(hooks.length, 1)
  let calls = 0
  const exec = { name: 'web_fetch', arguments: { url: 'https://example.test/guide' }, agent: { session: { id: req.sessionId } } }
  const next = async () => { calls++; return { isError: false, value: {
    url: exec.arguments.url, statusCode: 200, body: { kind: 'text', content: '官方正文' }, truncated: false,
  } } }
  await hooks[0](exec, next); await hooks[0](exec, next)
  assert.equal(calls, 1)
  finish(h, req)
  await emitRaw(h.kernel, groupAtEvent({ text: '请联网搜索OneBot官方资料', messageId: 105 }))
  assert.match(h.ctx._prompts.at(-1).content[0].text, /文档参考：OneBot v11/)
  assert.doesNotMatch(h.ctx._prompts.at(-1).content[0].text, /联网补查|web_search|web_fetch/)
})
