import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { writeJsonFileSync } from '../platform/atomic.js'
import { bootKernel, tmpDir, emitRaw, groupAtEvent, ADMIN_QQ, GROUP_ID, MEMBER_QQ } from './helpers.mjs'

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
