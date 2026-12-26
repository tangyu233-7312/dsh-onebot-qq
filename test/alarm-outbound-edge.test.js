/** 闹钟完整提醒及逻辑级出站生命周期；不访问真实QQ或模型。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createDeliver, turnStore } from '../kernel/state-pipeline.js'
import { DeliveryError } from '../kernel/onebot-adapter.js'
import { writeJsonFileSync } from '../platform/atomic.js'
import { bootKernel, tmpDir, ADMIN_QQ, GROUP_ID, MEMBER_QQ, waitFor } from './helpers.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const chat = 'group:' + GROUP_ID
const reminder = '喝水时间到了，请先喝半杯水。然后站起来活动一下，别继续久坐。'
const rejected = () => new DeliveryError('协议明确拒绝', { outcome: 'rejected' })
const unknown = () => new DeliveryError('发送结果未确认，请勿重发')
const pause = () => new Promise(resolve => setTimeout(resolve, 30))
const splitConfig = { merge: { enabled: false }, reply: { style: { splitEnabled: true, splitProbability: 1, splitMinLen: 6, splitDelayMs: 0, splitMaxParts: 3 } } }

test('可信闹钟轮在100%拆条配置下仍完整单条提醒，覆盖群@/无@与私聊', async t => {
  const cases = [
    ['群默认@', chat, String(ADMIN_QQ), true],
    ['群关闭@', chat, String(ADMIN_QQ), false],
    ['群自主无请求者', chat, '0', true],
    ['私聊', 'private:' + ADMIN_QQ, String(ADMIN_QQ), true],
  ]
  for (const [name, chatKey, ownerQq, mentionRequester] of cases) await t.test(name, async t => {
    const dataDir = tmpDir('alarm-outbound-edge'), now = Date.now()
    const row = { id: 'alarm-edge-' + name, chatKey, ownerQq, note: '喝水并活动', dueAt: now - 20,
      status: 'scheduled', version: 1, depth: 0, createdAt: now, updatedAt: now }
    writeJsonFileSync(path.join(dataDir, 'state', 'alarms.json'), { version: 1, alarms: [row] })
    const h = await bootKernel({ dataDir, config: { pacing: splitConfig, pluginConfig: { alarms: { minDelaySeconds: 1, mentionRequester } } } })
    t.after(() => { h.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }) })
    h.kernel.onebot.health = () => ({ linked: true, qqLoggedIn: true })
    await h.kernel.shared.alarms.tick()
    const req = h.ctx._prompts.find(req => JSON.stringify(req).includes(row.id))
    assert.ok(req, '必须经过真实闹钟到正式DSH输入的接线')
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
    await h.ctx.dispatchTool('mcp__qq__send_message', { target: chatKey, text: reminder }, { agent: { session: { id: req.sessionId } } })
    await pause()
    assert.equal(h.sent.length, 1, '闹钟不能创建稍后发送而被fired门禁截断的拆条尾句')
    assert.equal(h.sent[0].target, chatKey)
    assert.equal(h.sent[0].wire.replace(/\[CQ:[^\]]+\]\s*/g, ''), reminder, '全部提醒正文须实际发送')
    assert.equal(h.sent[0].wire.includes('[CQ:at,'), chatKey.startsWith('group:') && mentionRequester && ownerQq !== '0')
    assert.equal(h.kernel.shared.alarms.snapshot()[0].status, 'fired')
  })
})

test('普通可信聊天仍可按配置拆条，完整正文不受闹钟例外影响', async t => {
  const h = await bootKernel({ config: { pacing: splitConfig } })
  t.after(() => { h.dispose(); fs.rmSync(h.dataDir, { recursive: true, force: true }) })
  const sid = 'ordinary-alarm-edge-control'
  h.kernel.turnBySession.set(sid, { sessionId: sid, chatKey: chat, participants: [String(MEMBER_QQ)], isMaster: false })
  await h.ctx.dispatchTool('mcp__qq__send_message', { target: chat, text: reminder }, { agent: { session: { id: sid } } })
  await waitFor(() => h.sent.length >= 2, { label: '普通聊天拆条' })
  assert.equal(h.sent.map(row => row.wire).join(''), reminder)
})

test('出站生命周期：文本/媒体确认前先占用一次，回调带可信会话且确认后留档', async t => {
  for (const mode of ['text', 'media']) await t.test(mode, async () => {
    const events = [], tc = { chatKey: chat, alarmId: 'trusted-alarm', alarmVersion: 1 }
    const deliver = createDeliver({ onebot: {
      sendMessage: async () => { events.push('send'); return -81 },
      sendMedia: async () => { events.push('send'); return -81 },
    }, log: quiet, onBeforeSend: rec => {
      assert.equal(rec.target, chat); assert.equal(rec.turnCtx, tc); events.push('before')
    }, onAfterSend: rec => {
      assert.equal(rec.messageId, -81); assert.equal(rec.turnCtx, tc); events.push('after')
    }, onSendFailed: () => events.push('failed') })
    const result = await turnStore.run(tc, () => mode === 'text'
      ? deliver(chat, '提醒正文', { turnCtx: tc })
      : deliver.media(chat, '[CQ:image,file=unused]', '提醒正文'))
    assert.equal(result.deliveryOutcome, 'acknowledged')
    assert.deepEqual(events, ['before', 'send', 'after'])
  })
})

