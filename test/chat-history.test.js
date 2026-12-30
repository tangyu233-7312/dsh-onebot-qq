import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { turnStore } from '../kernel/state-pipeline.js'
import { ADMIN_QQ, MEMBER_QQ, GROUP_ID, bootKernel, emitRaw, groupAtEvent, privateEvent } from './helpers.mjs'

const home = 'private:' + ADMIN_QQ
const group = 'group:' + GROUP_ID
const query = 'search_chat_history'
const row = (messageId, text, ts, qq = ADMIN_QQ) => ({ messageId, dir: 'in', text, ts, sender: { qq, name: '小林' } })

async function setup(t, enabled = true) {
  const h = await bootKernel({ config: { archive: { enabled }, pacing: { merge: { enabled: false } } } })
  t.after(() => h.dispose())
  return h
}

test('主人按需查本群，按时间拼接分片，显示回复来源、邻句和出站方向，排除提问本身', async t => {
  const { kernel, ctx } = await setup(t)
  const now = Date.now()
  const dir = kernel.archiveConfig.dir
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'group_' + GROUP_ID + '.jsonl.1'), [
    JSON.stringify(row(2, '周日打球', now - 4000, MEMBER_QQ)),
    '坏行',
    JSON.stringify(row(-1, '周六聚餐', now - 5000)),
  ].join('\n'))
  kernel.archive(home, row(5, '私聊打球', now - 2800))
  kernel.archive(group, { ...row(6, '混入打球', now - 2700), chatKey: home })
  kernel.archive(group, row(7, '已过期的打球消息', now - 50 * 3600000))
  await emitRaw(kernel, { ...groupAtEvent({ messageId: 3, text: '我去', at: false, userId: MEMBER_QQ, replyTo: -1 }),
    time: Math.floor((now - 2000) / 1000) })
  const receipt = await kernel.deliver(group, '帮你记住了', { replyTo: 3 })
  await emitRaw(kernel, groupAtEvent({ text: '刚才谁说打球？', messageId: 8 }))
  const [req] = ctx._prompts
  const session = { id: req.sessionId }
  ctx.emit('session/event', session, { type: 'turn/start' })
  ctx.emit('session/event', session, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
  const search = args => ctx.dispatchTool('mcp__qq__' + query, args, { agent: { session } })
  const output = await search({ sender: String(MEMBER_QQ), keyword: '打球', context: 1 })
  assert.deepEqual(output.messages.map(m => [m.text, m.hit]), [['周六聚餐', false], ['周日打球', true], ['我去', false]])
  assert.equal(output.messages.at(-1).replyToId, '-1')
  assert.equal(output.partial, true, '损坏行不能当作已完整搜索')
  const mine = await search({ sender: 'self' })
  assert.deepEqual(mine.messages.map(m => [m.dir, m.id, m.replyToId]), [['out', String(receipt.messageId), '3']])
  const range = await search({ sender: '小林', from: new Date(now - 4400).toISOString(), to: new Date(now - 3700).toISOString() })
  assert.deepEqual(range.messages.map(m => m.text), ['周日打球'])
  const result = await search({ keyword: '打球' })
  assert.deepEqual(result.messages.map(m => m.text), ['周日打球'])
  assert.equal((await search({ keyword: '无匹配' })).messages.length, 0)
  assert.equal(ctx._prompts.length, 1)
})

test('同一协议秒内稍后才到的插话，不提前出现在当前轮检索和本群摘要', async t => {
  const { kernel, ctx } = await setup(t)
  const time = Math.floor(Date.now() / 1000) - 1
  kernel.archive(group, row(1, '旧档上文', time * 1000 - 1))
  await emitRaw(kernel, { ...groupAtEvent({ text: '之前说了啥', messageId: 2 }), time })
  const [req] = ctx._prompts
  const session = { id: req.sessionId }
  ctx.emit('session/event', session, { type: 'turn/start' })
  ctx.emit('session/event', session, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
  await emitRaw(kernel, { ...groupAtEvent({ text: '后来才说的', messageId: 3, userId: MEMBER_QQ, at: false }), time })
  const call = tool => ctx.dispatchTool('mcp__qq__' + tool, {}, { agent: { session } })
  assert.deepEqual((await call(query)).messages.map(m => m.text), ['旧档上文'])
  assert.deepEqual((await call('browse_groups')).groups[0].tail.map(m => m.text), ['旧档上文'])
  const later = { chatKey: group, senderQq: ADMIN_QQ, isMaster: true, wakeKind: 'at', _receivedAt: Date.now() + 1 }
  const visible = await turnStore.run(later, () => kernel.toolDefs.get(query).execute({ keyword: '后来' }))
  assert.deepEqual(visible.messages.map(m => m.id), ['3'])
})

test('群摘要和检索都核对会话、排除链接与同毫秒消息，先脱敏再截取正文和昵称', async t => {
  const { kernel } = await setup(t)
  const now = Date.now()
  const turn = { chatKey: group, senderQq: ADMIN_QQ, isMaster: true, wakeKind: 'at', _receivedAt: now }
  const dir = kernel.archiveConfig.dir
  const file = path.join(dir, 'group_' + GROUP_ID + '.jsonl')
  const other = path.join(dir, 'private_' + ADMIN_QQ + '.jsonl')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(other, JSON.stringify(row(4, '私聊原文', now - 500)) + '\n')
  fs.linkSync(other, file + '.1')
  try { fs.symlinkSync(other, file + '.2', 'file') } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error
    t.diagnostic('Windows 未授权创建符号链接，本机只验证硬链接')
  }
  kernel.archive(group, { ...row(1, '私聊串档', now - 900), chatKey: home })
  kernel.archive(group, { ...row(2, '同毫秒', now - 800), receivedAt: now })
  kernel.archive(group, { ...row(3, '地址 192.0.2.25', now - 700), receivedAt: now - 1, chatKey: group,
    sender: { qq: MEMBER_QQ, card: '接口 192.0.2.26' } })
  const call = (tool, args = {}) => turnStore.run(turn, () => kernel.toolDefs.get(tool).execute(args))
  const result = await call(query)
  const summary = (await call('browse_groups')).groups[0]
  assert.equal(summary.messages, 1)
  assert.deepEqual(summary.people, ['接口 [已隐去]'])
  assert.deepEqual(result.messages.map(m => m.id), ['3'])
  for (const item of [result.messages[0], summary.tail[0]]) {
    assert.equal(item.name ?? item.who, '接口 [已隐去]')
    assert.equal(item.text, '地址 [已隐去]')
  }
  assert.deepEqual((await call(query, { keyword: '192.0.2.25' })).messages, [])
  assert.equal((await call(query, { sender: '接口 192.0.2.26' })).ok, false)
})

