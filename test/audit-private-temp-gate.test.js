/**
 * audit-private-temp-gate.test.js — 私聊「临时会话 + 身份」两类回归（2026-11-30）
 *
 * 事故：2026-11-29 19:48 一个陌生人的**群临时会话**被回了，还叫了「主人」。
 * 三个根因各有一条断言：
 *   ① 内核不透 sub_type → 门禁判不出临时会话（normalizeEvent 组）
 *   ② 好友缓存只在有人说话时刷新，30 分钟没私聊就按「不知道」放行（门禁定时器组）
 *   ③ 私聊 prompt 不带说话人与「不是主人」（buildPromptText 组）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { normalizeEvent, buildPromptText } from '../kernel/format.js'
import { renderPromptText } from '../kernel/prompt-texts.js'
import gate from '../plugins/private-friend-gate/index.js'
import {
  bootKernel, emitRaw, tapInbound, waitFor,
  ADMIN_QQ, MEMBER_QQ, privateEvent,
} from './helpers.mjs'

const SELF = 99999
const STRANGER = 30003 // 事故里的 QQ 号（占位性质，断言只认它是不是好友）
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const mergeOff = { pacing: { merge: { enabled: false } } }

// ── ① normalizeEvent 透出 subType ────────────────────────────
test('SUB_TYPE 私聊 friend / 群临时会话 group 原样透出', () => {
  const friend = normalizeEvent({
    post_type: 'message', message_type: 'private', sub_type: 'friend',
    user_id: STRANGER, message_id: 1, sender: { nickname: '某网友' },
    message: [{ type: 'text', data: { text: '你好' } }],
  }, SELF, ADMIN_QQ)
  assert.equal(friend.subType, 'friend')
  assert.equal(friend.isGroup, false)

  const temp = normalizeEvent({
    post_type: 'message', message_type: 'private', sub_type: 'group',
    user_id: STRANGER, message_id: 2, sender: { nickname: '某网友' },
    message: [{ type: 'text', data: { text: '[表情]' } }],
  }, SELF, ADMIN_QQ)
  assert.equal(temp.subType, 'group', '群临时会话必须能认出来')
})

test('SUB_TYPE 群消息 sub_type=normal 保留；通知事件不混进 subType', () => {
  const grp = normalizeEvent({
    post_type: 'message', message_type: 'group', sub_type: 'normal',
    group_id: 20001, user_id: MEMBER_QQ, message_id: 3, sender: { nickname: '网友' },
    message: [{ type: 'text', data: { text: '群里' } }],
  }, SELF, ADMIN_QQ)
  assert.equal(grp.subType, 'normal')

  const poke = normalizeEvent({
    post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
    group_id: 20001, user_id: MEMBER_QQ, target_id: SELF,
  }, SELF, ADMIN_QQ)
  assert.equal(poke.subType, '', '通知的 sub_type 是戳一戳语义，不该冒充私聊子类型')
  assert.equal(poke._scratch.notice.subType, 'poke')
})

// ── ③ 私聊 prompt 带身份 ─────────────────────────────────────
function promptOf(rawEvent, wake = { kind: 'private' }, opts = {}) {
  const ev = normalizeEvent(rawEvent, SELF, ADMIN_QQ)
  ev.wake = wake
  return { ev, text: buildPromptText(ev, opts) }
}

const rawPrivate = (userId, nickname, subType = 'friend') => ({
  post_type: 'message', message_type: 'private', sub_type: subType,
  user_id: userId, message_id: 11, sender: { nickname },
  message: [{ type: 'text', data: { text: '你好' } }],
})

test('IDENTITY 私聊带上 [名字(QQ:号)] 前缀，并明说对方不是主人', () => {
  const { text } = promptOf(rawPrivate(STRANGER, '某网友', 'group'))
  assert.match(text, /\[某网友\(QQ:30003\)\]: /, '私聊必须有说话人前缀，人设靠它认号')
  assert.match(text, /\[对方不是主人/, '非主人私聊要明说，别让它按「私聊=主人」猜')
})

test('IDENTITY 主人私聊：有前缀，但没有「不是主人」那句', () => {
  const { text } = promptOf(rawPrivate(ADMIN_QQ, '测试用户'))
  assert.match(text, /\[测试用户\(QQ:10001\)\]: /)
  assert.doesNotMatch(text, /对方不是主人/)
})

test('IDENTITY 群聊行为不变：有说话人前缀、不注入「不是主人」', () => {
  const { text } = promptOf({
    post_type: 'message', message_type: 'group', sub_type: 'normal',
    group_id: 20001, user_id: MEMBER_QQ, message_id: 12,
    sender: { nickname: '网友' },
    message: [{ type: 'text', data: { text: '群里' } }],
  }, { kind: 'at' })
  assert.match(text, /\[网友\(QQ:10002\)\]: 群里/)
  assert.doesNotMatch(text, /对方不是主人/)
})

test('IDENTITY 主动开口轮不挂说话人前缀（合成轮没有「某个人发的消息」）', () => {
  const { text } = promptOf(rawPrivate(STRANGER, '某网友'), { kind: 'proactive' })
  assert.doesNotMatch(text, /\(QQ:30003\)\]: /)
})

test('IDENTITY 这条文案配成空串 = 不注入（不偷偷补默认值）', () => {
  const t = (id, vars) => (id === 'identity.privateNotMaster' ? '' : renderPromptText(id, vars))
  const { text } = promptOf(rawPrivate(STRANGER, '某网友', 'group'), { kind: 'private' }, { promptText: t })
  assert.doesNotMatch(text, /对方不是主人/)
  assert.match(text, /\[某网友\(QQ:30003\)\]: /, '清空的只是那一句，前缀照旧')
})

// ── 门禁：临时会话（真内核，走完整管线）────────────────────
test('PRIVATE-GATE 好友的群临时会话 → 拦下且不进模型', async (t) => {
  const h = await bootKernel({ config: mergeOff })
  t.after(() => h.dispose())
  const tap = tapInbound(h.kernel)
  h.kernel.onebot.friendList = async () => [{ user_id: MEMBER_QQ }]

  // 先让缓存热起来：同一人的正常私聊
  await emitRaw(h.kernel, privateEvent({ text: '正常私聊', messageId: 1, userId: MEMBER_QQ }))
  await waitFor(() => h.ctx._prompts.length === 1, { label: '好友正常私聊进模型' })
  await sleep(150)

  // 同一人从群里戳过来（sub_type=group）
  const temp = privateEvent({ text: '临时会话', messageId: 2, userId: MEMBER_QQ })
  temp.sub_type = 'group'
  await emitRaw(h.kernel, temp)
  await waitFor(() => tap.last()?.stopped, { label: '临时会话被拦' })
  assert.equal(tap.last().stopReason, 'private-friend-gate:temp-session', '要能一眼分出是临时会话而不是"非好友"')
  assert.equal(h.ctx._prompts.length, 1, '临时会话不许进模型')
})

test('PRIVATE-GATE 主人临时会话放行（主人永远豁免）', async (t) => {
  const h = await bootKernel({ config: mergeOff })
  t.after(() => h.dispose())
  h.kernel.onebot.friendList = async () => [{ user_id: MEMBER_QQ }]

  const tempMaster = privateEvent({ text: '主人临时会话', messageId: 21, userId: ADMIN_QQ })
  tempMaster.sub_type = 'group'
  await emitRaw(h.kernel, tempMaster)
  await waitFor(() => h.ctx._prompts.length === 1, { label: '主人临时会话进模型' })
})

test('PRIVATE-GATE replyTempSession=true：好友的临时会话按好友列表放行', async (t) => {
  const h = await bootKernel({
    config: { ...mergeOff, pluginConfig: { 'private-friend-gate': { replyTempSession: true } } },
  })
  t.after(() => h.dispose())
  h.kernel.onebot.friendList = async () => [{ user_id: MEMBER_QQ }]

  // 先热缓存
  await emitRaw(h.kernel, privateEvent({ text: '正常私聊', messageId: 22, userId: MEMBER_QQ }))
  await waitFor(() => h.ctx._prompts.length === 1, { label: '好友正常私聊进模型' })
  await sleep(150)

  const temp = privateEvent({ text: '临时会话', messageId: 23, userId: MEMBER_QQ })
  temp.sub_type = 'group'
  await emitRaw(h.kernel, temp)
  await waitFor(() => h.ctx._prompts.length === 2, { label: '打开「回复临时会话」后，好友临时会话放行' })
})

test('PRIVATE-GATE 没给 sub_type 的老事件：不误判成临时会话，按好友判定', async (t) => {
  const h = await bootKernel({
    config: { ...mergeOff, pluginConfig: { 'private-friend-gate': { replyTempSession: false } } },
  })
  t.after(() => h.dispose())
  h.kernel.onebot.friendList = async () => [{ user_id: MEMBER_QQ }]

  // sub_type 缺省的私聊（协议端没给）→ 好友，应当放行并进模型
  await emitRaw(h.kernel, privateEvent({ text: '老事件', messageId: 31, userId: MEMBER_QQ }))
  await waitFor(() => h.ctx._prompts.length === 1, { label: '缺 sub_type 的好友私聊进模型' })
})

// ── ② 门禁定时器（直接拨插件，不靠有人说话）─────────────────
function fakeBot({ cfg = {}, friendList } = {}) {
  const handlers = Object.create(null)
  const disposers = []
  const calls = { friendList: 0 }
  return {
    state: {},
    log: { info() {}, warn() {}, error() {}, debug() {} },
    cfg,
    onebot: {
      async friendList() {
        calls.friendList += 1
        return friendList ? friendList() : []
      },
    },
    calls,
    on(stage, fn) { (handlers[stage] ||= []).push(fn) },
    onDispose(fn) { disposers.push(fn) },
    fire(stage, ev) { for (const fn of handlers[stage] || []) fn(ev) },
    disposeAll() { for (const fn of disposers.splice(0).reverse()) fn() },
  }
}

const privateEv = (qq, { subType = 'friend', isMaster = false } = {}) => ({
  isGroup: false, subType, sender: { qq, name: `qq${qq}`, isMaster }, _scratch: {},
  stopped: false, stopReason: '',
})

test('GATE-TIMER 没人说话也会预热；跨过 30 分钟静默后陌生人仍被拦', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const bot = fakeBot({ cfg: { enabled: true, cacheMin: 10 }, friendList: () => [{ qq: MEMBER_QQ }] })
  gate.setup(bot)
  t.after(() => bot.disposeAll())

  // 起来 20 秒：首次预热
  t.mock.timers.tick(20_000)
  await Promise.resolve(); await Promise.resolve()
  assert.equal(bot.calls.friendList, 1, '开机预热应该拉一次好友列表')
  assert.ok(bot.state.privateFriendGate?.at, '缓存应已就绪')

  // 静默 31 分钟（事故里就是「最后一条私聊 36 分钟后来了个陌生人」）
  t.mock.timers.tick(31 * 60_000)
  await Promise.resolve(); await Promise.resolve()
  assert.ok(bot.calls.friendList >= 2, '定时节拍要自己续缓存，不等有人说话')

  const stranger = privateEv(STRANGER)
  bot.fire('pre-gate', stranger)
  assert.equal(stranger.stopped, true, '缓存新鲜时陌生人必须被拦')
  assert.match(stranger.stopReason, /private-friend-gate/)

  const friend = privateEv(MEMBER_QQ)
  bot.fire('pre-gate', friend)
  assert.equal(friend.stopped, false, '好友照常放行')
})

test('GATE-TIMER onDispose 之后不再打 friendList（热重载不叠实例）', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const bot = fakeBot({ cfg: { enabled: true, cacheMin: 1 }, friendList: () => [{ qq: MEMBER_QQ }] })
  gate.setup(bot)
  t.mock.timers.tick(20_000)
  await Promise.resolve(); await Promise.resolve()
  const before = bot.calls.friendList

  bot.disposeAll()
  t.mock.timers.tick(30 * 60_000)
  await Promise.resolve(); await Promise.resolve()
  assert.equal(bot.calls.friendList, before, '卸载后定时器必须停')
})

test('GATE-TIMER 插件关闭时不打接口', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const bot = fakeBot({ cfg: { enabled: false }, friendList: () => [{ qq: MEMBER_QQ }] })
  gate.setup(bot)
  t.after(() => bot.disposeAll())
  t.mock.timers.tick(5 * 60_000)
  await Promise.resolve(); await Promise.resolve()
  assert.equal(bot.calls.friendList, 0)
})