test('本地参数/装饰/长度/CQ校验失败不占用；before拒绝不联网、不误报发送未知', async () => {
  let before = 0, failed = 0, network = 0
  const denial = new Error('闹钟已被另一个发送占用')
  const deliver = createDeliver({ onebot: { sendMessage: async () => { network++; return 82 }, sendMedia: async () => { network++; return 82 } },
    log: quiet, replyMaxLength: 5, longForward: { enabled: false },
    onBeforeSend: () => { before++; throw denial }, onSendFailed: () => failed++ })
  await assert.rejects(() => deliver('bad-target', '正文'), /target/)
  await assert.rejects(() => deliver(chat, ''), /text/)
  await assert.rejects(() => deliver(chat, '超过五个字符的正文'), /超过上限/)
  await assert.rejects(() => deliver.media(chat, 'bad-cq'), /cqBody/)
  assert.deepEqual([before, failed, network], [0, 0, 0])
  await assert.rejects(() => deliver(chat, '正文'), error => error === denial)
  await assert.rejects(() => deliver.media(chat, '[CQ:image,file=unused]'), error => error === denial)
  assert.deepEqual([before, failed, network], [2, 0, 0])
  const blocked = createDeliver({ onebot: {}, log: quiet, outboundHooks: [out => { out.blocked = true }],
    onBeforeSend: () => before++, onSendFailed: () => failed++ })
  await assert.rejects(() => blocked(chat, '正文'), /拦下/)
  assert.deepEqual([before, failed, network], [2, 0, 0])
})

test('出站生命周期：文本/媒体未知只发送一次，failed自身报错不覆盖原发送错误', async t => {
  for (const mode of ['text', 'media']) await t.test(mode, async () => {
    const tc = { chatKey: chat, alarmId: 'trusted-alarm' }, original = unknown(), events = [], warnings = []
    const fail = async () => { events.push('send'); throw original }
    const deliver = createDeliver({ onebot: { sendMessage: fail, sendMedia: fail }, log: { ...quiet, warn: line => warnings.push(line) },
      onBeforeSend: rec => { assert.equal(rec.turnCtx, tc); events.push('before') },
      onSendFailed: (rec, error) => { assert.equal(rec.turnCtx, tc); assert.equal(error, original); events.push('failed'); throw new Error('观察回调失败') },
      onAfterSend: () => events.push('after') })
    await assert.rejects(() => turnStore.run(tc, () => mode === 'text'
      ? deliver(chat, '正文', { turnCtx: tc }) : deliver.media(chat, '[CQ:image,file=unused]')), error => error === original)
    assert.deepEqual(events, ['before', 'send', 'failed'])
    assert.ok(warnings.some(line => line.includes('观察回调失败')))
  })
})

test('卡片明确拒绝后分段共享一次占用，部分确认与原始partial完整交失败回调', async () => {
  const tc = { chatKey: chat, alarmId: 'trusted-alarm' }, events = [], failedErrors = []
  let sentParts = 0
  const deliver = createDeliver({ onebot: {
    sendForward: async () => { events.push('card'); throw rejected() },
    sendMessage: async () => { events.push('part'); if (++sentParts === 2) throw unknown(); return 91 },
  }, log: quiet, replyMaxLength: 12, longForward: { threshold: 2 },
  onBeforeSend: rec => { assert.equal(rec.turnCtx, tc); events.push('before') },
  onAfterSend: rec => { assert.equal(rec.messageId, 91); events.push('ack') },
  onSendFailed: (rec, error) => { assert.equal(rec.turnCtx, tc); failedErrors.push(error); events.push('failed') } })
  await assert.rejects(() => deliver(chat, '甲'.repeat(12) + '乙'.repeat(12) + '丙'.repeat(12), { turnCtx: tc }), error => {
    assert.equal(error, failedErrors[0])
    assert.equal(error.deliveryOutcome, 'partial')
    assert.deepEqual(error.confirmedMessageIds, [91])
    assert.equal(error.deliveryProgress.nextPartIndex, 1)
    return true
  })
  assert.deepEqual(events, ['before', 'card', 'part', 'ack', 'part', 'failed'])
  assert.equal(failedErrors.length, 1)
})

