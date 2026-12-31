import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { buildAwakePrompt } from '../kernel/awake-input.js'
import { extractText, normalizeEvent } from '../kernel/format.js'
import { groupHistoryWindow } from '../kernel/group-history.js'
import { OneBotAdapter } from '../kernel/onebot-adapter.js'
import { createDeliver } from '../kernel/state-pipeline.js'
import { reserveSticker } from '../plugins/stickers/rotation.js'
import { ADMIN_QQ, GROUP_ID, bootKernel, emitRaw, groupAtEvent, privateEvent, waitFor } from './helpers.mjs'

const group = 'group:' + GROUP_ID
const home = 'private:' + ADMIN_QQ
const face = id => ({ type: 'face', data: { id: String(id) } })
const text = value => ({ type: 'text', data: { text: value } })
const send = 'mcp__qq__send_message'
async function boot(t, stickers = {}, style = {}, extra = {}) {
  const h = await bootKernel({ config: {
    pacing: { merge: { enabled: false }, reply: { enabled: false, style } },
    pluginConfig: { stickers, 'gate-wake': { keywords: '*: 小鱼' } }, ...extra,
  } })
  t.after(() => h.dispose())
  return h
}

async function turn(h, event) {
  await emitRaw(h.kernel, event)
  const req = h.ctx._prompts.at(-1)
  const session = { id: req.sessionId }
  const emit = (type, data) => h.ctx.emit('session/event', session, { type, data })
  emit('turn/start')
  emit('user/message', { source: { rpcId: req.requestId } })
  return { body: req.content[0].text, emit, invoke: (args, name = send, exec = {}) =>
    h.ctx.dispatchTool(name, args, { agent: { session }, ...exec }) }
}

function library(h) {
  const dir = path.join(h.dataDir, 'qq-stickers')
  fs.mkdirSync(dir, { recursive: true })
  const items = [1, 2].map(id => ({ id, file: id + '.png', tags: [id === 1 ? '偷笑' : '鼓掌'], tagged: true }))
  for (const item of items) fs.writeFileSync(path.join(dir, item.file), 'mock')
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ items, nextId: 3 }))
  return { dir, items }
}

test('原生表情按位置进入普通聊天、引用、群历史和自由时间，未知编号不猜测', async t => {
  const h = await boot(t)
  const message = [text('厉害🙂'), face(22), face(0), face('bad'), text('真的')]
  const formatted = '厉害🙂[QQ表情:白眼][QQ表情:惊讶][QQ表情]真的'
  assert.equal(extractText(message).text, formatted)
  assert.equal(extractText('看[CQ:face,id=264]呀').text, '看[QQ表情:捂脸]呀')
  assert.equal(extractText('A&amp;B[CQ:face,id=14]C&amp;D').text, 'A&B[QQ表情:微笑]C&D')
  const raw = { ...groupAtEvent(), message }
  const ev = normalizeEvent(raw, h.kernel.onebot.selfId)
  assert.equal(ev.text, '厉害🙂真的')
  assert.ok(buildAwakePrompt([ev]).includes(formatted))
  assert.ok(groupHistoryWindow([raw], { groupId: GROUP_ID, count: 2, exclude: new Set() }).lines[0].includes(formatted))
  h.kernel.onebot.msgById = async () => raw
  const incoming = groupAtEvent({ text: '再看', replyTo: raw.message_id, messageId: 5002 })
  incoming.message.push(face(99))
  const { body } = await turn(h, incoming)
  assert.ok(body.includes(formatted))
  assert.match(body, /再看\[QQ表情:鼓掌\]/)
})

test('原生表情不改变原有群唤醒、纯呼名、纯提及判定', async t => {
  const h = await boot(t)
  for (const [i, options] of [{ at: false, text: '' }, { text: '' }, { at: false, text: '小鱼' }].entries()) {
    const event = groupAtEvent({ ...options, messageId: 5500 + i })
    event.message.push(face(22))
    await emitRaw(h.kernel, event)
  }
  assert.equal(h.ctx._prompts.length, 0)
})