test('最近私聊的搜索上限、截断与开关热生效，旧分片和同号群不能混入', async t => {
  const { kernel, ctx } = await setup(t)
  const now = Date.now()
  const set = async (field, value) => {
    const key = 'self-view.' + field
    assert.equal((await kernel.handleAdminRpc('set', { key, value })).ok, true)
  }
  await set('historySearchLimit', 1)
  await set('historySearchHours', 1)
  await set('historySearchLineChars', 20)
  await set('historySearchContext', 0)
  kernel.archive('group:' + ADMIN_QQ, row(1, '跑步，另一个群', now - 100))
  kernel.archive(home, row(2, '跑步，错误发送者', now - 200, MEMBER_QQ))
  kernel.archive(home, row(3, '昨天上午的计划', now - 6000000))
  kernel.archive(home, row(4, '上个跑步安排', now - 1100))
  kernel.archive(home, row(5, '原定'.repeat(20) + '跑步改期啦', now - 600))
  await emitRaw(kernel, privateEvent({ messageId: 6, text: '再查一下跑步的时间' }))
  const [req] = ctx._prompts
  const session = { id: req.sessionId }
  ctx.emit('session/event', session, { type: 'turn/start' })
  ctx.emit('session/event', session, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
  const search = args => ctx.dispatchTool('mcp__qq__' + query, args, { agent: { session } })
  const r = await search({ keyword: '跑步', limit: 50, context: 5 })
  assert.deepEqual(r.messages.map(m => m.id), ['5'])
  assert.match(r.messages[0].text, /^….*跑步改期/)
  assert.ok(r.messages[0].text.length <= 22)
  assert.deepEqual((await search({ keyword: '昨天' })).messages, [])
  for (const args of [{ from: '昨天' }, { limit: -1 }, { chatKey: group }, { hours: 1, to: new Date().toISOString() }]) {
    assert.equal((await search(args)).ok, false)
  }
  await set('historySearchEnabled', false)
  assert.match((await search({})).reason, /关闭/)
})

test('留档关闭、非主人、混合输入、主动轮和后台活动均不开放历史检索', async t => {
  const { kernel } = await setup(t, false)
  const active = { chatKey: home, isMaster: true, senderQq: ADMIN_QQ, wakeKind: 'private' }
  const call = turn => turnStore.run(turn, () => kernel.toolDefs.get(query).execute({}))
  assert.match((await call(active)).reason, /留档未开启/)
  for (const diff of [{ isMaster: false }, { senderQq: MEMBER_QQ }, { chatKey: 'private:' + MEMBER_QQ },
    { chatKey: group, isMaster: false, wakeKind: 'at' }, { awakeEpoch: '1' }, { wakeKind: 'proactive' }, { alarmId: 'a' }]) {
    const denied = await call({ ...active, ...diff })
    assert.equal(denied.code, 'out_of_scope')
    assert.match(denied.reason, /仅限主人/)
  }
})

test('读盘从尾部取，结果限制保留最新命中、正确截断 Unicode 和隐藏敏感字段', async t => {
  const { kernel } = await setup(t)
  const now = Date.now()
  const active = { chatKey: home, isMaster: true, senderQq: ADMIN_QQ, wakeKind: 'private', startedAt: now - 300 }
  for (const [name, value] of [['historySearchChars', 300], ['historySearchLineChars', 1000], ['historySearchMB', 1]]) {
    assert.equal((await kernel.handleAdminRpc('set', { key: 'self-view.' + name, value })).ok, true)
  }
  kernel.archive(home, row(1, '非常旧的消息', now - 800))
  kernel.archive(home, row(2, '长'.repeat(360000), now - 700))
  kernel.archive(home, row(3, '服务地址 192.0.2.9', now - 600))
  kernel.archive(home, row(4, '🐈'.repeat(500) + '晚饭约定' + '🐈'.repeat(200), now - 500))
  kernel.archive(home, row(5, '稍后到达', now - 100))
  const search = keyword => turnStore.run(active, () => kernel.toolDefs.get(query).execute({ keyword }))
  const found = await search('晚饭')
  assert.equal(found.partial, true)
  assert.ok(JSON.stringify(found.messages).length <= 300)
  assert.match(found.messages[0].text, /晚饭约定/)
  assert.equal(found.messages[0].text.isWellFormed(), true)
  assert.doesNotMatch(JSON.stringify(await search('服务地址')), /192\.0\.2\.9/)
  for (const keyword of ['非常旧', '稍后到达']) assert.deepEqual((await search(keyword)).messages, [])
})