test('媒体协议声称成功但缺ID仍走一次失败回调，不留成功档案', async () => {
  let before = 0, sends = 0, failed = 0, after = 0
  const deliver = createDeliver({ onebot: { sendMedia: async () => { sends++; return null } }, log: quiet,
    onBeforeSend: () => before++, onAfterSend: () => after++, onSendFailed: (_rec, error) => {
      failed++; assert.equal(error.code, 'delivery_unknown'); assert.equal(error.deliveryOutcome, 'accepted_without_id')
    } })
  await assert.rejects(() => deliver.media(chat, '[CQ:image,file=unused]'), error => error.code === 'delivery_unknown')
  assert.deepEqual([before, sends, failed, after], [1, 1, 1, 0])
})

async function mediaAlarm(t, tag, mentionRequester = false) {
  const dataDir = tmpDir('alarm-media-edge'), now = Date.now()
  const row = { id: 'alarm-media-' + tag, chatKey: chat, ownerQq: String(ADMIN_QQ), note: '媒体提醒', dueAt: now - 20,
    status: 'scheduled', version: 1, depth: 0, createdAt: now, updatedAt: now }
  writeJsonFileSync(path.join(dataDir, 'state', 'alarms.json'), { version: 1, alarms: [row] })
  const h = await bootKernel({ dataDir, config: { pacing: splitConfig, pluginConfig: { alarms: { mentionRequester } } } })
  t.after(() => { h.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }) })
  h.kernel.onebot.health = () => ({ linked: true, qqLoggedIn: true })
  await h.kernel.shared.alarms.tick()
  const req = h.ctx._prompts.find(req => JSON.stringify(req).includes(row.id))
  assert.ok(req)
  h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
  h.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
  const tc = h.kernel.turnBySession.get(req.sessionId)
  assert.equal(tc?.alarmId, row.id, '媒体使用由正式DSH输入接线识别的闹钟上下文')
  return { ...h, tc }
}

test('真实内核媒体回执/未知/缺ID都会关闭本轮再次出站许可', async t => {
  for (const outcome of ['acknowledged', 'unknown', 'accepted_without_id']) await t.test(outcome, async t => {
    const h = await mediaAlarm(t, outcome)
    let sends = 0
    h.kernel.onebot.sendMedia = async () => {
      sends++
      assert.equal(h.kernel.shared.alarms.snapshot()[0].status, 'sending', '先持久占用再进入协议端')
      if (outcome === 'unknown') throw unknown()
      return outcome === 'accepted_without_id' ? null : 101
    }
    const dispatch = () => turnStore.run(h.tc, () => h.kernel.sendMedia(chat, '[CQ:image,file=unused]', '提醒'))
    if (outcome === 'acknowledged') await dispatch()
    else await assert.rejects(dispatch, error => error.deliveryOutcome === outcome)
    assert.equal(h.kernel.shared.alarms.snapshot()[0].status, outcome === 'acknowledged' ? 'fired' : 'unknown')
    await assert.rejects(dispatch, /闹钟/)
    assert.equal(sends, 1, '无回执或已确认都不能自动再尝试一次')
  })
})

test('真实内核媒体在途期间第二个并发出站不能越过持久占用', async t => {
  const h = await mediaAlarm(t, 'concurrent')
  let sends = 0, release
  const pending = new Promise(resolve => { release = resolve })
  t.after(() => release(102))
  h.kernel.onebot.sendMedia = async () => { sends++; return pending }
  const dispatch = () => turnStore.run(h.tc, () => h.kernel.sendMedia(chat, '[CQ:image,file=unused]'))
  const first = dispatch()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.kernel.shared.alarms.snapshot()[0].status, 'sending')
  await assert.rejects(dispatch, /闹钟/)
  assert.equal(sends, 1)
  release(102)
  await first
  assert.equal(h.kernel.shared.alarms.snapshot()[0].status, 'fired')
})

test('默认群闹钟不会让无提及语音提前消耗唯一提醒，仍允许文字完整提醒', async t => {
  const h = await mediaAlarm(t, 'mention', true)
  const exec = { agent: { session: { id: h.tc.sessionId } } }
  await assert.rejects(h.ctx.dispatchTool('mcp__qq__speak', { text: '喝水' }, exec), /send_message/)
  await assert.rejects(h.kernel.sendMedia(chat, '[CQ:record,file=unused]', '', { turnCtx: h.tc }), /原生提及/)
  assert.equal(h.sent.length, 0)
  await h.ctx.dispatchTool('mcp__qq__send_message', { target: chat, text: reminder }, exec)
  assert.equal(h.sent.length, 1)
  assert.ok(h.sent[0].wire.includes('[CQ:at,qq=' + ADMIN_QQ + ']'))
  assert.equal(h.kernel.shared.alarms.snapshot()[0].status, 'fired')
})