test('群聊只发一条原生表情混排消息，原生引用与提及保留，正文脱敏和特殊字符按字面发送', async t => {
  const h = await boot(t, {}, { splitEnabled: true, splitProbability: 1, splitMinLen: 6 })
  const { invoke } = await turn(h, groupAtEvent())
  const original = await invoke({ target: group, text: '[AT:qq=10002] 看[图]&{face}就懂。好好看！', face: '白眼', reply_to: -12 })
  assert.equal(original.mode, 'face')
  assert.equal(h.sent.length, 1)
  assert.deepEqual(h.sent[0].wire, [
    { type: 'reply', data: { id: '-12' } }, { type: 'at', data: { qq: '10002' } },
    text('看[图]&'), face(22), text('就懂。好好看！'),
  ])
  const result = await invoke({ target: group, text: '口令 my{face}pass', face: '鼓掌' })
  assert.deepEqual(result.redacted, ['password'])
  assert.deepEqual(h.sent[1].wire, [text('[已隐去]'), face(99)])
  await invoke({ target: group, text: '晚安', face: '月亮' })
  assert.deepEqual(h.sent[2].wire, [text('晚安'), { type: 'face', data: { id: '75', large: false } }])
})

test('单发原生表情走私聊投递回执，不请求纯文字提前收尾', async t => {
  const h = await boot(t)
  const { emit, invoke } = await turn(h, privateEvent())
  emit('assistant/message', { message: { content: [{ type: 'tool-call', name: send, id: 'face' }] } })
  emit('tool/call', { name: send, callId: 'face' })
  let ends = 0
  const result = await invoke({ target: home, text: '', face: '惊讶', final: true }, send,
    { callId: 'face', concludeTurn() { ends++ } })
  emit('tool/result', { message: { toolCallId: 'face', isError: false } })
  emit('turn/end', { reason: { kind: 'completed' } })
  assert.deepEqual(h.sent[0].wire, [face(0)])
  assert.equal(result.qqDelivery, '原生表情消息已确认 1 条')
  assert.equal(ends, 0)
  assert.equal(h.kernel.replyTrace.snapshot()[0].toolUse.privateEnd.gate, 'format')
})

test('未知、伪造、禁用、跨群禁发的原生表情不下发占位或 CQ 串', async t => {
  const h = await boot(t, {}, {}, { groupBehavior: { [GROUP_ID]: { sticker: 'off' } } })
  const { invoke } = await turn(h, privateEvent())
  for (const args of [
    { face: '猜一种' }, { face: '1,qq=10002' }, { face: ['微笑'] }, { text: '[CQ:face,id=22]' },
    { text: '[QQ表情:白眼]' }, { text: '{face}' }, { target: group, face: '偷笑' },
  ]) await assert.rejects(invoke({ target: home, text: '看', ...args }), /未发送|must be a string/)
  const cfg = h.kernel.plugins.find(p => p.id === 'stickers').cfg
  cfg.nativeFaces = false
  await assert.rejects(invoke({ target: home, text: '', face: '偷笑' }), /未发送/)
  assert.equal(h.sent.length, 0)
})

test('表情消息发送前遇到取消或权限改变，不投递也不占用表情额度', async () => {
  for (const aborted of [true, false]) {
    let allowed = true, actions = 0
    const controller = new AbortController()
    const deliver = createDeliver({
      onebot: { sendMessage() { actions++; return 12 } },
      onBeforeSend() { if (aborted) controller.abort(); else allowed = false },
    })
    await assert.rejects(deliver(group, '', { face: '白眼', signal: controller.signal, fromTool: true,
      allowFace: () => allowed, onFaceSending() { actions++ } }), aborted ? { name: 'AbortError' } : /未发送/)
    assert.equal(actions, 0)
  }
})

test('OneBot 原生表情请求只提交段数组，不确认或被拒绝时不重试', async () => {
  const adapter = new OneBotAdapter({ httpUrl: '' })
  const deliver = createDeliver({ onebot: adapter, log: { info() {} } })
  const requests = []
  for (const [target, action, status, code] of [[home, 'send_private_msg', 'ok', 'delivery_unknown'],
    [group, 'send_group_msg', 'failed', 'delivery_rejected']]) {
    adapter._post = async (name, params) => {
      requests.push([name, params.message])
      return { status: 200, data: { status, retcode: status === 'ok' ? 0 : 100, data: {} } }
    }
    await assert.rejects(deliver(target, '嗯', { face: '偷笑', fromTool: true, allowFace: () => true }), { code })
    assert.deepEqual(requests.splice(0), [[action, [text('嗯'), face(20)]]])
  }
})

test('自由时间的原生表情与图库共享预算，额度耗尽后普通文字仍可发送', async t => {
  const h = await boot(t, {}, {}, { pluginConfig: { 'free-time': { stickerPerMinute: 1 } } })
  library(h)
  const { invoke } = await turn(h, groupAtEvent())
  assert.equal((await invoke({}, 'mcp__qq__start_awake')).ok, true)
  await invoke({ target: group, text: '', face: '鼓掌' })
  assert.equal((await invoke({}, 'mcp__qq__send_sticker')).blocked, true)
  await assert.rejects(invoke({ target: group, text: '别发', face: '白眼' }), /额度/)
  await invoke({ target: group, text: '好' })
  assert.deepEqual(h.sent.map(x => x.wire), [[face(99)], '好'])
})

test('私聊可接图或只回图，保留随机兜底、冷却、上限，统计区分尝试和确认', async t => {
  const h = await boot(t, { privateOfferPercent: 100, privateOfferCooldownMs: 60 }, { stickerProbability: 0 })
  library(h)
  const plain = await turn(h, privateEvent({ text: '早上好' }))
  assert.doesNotMatch(plain.body, /\[表情:/)
  plain.emit('turn/end')
  const image = privateEvent({ messageId: 6061, text: '' })
  image.message.push({ type: 'image', data: { sub_type: 1, summary: '[动画表情]' } })
  const reply = await turn(h, image)
  assert.match(reply.body, /\[表情:/)
  assert.equal(h.sent.length, 0)
  const first = await reply.invoke({ query: '不存在的标签' }, 'mcp__qq__send_sticker')
  assert.equal(first.ok, true)
  assert.deepEqual(h.sent.map(x => x.kind), ['media'])
  assert.equal((await reply.invoke({ query: '#2' }, 'mcp__qq__send_sticker')).ok, false)
  reply.emit('turn/end')
  const next = await turn(h, privateEvent({ messageId: 6062, text: '偷笑' }))
  assert.doesNotMatch(next.body, /\[表情:/)
  const result = await next.invoke({ target: home, text: '好', sticker: '#8' })
  assert.equal(result.sticker.ok, false)
  next.emit('turn/end')
  const other = await turn(h, groupAtEvent({ text: '鼓掌' }))
  assert.doesNotMatch(other.body, /\[表情:/)
  assert.deepEqual(h.kernel.shared.stickerStats().usage, {
    private: { opportunities: 1, offered: 1, selected: 2, sent: 1 },
    group: { opportunities: 0, offered: 0, selected: 0, sent: 0 },
  })
})

test('群聊和私聊分别控制表情提示，总提醒开关优先，私聊回执不催促', async t => {
  for (const [enabled, pct, groupHint, privateHint] of [[true, 0, true, false], [true, 100, true, true], [false, 100, false, false]]) {
    const h = await boot(t, { privateOfferPercent: pct }, { stickerProbability: 1, stickerEnabled: enabled })
    library(h)
    const first = await turn(h, groupAtEvent({ text: '鼓掌' }))
    assert.equal(first.body.includes('[表情:'), groupHint)
    first.emit('turn/end')
    const second = await turn(h, privateEvent({ text: '鼓掌' }))
    assert.equal(second.body.includes('[表情:'), privateHint)
    assert.equal((await second.invoke({ target: home, text: '收到' })).stickerNote, undefined)
  }
})

test('常用表情只在同等候选加权，不能越过指定标签、点名和最近轮换', async t => {
  const h = await boot(t)
  const { dir, items } = library(h)
  let i = 0
  t.mock.method(Math, 'random', () => [0.4, 0.51][i++ % 2])
  const state = {}
  const select = query => {
    const hit = reserveSticker(state, dir, items, query, new Set([2]))
    hit.finish(true)
    return hit.id
  }
  assert.equal(select('随机'), 2)
  assert.equal(select('随机'), 1)
  assert.equal(select('偷笑'), 1)
  assert.equal(select('#2'), 2)
})

test('同一合批只判断一次表情机会，空模板不计提示，未命中概率不补抽', async t => {
  for (const [rate, template, expected] of [[1, '', 0], [0.01, '建议用图', 0], [1, '建议用图', 1]]) {
    const h = await boot(t, { offerCooldownMs: 0 }, {}, {
      pacing: { merge: { enabled: true, windowMs: 3500 }, reply: { enabled: false, style: { stickerProbability: rate } } },
      promptTexts: { stickers: { offerTagged: template } },
    })
    library(h)
    const rand = t.mock.method(Math, 'random', () => 0.8)
    try {
      for (const id of [741, 742]) await emitRaw(h.kernel, groupAtEvent({ text: '鼓掌' + id, messageId: id }))
      h.kernel.pacing.flush(group)
      const req = await waitFor(() => h.ctx._prompts[0])
      assert.equal((req.content[0].text.match(/建议用图/g) || []).length, expected)
      assert.deepEqual(h.kernel.shared.stickerStats().usage.group, {
        opportunities: 1, offered: expected, selected: 0, sent: 0,
      })
    } finally { rand.mock.restore() }
  }
})

test('失效图片不触发提醒，清单去重限量且不泄露目录，未命中可随机回图', async t => {
  const h = await boot(t, { privateOfferPercent: 100 })
  const { dir, items } = library(h)
  const unknown = { id: 3, file: 'missing.png', tags: ['难过'] }
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ items: [
    ...items, { ...items[0], tags: [], tagged: false }, unknown, { ...items[1], id: 4, blocked: true, tags: ['难过'] },
  ] }))
  const { body, invoke } = await turn(h, privateEvent({ text: '难过' }))
  assert.doesNotMatch(body, /\[表情:/)
  assert.equal(h.kernel.shared.stickerStats().usage.private.opportunities, 0)
  for (const [limit, length] of [[1, 1], [30, 2]]) {
    const result = await invoke({ limit }, 'mcp__qq__sticker_catalog')
    assert.equal(result.catalog.split('\n').length, length)
    assert.doesNotMatch(JSON.stringify(result), /qq-stickers|missing|难过/)
  }
  const pointed = await invoke({ query: '#3' }, 'mcp__qq__send_sticker')
  assert.equal(pointed.ok, false)
  const random = await invoke({ query: '难过' }, 'mcp__qq__send_sticker')
  assert.ok([1, 2].includes(random.pick.id))
  assert.equal(h.sent.length, 1)
})

test('表情设置按用途分节，库目录标记重启，采集上限热改不移除已有图', async t => {
  const h = await boot(t, { collect: true, max: 10 })
  const rows = h.kernel.adminSchema().controls.filter(c => c.group === '表情包' && c.type !== 'info')
  assert.deepEqual(new Set(rows.map(c => c.section)), new Set(['发送与轮换', '私聊提醒', '群聊提醒', '图库与采集', '原创表情包']))
  assert.equal(rows.find(c => c.key === 'stickers.dir').restartRequired, true)
  const input = path.join(h.dataDir, 'sample.png')
  const dir = path.join(h.dataDir, 'qq-stickers')
  fs.mkdirSync(dir, { recursive: true })
  const items = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, file: i + '.png' }))
  for (const item of items) fs.writeFileSync(path.join(dir, item.file), 'mock')
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ items, nextId: 11 }))
  let id = 6000
  for (const [capacity, count] of [[10, 10], [20, 11], [10, 11]]) {
    assert.equal((await h.kernel.handleAdminRpc('set', { key: 'stickers.max', value: capacity })).ok, true)
    fs.writeFileSync(input, Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(1100, ++id % 255)]))
    const ev = groupAtEvent({ messageId: id, text: '', at: false })
    ev.message.push({ type: 'image', data: { file: input, sub_type: 1 } })
    await emitRaw(h.kernel, ev)
    await h.kernel.state.stickersQueue.push(() => {})
    assert.equal(h.kernel.shared.stickerStats().count, count)
  }
})
