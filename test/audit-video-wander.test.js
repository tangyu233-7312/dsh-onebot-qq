import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import plugin from '../plugins/video-wander/index.js'
import { createWatchHistory } from '../plugins/video-wander/history.js'
import { createChatPreferences } from '../kernel/chat-preferences.js'
import { createProactiveContext } from '../kernel/proactive-context.js'
import { pickCandidate, retainInterests } from '../plugins/video-wander/interests.js'
import { createTurnContext } from '../contracts.js'
import { waitFor, bootKernel, emitRaw, ADMIN_QQ, GROUP_ID, MEMBER_QQ, groupAtEvent, privateEvent } from './helpers.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const ownerChat = { chatKey: 'private:10001', senderQq: 10001, sessionId: 'owner-session' }

/** 假侧车：返回一个真 JPEG 帧 */
function setup(over = {}) {
  const dir = over.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'vw-'))
  const frame = path.join(dir, 'f0.jpg')
  fs.writeFileSync(frame, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]))

  const cfg = {
    enabled: true,
    autoEnabled: false,
    // 2026-11-25：间隔从「整小时」改成「分钟」。测试里沿用 4 小时 = 240 分钟，
    // 这样照旧能被「两条路的配额互不占用」那条用例的注释解释。
    everyMinutes: 240,
    maxPerDay: 6,
    regions: ['全站'],
    masterQq: '',
    thoughtMaxChars: 300,
    candidatesLimit: 30,
    maxPickTries: 3,
    // 测试把「说完话后宽限」压到 1 秒：默认 20 秒会让「模型没交感想」那几条各等 20 秒，
    // 整包在 CI（job 上限 6 分钟）上会被 cancel 掉
    reportGraceSec: 5,
    excludeDays: 14,
    frames: 8,
    // 长视频分档（2026-11-25）：与「文件与图片」页两个视频插件同名同义
    framesLong: 12,
    framesSplitMin: 10,
    maxSide: 1024,
    maxMinutes: 15,
    sidecarUrl: 'http://127.0.0.1:3972',
    sidecarTimeoutSec: 300,
    turnTimeoutMinutes: 8,
    retryMinutes: 30,
    quietEnabled: true,
    quietStart: 1,
    quietEnd: 8,
    sendLink: true,
    sendTitle: true,
    ...(over.cfg || {}),
  }

  const tools = {}
  const delivered = []
  const pluginDelivered = []
  const selfLogRows = []
  const shared = { ...(over.shared || {}) }
  const prompts = []
  const sessions = new Map([['desk:video-wander', 'old-wander']])
  const archivedSessions = new Set()
  const scopes = new Map()
  /** 侧车 /read 的请求体（断言长视频分档真的传下去了） */
  const readBodies = []
  let turnEndCb = null
  const rankItems = over.rankItems || [
    { bvid: 'BV1GJ411x7h7', title: '测试视频甲', duration: 212, owner: { name: 'UP甲' }, tname: '音乐', stat: { view: 12345 }, desc: '简介甲' },
    { bvid: 'BV1aa411c7dd', title: '测试视频乙', duration: 90, owner: { name: 'UP乙' }, tname: '知识', stat: { view: 99 }, desc: '' },
  ]

  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, opts) => {
    const u = String(url)
    if (u.includes('api.bilibili.com')) {
      if (over.rankFails) return { ok: false, status: 412, async json() { return {} } }
      // 模拟风控：ranking/v2 一律 -352，popular / 旧版排行正常
      if (over.blockV2 && u.includes('ranking/v2')) {
        return { ok: true, async json() { return { code: -352, message: '-352' } } }
      }
      if (over.allRisked) {
        return { ok: true, async json() { return { code: -352, message: '-352' } } }
      }
      return { ok: true, async json() { return { code: 0, data: { list: rankItems } } } }
    }
    if (u.includes('/read')) {
      const body = JSON.parse(opts?.body || '{}')
      readBodies.push(body)
      const failList = over.sidecarFailBvids || []
      const hitFail = typeof body.url === 'string' && failList.some((b) => body.url.includes(b))
      if (over.sidecarFails || hitFail) return { ok: true, async json() { return { ok: false, code: 'download_failed', error: 'x' } } }
      return { ok: true, async json() { return { ok: true, platform: 'bilibili', title: '测试视频甲', durationSec: 212, frames: [{ path: frame, sec: 35 }], ...(over.sidecarData || {}) } } }
    }
    throw new Error('unexpected fetch ' + u)
  }

  const bot = {
    cfg,
    log: quiet,
    core: { dataDir: dir, adminQq: 10001,
      markScope: (sid, label, allowed, options) => {
        shared.__scope = { sid, label, allowed, ...options }
        scopes.set(sid, shared.__scope)
      }, scopeOf: (sid) => scopes.get(sid) },
    shared,
    dsh: {
      sessions,
      sessionOf: (key) => sessions.get(key) || '',
      listChatKeys: () => [...sessions.keys()],
      async listSessions() { return (over.sessionSummaries || []).filter((row) => !archivedSessions.has(row.sessionId)) },
      async archive(sessionId) {
        if (over.archiveFailures?.has(sessionId)) throw new Error('会话仍有活动')
        archivedSessions.add(sessionId)
        over.archivedSessions?.push(sessionId)
      },
      async readSessionEvents() { return over.legacyEvents || [] },
      async ensureSession(key, title) {
        shared.__session = { key, title }
        const sid = 'sess-wander-' + sessions.size
        sessions.set(key, sid)
        return sid
      },
      async rename() {},
      onTurnEnd(sid, fn) { turnEndCb = fn; return () => { turnEndCb = null } },
      async prompt(sid, text, imageParts, submission) {
        prompts.push({ sid, text, imageParts })
        const exec = { agent: { session: { id: sid } }, concludeTurn() {
          shared.__concluded = (shared.__concluded || 0) + 1
          turnEndCb?.()
        } }
        if (over.onPrompt) return over.onPrompt({ tools, sid, exec, shared, submission })
        if (over.twoPhase) {
          // 真实线上行为：先回一句话（turn 结束），过一会儿才调工具
          setTimeout(() => turnEndCb?.(), 5)
          setTimeout(() => {
            if (over.skipReason) tools.skip_watching.execute({ reason: over.skipReason }, exec)
            else tools.report_watched.execute({ thought: over.thought || '这片子挺有意思的，画面里是街道。' }, exec)
          }, 60)
          return
        }
        setTimeout(() => {
          if (over.noReport) { turnEndCb?.(); return }
          if (over.skipReason) tools.skip_watching.execute({ reason: over.skipReason }, exec)
          else tools.report_watched.execute({ thought: over.thought || '这片子挺有意思的，画面里是街道。' }, exec)
          turnEndCb?.()
        }, 5)
      },
    },
    // 2026-10-30：投递改成走插件自己的 bot.deliver（内核会按 target 找回它那一轮，
    // 只出站不插话）。这里两个名字都记，测试断言要看全。
    async deliver(to, text) {
      delivered.push({ to, text })
      pluginDelivered.push({ to, text })
      return { messageId: delivered.length }
    },
    async sendMedia(to, cq, text) {
      delivered.push({ to, cq, text })
      if (over.unknown) throw Object.assign(new Error('投递未确认'), { code: 'delivery_unknown' })
      return { messageId: delivered.length }
    },
    currentTurn() { return over.turnCtx || null },
    registerTool(name, def) { tools[name] = def },
    registerCommand(name, def) { (shared.commands ??= {})[name] = def },
    selfLog: {
      append: (e) => selfLogRows.push({ ...e, ts: e.ts || Date.now(), at: e.at || '12:00' }),
      // 假的流水账：watch_read 用它按天读（真实现按天分文件，测试只关心过滤逻辑）
      readSinceDays: () => selfLogRows,
    },
    onDispose(fn) { shared.__dispose = fn },
    on() {},
  }

  plugin.setup(bot)
  const restore = () => { shared.__dispose?.(); globalThis.fetch = realFetch; fs.rmSync(dir, { recursive: true, force: true }) }
  return { bot, tools, delivered, pluginDelivered, selfLogRows, shared, prompts, cfg, over, restore, dir, readBodies, triggerTurnEnd: () => turnEndCb?.() }
}

test('只发本次模型实际看到且留存的一帧，缺帧退回文字，投递未知不重发', async t => {
  for (const mode of ['正常', '未留存', '内容变化', '降级文字', '越界', '关闭', '未知']) await t.test(mode, async () => {
    const s = setup({ cfg: { shareFrame: mode !== '关闭' }, unknown: mode === '未知',
      onPrompt: async ({ tools, exec, submission }) => {
        if (mode === '降级文字') submission.onImageFallback()
        if (mode === '未留存' || mode === '内容变化') {
          const root = path.join(s.dir, 'state', 'video-wander', 'frames')
          const file = path.join(root, fs.readdirSync(root, { recursive: true }).find(p => p.endsWith('01.jpg')))
          if (mode === '未留存') fs.unlinkSync(file)
          else fs.writeFileSync(file, '换过的画面')
        }
        await tools.report_watched.execute({ thought: '街角的小猫', frame: mode === '越界' ? 2 : 1 }, exec)
      } })
    try {
      s.over.sidecarData = { frames: [{ path: path.join(s.dir, 'missing.jpg'), sec: 0 },
        { path: path.join(s.dir, 'f0.jpg'), sec: 35 }] }
      const r = await s.shared.videoWanderRunNow()
      assert.equal(r.ok, mode !== '未知')
      assert.equal(s.delivered.length, 1)
      assert.equal(s.prompts.length, 1)
      assert.equal(s.prompts[0].imageParts.length, 1)
      const { to, cq, text } = s.delivered[0]
      assert.equal(to, ownerChat.chatKey)
      assert.match(text, /街角的小猫/)
      if (mode === '正常' || mode === '未知') assert.match(cq, /^\[CQ:image,file=.*\/01\.jpg\]$/)
      else assert.equal(cq, undefined)
    } finally { s.restore() }
  })
})

test('主人按同聊天实际分享调整分区与作者，不能借其它轮次、群友或主动身份', async t => {
  const clock = Date.now
  let offset = 0
  t.mock.method(Date, 'now', () => clock() + offset)
  const video = { bvid: 'BV1GJ411x7h7', title: '测试视频甲', duration: 210, owner: { name: '小蓝', mid: 123 }, tname: '科学' }
  const s = setup({ rankItems: [video], cfg: { excludeDays: 0 } })
  const file = path.join(s.dir, 'prefs.json')
  const pref = s.shared.chatPreferences = createChatPreferences(file, quiet)
  const item = { ...video, owner: '小蓝', mid: '123' }
  const turn = (chatKey = ownerChat.chatKey, replyToId, mentionedSelf = true, allowUpdate = true) => {
    const isGroup = chatKey.startsWith('group:')
    const event = { chatKey, isGroup, sender: { isMaster: true, qq: 10001 }, text: '这种视频以后少分享吧',
      messageId: 99, replyToId, mentionedSelf, wake: { kind: isGroup ? 'at' : 'private' }, _scratch: {} }
    pref.apply(event, () => '', allowUpdate)
    return { ...createTurnContext(event), senderQq: 10001, isGroup }
  }
  const change = (ctx, topic = 'category', action = 'less') => {
    s.over.turnCtx = ctx
    return s.tools.watch_preference.execute({ topic, action })
  }
  try {
    assert.equal(change(turn()).ok, false, '没有确认分享时不能猜')
    assert.equal((await s.shared.videoWanderRunNow()).ok, true)
    assert.equal(change(turn(ownerChat.chatKey, 1, true, false)).ok, false)
    for (const patch of [{ awakeEpoch: 'free' }, { wakeKind: 'proactive' }, { isMaster: false }, { senderQq: 10002 },
      { alarmId: 'alarm' }, { _finished: true }, { _effects: { closed: true } }])
      assert.equal(change({ ...turn(), ...patch }).ok, false)
    assert.equal(change(turn('group:20001')).ok, false)
    assert.equal(change(turn()).ok, true)
    assert.equal(pref.video(ownerChat.chatKey), undefined)
    assert.equal(pref.videoAction(ownerChat.chatKey, item), 'less')
    assert.equal(pref.videoAction(ownerChat.chatKey, { ...item, tname: '音乐' }), undefined)
    s.cfg.preferenceWindowMin = 0
    assert.equal(change(turn()).ok, false)
    assert.equal(change(turn(ownerChat.chatKey, 1)).ok, true)
    offset = 6 * 60000
    s.cfg.preferenceWindowMin = 5
    assert.equal(change(turn()).ok, false)
    s.cfg.preferenceWindowMin = 7
    assert.equal(change(turn(), 'owner', 'more').ok, true)
    assert.equal(createChatPreferences(file, quiet).videoAction(ownerChat.chatKey, { ...item, owner: '改名后' }), 'more')
    assert.equal(change(turn(), 'owner', 'off').ok, true)
    assert.equal((await s.shared.videoWanderRunNow()).ok, false, '唯一候选已禁止')
    assert.equal(change(turn(), 'owner', 'reset').ok, true)
    assert.equal(pref.videoAction(ownerChat.chatKey, item), 'less')
    pref.rememberVideo(ownerChat.chatKey, -4, { ...item, tname: '其他' })
    assert.equal(change(turn()).ok, false, '多条分享须引用')
    assert.equal(change(turn(ownerChat.chatKey, 1000)).ok, false)
    assert.equal(change(turn(ownerChat.chatKey, 1), 'category', 'reset').ok, true)
    assert.equal(pref.videoAction(ownerChat.chatKey, item), undefined)
    const key = 'group:20001'
    const proactive = createProactiveContext(() => '公开话题')
    proactive.recordVideo({ ...item, channel: 'timer' }, item)
    const ev = { chatKey: key, turnCtx: { chatKey: key }, isGroup: true, wake: { kind: 'proactive', reason: 'silence' }, hint: [] }
    proactive.offer(ev, pref)(true)
    const rec = { target: key, turnCtx: ev.turnCtx, text: item.title, messageId: 2 }
    pref.noteSent(rec)
    assert.equal(change(turn(key)).ok, false)
    pref.noteSent({ ...rec, deliveryOutcome: 'acknowledged', text: '说起别的事' })
    assert.equal(change(turn(key)).ok, false)
    pref.noteSent({ ...rec, deliveryOutcome: 'acknowledged' })
    assert.equal(change(turn(key, 2, false)).ok, false, '群里必须明确提及')
    assert.equal(change(turn(key, 2), 'category', 'off').ok, true)
    assert.equal(pref.videoAction(key, item), 'off')
    assert.equal(pref.videoAction(ownerChat.chatKey, item), undefined)
    proactive.recordVideo({ ...item, bvid: 'BV1aa411c7dd', channel: 'timer' }, item)
    assert.equal(proactive.offer(ev, pref), undefined)
    offset += 2 * 3600000
    assert.equal(change(turn(key, 2)).ok, false, '显式引用也不能超过硬期限')
  } finally { s.restore() }
})

test('经宿主工具链绑定本群已分享标题和主人请求，拒绝未读、混合插话并允许到期后恢复默认', async t => {
  const clock = Date.now
  let offset = 0
  t.mock.method(Date, 'now', () => clock() + offset)
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false }, reply: {
    enabled: true, groups: [GROUP_ID], quietEnabled: false, silenceEnabled: true, coldSilenceMs: 60000,
    hourlyMax: 6, minGapMs: 60000 } } } })
  t.after(() => h.dispose())
  const { kernel, ctx } = h
  const chat = 'group:' + GROUP_ID
  const item = { bvid: 'BV1GJ411x7h7', title: '今天的观鸟日记', tname: '鸟类', owner: '观察员' }
  kernel.pacing.stop()
  kernel.state.get(chat).lastInboundAt = clock() - 120000
  kernel.pacing.tickNow()
  offset = 600000
  kernel.shared.recordPublicVideo({ channel: 'timer', ...item }, { ...item, thought: '只在私聊看', subtitle: '未分享字幕' })
  kernel.pacing.tickNow()
  const first = await waitFor(() => ctx._prompts[0])
  assert.match(first.content[0].text, /今天的观鸟日记/)
  assert.doesNotMatch(first.content[0].text, /只在私聊看|未分享字幕|观察员/)
  const session = { id: first.sessionId }
  const emit = (type, data) => ctx.emit('session/event', session, { type, data })
  const consume = req => emit('user/message', { source: { rpcId: req.requestId } })
  const call = (name, args) => ctx.dispatchTool('mcp__qq__' + name, args, { agent: { session } })
  const prefer = id => call('watch_preference', { topic: 'owner', action: 'less', request_id: String(id) })
  emit('turn/start')
  consume(first)
  const sent = await call('send_message', { target: chat, text: '刚刷到「今天的观鸟日记」' })
  assert.equal(sent.ok, true)
  assert.equal((await prefer(1)).ok, false)
  emit('turn/end')
  await emitRaw(kernel, groupAtEvent({ text: '以后少分享这个作者的作品', messageId: 201, replyTo: sent.message_id }))
  emit('turn/start')
  assert.equal((await prefer(201)).ok, false)
  consume(ctx._prompts.at(-1))
  assert.equal((await prefer(202)).ok, false, '不能预选后来的消息')
  const updated = await prefer(201)
  assert.equal(updated.ok, true)
  assert.doesNotMatch(JSON.stringify(updated), /只在私聊看|未分享字幕|观察员/)
  assert.equal(kernel.shared.chatPreferences.videoAction(chat, item), 'less')
  assert.equal((await call('watch_read', { content: '观鸟' })).ok, false)
  await emitRaw(kernel, groupAtEvent({ text: '让我来改', messageId: 202, userId: MEMBER_QQ }))
  assert.equal(ctx._prompts.at(-1).mode, 'steer')
  consume(ctx._prompts.at(-1))
  for (const id of [201, 202]) assert.equal((await prefer(id)).ok, false)
  await emitRaw(kernel, groupAtEvent({ text: '那就恢复他的吧', messageId: 203 }))
  consume(ctx._prompts.at(-1))
  assert.equal((await prefer(203)).ok, false, '有成员插话也不可借回主人权限')
  emit('turn/end')
  offset += 3 * 3600000
  await emitRaw(kernel, groupAtEvent({ text: '恢复默认视频分享', messageId: 204 }))
  assert.equal(kernel.shared.chatPreferences.videoAction(chat, item), undefined)
  await emitRaw(kernel, privateEvent({ text: '看过观鸟的视频吗？', messageId: 205 }))
  const req = ctx._prompts.at(-1)
  session.id = req.sessionId
  emit('turn/start')
  consume(req)
  const result = await call('watch_read', { content: '观鸟' })
  assert.equal(result.ok, true)
  assert.equal(result.count, 0)
  emit('turn/end')
})

test('视频设置按用途分组，面板按原单位热改，内容检索可单独关闭', async t => {
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false } } } })
  t.after(() => h.dispose())
  const { kernel, ctx } = h
  const rpc = kernel.handleAdminRpc
  const fields = [
    ['interestHalfLifeDays', '选片与兴趣', '天', 3, 7, 0],
    ['explorePercent', '选片与兴趣', '%', 25, 100, 101],
    ['preferenceWindowMin', '感想与分享', '分钟', 5, 0, 31],
    ['contentReadMiB', '观看档案与检索', 'MiB', 8, 1, 17],
    ['contentMaxResults', '观看档案与检索', '条', 3, 0, 7],
  ]
  const initial = (await rpc('schema')).controls
  for (const [field, section, unit, value, saved, invalid] of fields) {
    const key = 'video-wander.' + field
    const def = initial.find(c => c.key === key)
    assert.deepEqual([def.section, def.unit, def.value], [section, unit, value])
    assert.equal((await rpc('set', { key, value: saved })).ok, true)
    assert.equal((await rpc('set', { key, value: invalid })).ok, false)
  }
  const latest = (await rpc('schema')).controls
  for (const [field, , , , saved] of fields) assert.equal(latest.find(c => c.key === 'video-wander.' + field).value, saved)
  await emitRaw(kernel, privateEvent({ text: '之前哪条视频提过海浪？' }))
  const req = ctx._prompts.at(-1), session = { id: req.sessionId }
  ctx.emit('session/event', session, { type: 'turn/start' })
  ctx.emit('session/event', session, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
  const read = args => ctx.dispatchTool('mcp__qq__watch_read', args, { agent: { session } })
  assert.match((await read({ content: '海浪' })).reason, /关闭/)
  assert.equal((await read({ query: '海浪' })).ok, true)
  assert.equal((await rpc('set', { key: 'video-wander.contentMaxResults', value: 1 })).ok, true)
  assert.equal((await read({ content: '海浪' })).ok, true)
  ctx.emit('session/event', session, { type: 'turn/end' })
})

test('只把自主观看明确想再看的作者和分区记为兴趣，随时间衰减且保留探索', async () => {
  const video = { bvid: 'BV1GJ411x7h7', title: '测试视频甲', duration: 210, owner: { name: '小蓝' }, tname: '科学' }
  const s = setup({ rankItems: [video], cfg: { excludeDays: 0, historyKeepDays: 7 },
    turnCtx: { wakeKind: 'proactive', chatKey: ownerChat.chatKey },
    onPrompt: ({ tools, exec }) => tools.report_watched.execute({ thought: '感想正文', interested: true }, exec) })
  const state = () => JSON.parse(fs.readFileSync(path.join(s.dir, 'video-wander-state.json'), 'utf8'))
  try {
    await s.shared.videoWanderRunNow()
    assert.equal(state().interests.length, 0, '手动观看不写自主兴趣')
    await s.tools.watch_video.execute({}, { agent: { session: { id: 'alone' } } })
    await waitFor(() => !s.shared.watchRunning(), { label: '自主观看完成' })
    const st = state()
    assert.equal(st.interests.length, 1)
    assert.doesNotMatch(JSON.stringify(st.interests), /BV1G|感想正文|测试视频|private:/)
    const day = 86400000
    const pick = (days, explore = false, action, cfg) => {
      const values = [explore ? 0 : 0.75, 0.75]
      const pool = [{ owner: '小蓝' }, { owner: '另一位' }]
      return pickCandidate(pool, { cfg, interests: st.interests, at: st.interests[0].at + day * days,
        random: () => values.shift(), actionOf: v => v === pool[0] ? action : undefined }).owner
    }
    assert.equal(pick(1), '小蓝')
    assert.equal(pick(1, true), '另一位')
    assert.equal(pick(1, false, 'less'), '另一位')
    assert.equal(pick(1, false, 'off'), '另一位')
    assert.equal(pick(4), '另一位')
    assert.equal(pick(4, false, undefined, { interestHalfLifeDays: 14 }), '小蓝')
    assert.equal(pick(1, true, undefined, { explorePercent: 0 }), '小蓝')
    assert.equal(pick(1, false, undefined, { explorePercent: 100 }), '另一位')
    assert.equal(pick(1, false, 'more', { explorePercent: 100 }), '小蓝', '探索不覆盖主人偏好')
    retainInterests(st, 1, st.interests[0].at + 2 * day)
    assert.deepEqual(st.interests, [])
  } finally { s.restore() }
})

test('按感想或字幕搜短语默认只返回三段可见新摘录，保留期、关字幕、删除和磁盘预算即时生效', async () => {
  const owner = { ...ownerChat, isMaster: true, wakeKind: 'private' }
  const s = setup({ turnCtx: owner, cfg: { historyKeepDays: 4 } })
  const { put, prune } = createWatchHistory({ dataDir: s.dir, dsh: s.bot.dsh, log: quiet })
  const search = s.tools.watch_read.execute
  try {
    const ts = Date.now()
    for (let i = 0; i < 6; i++) put({ id: 'v' + i, ts: ts - i * 86400000, title: '片段' + i, channel: 'self',
      bvid: 'BV1GJ411x7h7', thought: i % 2 === 0 ? '蓝色海浪' : '', subtitle: { text: '涟漪'.repeat(2000) + '银色海浪' } })
    const [r, busy] = await Promise.all([search({ content: '海浪' }), search({ content: '海浪' })])
    assert.equal(busy.ok, false)
    assert.equal(r.partial, true)
    assert.deepEqual(r.items.map(row => row.title), ['片段0', '片段1', '片段2'])
    assert.equal(r.items[0].field, '感想')
    assert.equal(r.items[1].field, '字幕')
    assert.match(r.items[1].excerpt, /银色海浪/)
    assert.ok(r.items[1].excerpt.length < 80)
    assert.deepEqual(r.images, [])
    assert.equal((await search({ record_id: r.items[1].record_id, frames: '0' })).items[0].title, '片段1')
    assert.equal((await search({ content: '海浪', message_id: '123' })).ok, false)
    s.cfg.contentMaxResults = 1
    assert.deepEqual((await search({ content: '海浪' })).items.map(item => item.title), ['片段0'])
    s.cfg.contentMaxResults = 3
    const cancelled = new AbortController()
    const inFlight = search({ content: '蓝色' }, { signal: cancelled.signal })
    cancelled.abort()
    assert.equal((await inFlight).ok, false)
    for (const patch of [{ chatKey: 'group:20002' }, { isMaster: false }, { senderQq: 20002 }, { awakeEpoch: 'free' },
      { alarmId: 'alarm' }, { wakeKind: 'proactive' }, { subType: 'group' }]) {
      s.over.turnCtx = { ...owner, ...patch }
      assert.equal((await search({ content: '海浪' })).ok, false)
    }
    s.over.turnCtx = owner
    s.shared.videoSubtitleSettings = () => ({ subtitle: false })
    assert.equal((await search({ content: '银色' })).count, 0)
    s.cfg.historyKeepDays = 1
    assert.equal((await search({ content: '蓝色', days: '30' })).count, 1)
    s.cfg.historyKeepDays = 4
    assert.equal((await search({ content: '蓝色' })).count, 2)
    prune(ts - 86400000)
    assert.equal((await search({ content: '蓝色' })).count, 1)
    s.cfg.contentReadMiB = 1
    s.cfg.contentMaxResults = 999
    for (let i = 0; i < 7; i++) put({ id: 'disk' + i, ts, thought: '累计' + 'x'.repeat(200000) })
    const bounded = await search({ content: '累计' })
    assert.equal(bounded.partial, true)
    assert.equal(bounded.count, 5, '1 MiB 预算不能读完第六个文件')
    s.cfg.contentReadMiB = 2
    assert.equal((await search({ content: '累计' })).count, 6, '手改超范围也只返回 6 段')
    put({ id: 'large', ts, thought: '巨大' + '字'.repeat(100000) })
    const cut = await search({ content: '巨大' })
    assert.equal(cut.count, 0)
    assert.equal(cut.partial, true)
    assert.equal(s.prompts.length + s.readBodies.length + s.delivered.length, 0)
  } finally { s.restore() }
})

test('跑一次：挑视频 → 抽帧 → 交感想 → 发给主人私聊', async () => {
  const s = setup({ cfg: { autoEnabled: true, masterQq: '10001' } })
  try {
    const r = await s.shared.videoWanderRunNow('测试')
    assert.equal(r.ok, true)
    assert.equal(r.to, 'private:10001')
    assert.equal(s.delivered.length, 1)
    assert.equal(s.delivered[0].to, 'private:10001')
    assert.ok(s.delivered[0].text.includes('看了：'), '应带标题行')
    assert.ok(s.delivered[0].text.includes('https://www.bilibili.com/video/'), '应带链接')
    assert.ok(s.delivered[0].text.includes('街道'), '应带感想正文')
    assert.ok(s.prompts[0].imageParts.length > 0, '帧应实际进入模型输入')
    assert.match(s.prompts[0].imageParts[0].mediaType, /^image\//)
    assert.deepEqual(s.shared.__scope.allowed, ['report_watched', 'skip_watching', 'watch_status'])
    const watched = s.selfLogRows.find(row => row.thought)
    assert.match(watched.what, /看完了/)
    assert.match(watched.thought, /街道/, '经历应包含完整感想')
    assert.equal(
      s.selfLogRows.filter(row => String(row.kind) === 'watch').length,
      1,
      '正常看完只记一条，别再另记「开始看」',
    )
  } finally { s.restore() }
})

test('masterQq 留空：回落到 adminQq', async () => {
  const s = setup({ cfg: { autoEnabled: true, masterQq: '' } })
  try {
    const r = await s.shared.videoWanderRunNow('测试')
    assert.equal(r.to, 'private:10001')
  } finally { s.restore() }
})

test('关掉「带标题」和「带链接」：消息只剩感想', async () => {
  const s = setup({ cfg: { autoEnabled: true, sendTitle: false, sendLink: false } })
  try {
    await s.shared.videoWanderRunNow('测试')
    const text = s.delivered[0].text
    assert.equal(text.includes('看了：'), false)
    assert.equal(text.includes('bilibili.com'), false)
    assert.ok(text.includes('街道'))
  } finally { s.restore() }
})

test('感想超字数上限：截断并加省略号', async () => {
  const s = setup({ cfg: { enabled: true, thoughtMaxChars: 30 }, thought: '啊'.repeat(200) })
  try {
    await s.shared.videoWanderRunNow('测试')
    const body = s.delivered[0].text.split('\n\n')[1]
    assert.ok(body.length <= 31, '截断后不该超过上限：' + body.length)
    assert.ok(body.endsWith('…'))
  } finally { s.restore() }
})

test('它选择不写（skip_watching）：不发消息', async () => {
  const s = setup({ cfg: { autoEnabled: true }, skipReason: '这视频没什么可说的' })
  try {
    const r = await s.shared.videoWanderRunNow('测试')
    assert.equal(r.skipped, true)
    assert.equal(s.delivered.length, 0)
  } finally { s.restore() }
})

test('模型没交感想：不发消息（不打扰主人）', async () => {
  const s = setup({ cfg: { autoEnabled: true }, noReport: true })
  try {
    const r = await s.shared.videoWanderRunNow('测试')
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'no_report')
    assert.equal(s.delivered.length, 0)
  } finally { s.restore() }
})

test('侧车挂了：不发消息，等 retryMinutes 后再试', async () => {
  const s = setup({ cfg: { autoEnabled: true }, sidecarFails: true })
  try {
    const r = await s.shared.videoWanderRunNow('测试')
    assert.equal(r.ok, false)
    assert.equal(s.delivered.length, 0)
    const st = s.shared.videoWanderStatus()
    assert.ok(st.lastRunAt > 0)
  } finally { s.restore() }
})

test('排行榜 412：不发消息', async () => {
  const s = setup({ cfg: { autoEnabled: true }, rankFails: true })
  try {
    const r = await s.shared.videoWanderRunNow('测试')
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'no_candidate')
    assert.equal(s.delivered.length, 0)
  } finally { s.restore() }
})

test('时长超过上限的视频不会被挑中', async () => {
  const s = setup({
    cfg: { autoEnabled: true, maxMinutes: 1 },
    rankItems: [{ bvid: 'BV1GJ411x7h7', title: '超长视频', duration: 3600, owner: { name: 'U' }, tname: 'x', stat: {}, desc: '' }],
  })
  try {
    const r = await s.shared.videoWanderRunNow('测试')
    assert.equal(r.reason, 'no_candidate')
  } finally { s.restore() }
})

test('最近看过的不会被再挑中（excludeDays）', async () => {
  const s = setup({
    cfg: { autoEnabled: true, excludeDays: 14 },
    rankItems: [{ bvid: 'BV1GJ411x7h7', title: '唯一候选', duration: 100, owner: { name: 'U' }, tname: 'x', stat: {}, desc: '' }],
  })
  try {
    await s.shared.videoWanderRunNow('第一次')
    assert.equal(s.delivered.length, 1)
    // 第二次：唯一候选已看过 → 挑不到
    const r2 = await s.shared.videoWanderRunNow('第二次')
    assert.equal(r2.reason, 'no_candidate')
    assert.equal(s.delivered.length, 1)
  } finally { s.restore() }
})

test('第一个候选下不动：换下一个（maxPickTries）', async () => {
  const s = setup({
    cfg: { autoEnabled: true, maxPickTries: 3 },
    rankItems: [
      { bvid: 'BV1GJ411x7h7', title: '下不动的', duration: 100, owner: { name: 'U' }, tname: 'x', stat: {}, desc: '' },
      { bvid: 'BV1aa411c7dd', title: '能下的', duration: 100, owner: { name: 'U' }, tname: 'x', stat: {}, desc: '' },
    ],
    sidecarFailBvids: ['BV1GJ411x7h7'],
  })
  try {
    const r = await s.shared.videoWanderRunNow('测试')
    assert.equal(r.ok, true, '应该换到能下的那个')
    assert.equal(r.bvid, 'BV1aa411c7dd')
    assert.equal(s.delivered.length, 1)
  } finally { s.restore() }
})

test('全都下不动：不发消息', async () => {
  const s = setup({
    cfg: { autoEnabled: true, maxPickTries: 2 },
    rankItems: [{ bvid: 'BV1GJ411x7h7', title: '下不动', duration: 100, owner: { name: 'U' }, tname: 'x', stat: {}, desc: '' }],
    sidecarFails: true,
  })
  try {
    const r = await s.shared.videoWanderRunNow('测试')
    assert.equal(r.ok, false)
    assert.equal(s.delivered.length, 0)
  } finally { s.restore() }
})

test('ranking/v2 被风控（-352）时自动走别的接口', async () => {
  const s = setup({ cfg: { autoEnabled: true }, blockV2: true })
  try {
    const r = await s.shared.videoWanderRunNow('测试')
    assert.equal(r.ok, true, '应该从 popular / 旧版排行拿到候选')
    assert.equal(s.delivered.length, 1)
  } finally { s.restore() }
})

test('所有接口都被风控：不发消息，记日志', async () => {
  const s = setup({ cfg: { autoEnabled: true }, allRisked: true })
  try {
    const r = await s.shared.videoWanderRunNow('测试')
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'no_candidate')
    assert.equal(s.delivered.length, 0)
  } finally { s.restore() }
})

test('两段式提交：先回话、后调工具，也能收到（线上真实行为）', async () => {
  const s = setup({ cfg: { autoEnabled: true, reportGraceSec: 5 }, twoPhase: true })
  try {
    const r = await s.shared.videoWanderRunNow('测试')
    assert.equal(r.ok, true, 'turn 结束后才调的工具也要能收到')
    assert.equal(s.delivered.length, 1)
    assert.ok(s.delivered[0].text.includes('街道'))
  } finally { s.restore() }
})

test('watch_video：任务号只允许原会话请求者取消，取消不再交感想', async () => {
  const turnCtx = { chatKey: 'private:10001', sessionId: 'normal', senderQq: 10001 }
  const s = setup({ turnCtx, cfg: { enabled: true } })
  try {
    const r = await s.tools.watch_video.execute({}, { agent: { session: { id: 'normal' } } })
    assert.ok(r.taskId)
    const cancel = (chatKey, senderQq) => s.shared.chatTasks.watch.cancel({ chatKey, senderQq }, r.taskId)
    assert.equal(cancel('group:12345', 10001).ok, false)
    assert.equal(cancel(turnCtx.chatKey, 10002).ok, false)
    assert.equal(s.shared.watchJobs()[0].state, '进行中')
    assert.equal(cancel(turnCtx.chatKey, 10001).ok, true)
    assert.equal(s.shared.watchJobs()[0].state, '已取消')
    for (let i = 0; i < 40 && s.shared.videoWanderStatus().running; i++) await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(s.shared.videoWanderStatus().running, false)
    assert.equal(s.delivered.length, 0, '取消工具只返回结果，由模型决定如何回复')
  } finally { s.restore() }
})

test('watch_video：对话里能自己触发一次观看，立刻返回', async () => {
  const shares = []
  const s = setup({ turnCtx: { chatKey: 'group:20002', sessionId: 'session-normal', senderQq: 10001 },
    cfg: { autoEnabled: true, masterQq: '10002' }, shared: { recordPublicVideo: item => shares.push(item) } })
  try {
    s.bot.pacing = { pause: { paused: () => true } }
    assert.equal(typeof s.tools.watch_video?.execute, 'function', '应注册 watch_video 工具')
    const r = await s.tools.watch_video.execute({}, { agent: { session: { id: 'session-normal' } } })
    assert.equal(r.ok, true, '应该接受这次请求：' + JSON.stringify(r))
    await new Promise((res) => setTimeout(res, 1800))
    assert.equal(s.delivered.length, 1, '看完应该发一条')
    assert.equal(shares.length, 0, '明确点看的内容不进入分享候选')
    assert.equal(s.selfLogRows[0].chatKey, 'private:10002')
    assert.equal((await s.tools.watch_read.execute({})).count, 0, '群中发起的后台观看也不在群中回显私聊感想')
    assert.equal((await s.tools.watch_status.execute()).lastWatched, null)
    s.over.turnCtx = { chatKey: 'private:10002', sessionId: 'recipient' }
    assert.equal((await s.tools.watch_status.execute()).lastWatched.bvid, s.selfLogRows[0].bvid)
    assert.match((await s.tools.watch_read.execute({ bvid: s.selfLogRows[0].bvid })).items[0].thought, /街道/)
    s.over.turnCtx = ownerChat
    assert.match((await s.tools.watch_read.execute({ bvid: s.selfLogRows[0].bvid })).items[0].thought, /街道/)
  } finally { s.restore() }
})

test('自主观看只在确认投递后提供公开标题，安静期间只保留观看记录', async t => {
  for (const mode of ['正常', '安静', '关闭标题', '主动跳过']) await t.test(mode, async () => {
    const shares = []
    const s = setup({ turnCtx: { wakeKind: 'proactive', chatKey: 'private:10001' },
      cfg: { sendTitle: mode !== '关闭标题' }, skipReason: mode === '主动跳过' ? '没话说' : '',
      shared: { recordPublicVideo: item => shares.push({ item, delivered: s.delivered.length }) } })
    try {
      s.bot.pacing = { pause: { paused: target => mode === '安静' && target === 'private:10001' } }
      const r = await s.tools.watch_video.execute({}, { agent: { session: { id: 'normal' } } })
      assert.equal(r.ok, true)
      assert.equal(s.shared.watchRunning(), true, '主回合可以结束，重启检查仍须看到观看任务')
      const end = Date.now() + 5000
      while (s.shared.videoWanderStatus().running && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(s.shared.watchRunning(), false)
      assert.equal(s.selfLogRows.length, 1)
      assert.equal(s.delivered.length, ['正常', '关闭标题'].includes(mode) ? 1 : 0)
      assert.equal(shares.length, mode === '正常' ? 1 : 0)
      if (shares.length) {
        assert.equal(shares[0].delivered, 1)
        assert.deepEqual(Object.keys(shares[0].item).sort(), ['bvid', 'channel', 'title'])
      }
    } finally { s.restore() }
  })
})

test('watch_video：在看视频的会话里拒绝（防递归）', async () => {
  const s = setup({ cfg: { autoEnabled: true } })
  try {
    s.bot.core.scopeOf = (sid) => (sid === 'sess-wander' ? { label: '看视频的地方' } : null)
    const r = await s.tools.watch_video.execute({}, { agent: { session: { id: 'sess-wander' } } })
    assert.equal(r.ok, false)
    assert.match(r.reason, /不能再触发/)
  } finally { s.restore() }
})

test('两条路的配额互不占用：定时器刚看过，对话里照样能看', async () => {
  // 关键回归：原来共用 lastRunAt，定时器跑完 → 主人叫它看 → 它说「刚看过，N 分钟后再来」
  // 用户体感是「根本不是我要它看，是插件硬塞的」。
  const s = setup({ cfg: { autoEnabled: true, everyMinutes: 240, maxPerDay: 6 } })
  try {
    // 先让定时器跑一次（shared 入口等价于「到点自己看」，走 timer 那条计数）
    await s.shared.videoWanderRunNow('到点自己看')
    await new Promise((res) => setTimeout(res, 1800))
    const afterTimer = s.delivered.length
    assert.ok(afterTimer >= 1, '定时器那次应该发出去了')
    // 紧接着对话里再让它看：不该被定时器的冷却挡住
    const r = await s.tools.watch_video.execute({}, { agent: { session: { id: 's1' } } })
    assert.equal(r.ok, true, '对话里不该被定时器的配额挡住：' + JSON.stringify(r))
  } finally { s.restore() }
})

test('对话那条路有自己的冷却（chatCooldownMin），不看定时器的', async () => {
  // 2026-10-30：额度只对「它自己起的念头」生效，所以这里要模拟 proactive 轮
  const s = setup({ turnCtx: { wakeKind: 'proactive' }, cfg: { autoEnabled: true, chatCooldownMin: 30 } })
  try {
    const r1 = await s.tools.watch_video.execute({}, { agent: { session: { id: 's1' } } })
    assert.equal(r1.ok, true)
    await new Promise((res) => setTimeout(res, 1800))
    const r2 = await s.tools.watch_video.execute({}, { agent: { session: { id: 's1' } } })
    assert.equal(r2.ok, false)
    assert.match(r2.reason, /刚看过一个/)
  } finally { s.restore() }
})

test('对话那条路有自己的每日上限（chatMaxPerDay）', async () => {
  const s = setup({ turnCtx: { wakeKind: 'proactive' }, cfg: { autoEnabled: true, chatCooldownMin: 0, chatMaxPerDay: 1 } })
  try {
    const r1 = await s.tools.watch_video.execute({}, { agent: { session: { id: 's1' } } })
    assert.equal(r1.ok, true)
    await new Promise((res) => setTimeout(res, 1800))
    const r2 = await s.tools.watch_video.execute({}, { agent: { session: { id: 's1' } } })
    assert.equal(r2.ok, false)
    assert.match(r2.reason, /今天这样看已经 1 次/)
  } finally { s.restore() }
})

test('chatMaxPerDay=0：对话里完全不允许，定时器不受影响', async () => {
  const s = setup({ turnCtx: { wakeKind: 'proactive' }, cfg: { autoEnabled: true, chatMaxPerDay: 0 } })
  try {
    const r = await s.tools.watch_video.execute({}, { agent: { session: { id: 's1' } } })
    assert.equal(r.ok, false)
    assert.match(r.reason, /设成 0/)
  } finally { s.restore() }
})

test('watch_video：自动看没开也能手动触发（用户点了就是想看）', async () => {
  const s = setup({ cfg: { autoEnabled: false } })
  try {
    const r = await s.tools.watch_video.execute({}, { agent: { session: { id: 'sx' } } })
    assert.equal(r.ok, true, 'autoEnabled=false 只挡定时器，不该挡对话里主动看')
  } finally { s.restore() }
})

test('看画面的提示可在控制台改（watchPrompt），默认带「跟主人说几句」', async () => {
  const s = setup({ cfg: { autoEnabled: true } })
  try {
    await s.shared.videoWanderRunNow('测试')
    const p = (s.prompts[s.prompts.length - 1] || {}).text || ''
    assert.match(p, /只看你看得见的/, '默认提示应该在 prompt 里')
    assert.match(p, /附带几句想对主人说的话/, '默认值应包含这句（用户明确要的）')
  } finally { s.restore() }
})

test('改了 watchPrompt 就按改的来，不再用默认那段', async () => {
  const s = setup({ cfg: { autoEnabled: true, watchPrompt: '这是我自定义的看片要求。' } })
  try {
    await s.shared.videoWanderRunNow('测试')
    const p = (s.prompts[s.prompts.length - 1] || {}).text || ''
    assert.match(p, /这是我自定义的看片要求/)
    assert.equal(p.includes('只看你看得见的'), false, '不该再出现默认那段')
  } finally { s.restore() }
})

test('watchPrompt 被清空：回落到默认，不是「没有任何要求」', async () => {
  const s = setup({ cfg: { autoEnabled: true, watchPrompt: '' } })
  try {
    await s.shared.videoWanderRunNow('测试')
    const p = (s.prompts[s.prompts.length - 1] || {}).text || ''
    assert.match(p, /只看你看得见的/, '清空应回落默认')
  } finally { s.restore() }
})

test('状态落盘：seen 里记下 BV 号，runs 有记录', async () => {
  const s = setup({ cfg: { autoEnabled: true } })
  try {
    await s.shared.videoWanderRunNow('测试')
    const file = path.join(s.dir, 'video-wander-state.json')
    assert.ok(fs.existsSync(file))
    const st = JSON.parse(fs.readFileSync(file, 'utf8'))
    // 挑哪条是随机的（两个候选里随机一个），只断言"有一条被记住"
    const seenIds = Object.keys(st.seen)
    assert.equal(seenIds.length, 1, '应正好记住一条：' + seenIds.join(','))
    assert.match(seenIds[0], /^BV[0-9A-Za-z]{10}$/)
    assert.ok(st.seen[seenIds[0]] > 0)
    assert.equal(st.runs.length, 1)
    assert.equal(st.runs[0].reason, 'sent')
  } finally { s.restore() }
})

test('静默时段内 tick 不启动（手动触发仍可）', () => {
  const s = setup({ cfg: { autoEnabled: true, quietEnabled: true, quietStart: 0, quietEnd: 24 } })
  try {
    const st = s.shared.videoWanderStatus()
    assert.equal(st.quiet.enabled, true)
    assert.equal(st.quiet.active, true, '0-24 应为全天静默')
  } finally { s.restore() }
})

test('maxPerDay = 0 等于自动关掉', () => {
  const s = setup({ cfg: { autoEnabled: true, maxPerDay: 0 } })
  try {
    assert.equal(s.shared.videoWanderStatus().autoEnabled, false)
  } finally { s.restore() }
})

// ── 2026-11-25：间隔从「整小时」改成「分钟」──────────────────
test('everyMinutes：间隔按分钟生效（nextDueAt = 上次 + N 分钟）', async () => {
  const s = setup({ cfg: { autoEnabled: true, everyMinutes: 25 } })
  try {
    const st = s.shared.videoWanderStatus()
    assert.equal(st.everyMinutes, 25)
    // lastRunAt 为 0（还没跑过）→ nextDueAt 就是 25 分钟整；用它反推间隔
    assert.equal(st.nextDueAt, 25 * 60000, '25 分钟应换算成 1,500,000 毫秒')
    // 工具回执里的 timer 段也要走分钟口径，别留两份数
    const tool = await s.tools.watch_status.execute({})
    assert.equal(tool.timer.everyMinutes, 25)
    assert.equal(tool.timer.everyHours, 0.42, '派生的小时值（保留两位）要保留给老消费者')
  } finally { s.restore() }
})

test('everyMinutes 缺省：回落到 30 分钟', () => {
  const s = setup({ cfg: { autoEnabled: true, everyMinutes: undefined } })
  try {
    // 注意：setup() 里 cfg 显式给 everyMinutes，这里覆盖成 undefined，
    const st = s.shared.videoWanderStatus()
    assert.equal(st.everyMinutes, 30, '默认值必须与 schema 一致，不能两处各写一个数')
    assert.equal(st.nextDueAt, 30 * 60000)
  } finally { s.restore() }
})

test('everyMinutes=20：19 分钟没到点不动，20 分钟后才看 —— 分钟级间隔真的能生效', async (t) => {
  const T = Date.now()
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: T })
  const s = setup({ cfg: { autoEnabled: true, everyMinutes: 20, quietEnabled: false } })
  try {
    const stateFile = path.join(s.dir, 'video-wander-state.json')
    const writeStateFile = (lastRunAt) => fs.writeFileSync(stateFile, JSON.stringify({
      lastRunAt, chatLastAt: 0, runs: [], seen: {}, framesPrunedAt: 0,
    }))
    // 装配和重载都使用同一组假时钟，避免留下装配时创建的真实 interval。
    s.bot.shared.videoWanderReload()

    // ① 快进后定时器才执行检查，因此写成 18 分钟前，检查点才是 19 分钟。
    writeStateFile(T - 18 * 60000)
    t.mock.timers.tick(60000)
    await new Promise((res) => setTimeout(res, 300))
    assert.equal(s.delivered.length, 0, '19 分钟未到 20 分钟，不该自己看')

    // ② 上次是 20 分 1 秒前 → 到点，应触发一次
    writeStateFile(T - 20 * 60000 - 1000)
    t.mock.timers.tick(60000)
    for (let i = 0; i < 500 && !s.shared.__concluded; i++) {
      await new Promise((res) => setTimeout(res, 10))
    }
    assert.equal(s.shared.__concluded, 1, '到点后应启动观看并完成模拟提交')
    t.mock.timers.tick(300)
    for (let i = 0; i < 500 && s.shared.videoWanderStatus().running; i++) {
      await new Promise((res) => setTimeout(res, 10))
    }
    assert.equal(s.delivered.length, 1, '过了 20 分钟应触发一次（整小时口径下这里要等满 1 小时）')
  } finally {
    s.restore()
    t.mock.timers.reset()
  }
})

test('migrateConfig：老配置 everyHours:1 → everyMinutes:60，节奏不变', () => {
  const out = plugin.migrateConfig({ autoEnabled: true, everyHours: 1 })
  assert.equal(out.everyMinutes, 60, '老配置的 1 小时必须折成 60 分钟，不能静默退回默认 30')
  assert.equal(out.everyHours, 1, '旧键保留（回滚到旧版本时节奏还是原来那个值）')
  assert.equal(out.autoEnabled, true, '其余键原样保留')
})

test('migrateConfig：已有 everyMinutes 时不被旧键覆盖', () => {
  const out = plugin.migrateConfig({ everyHours: 4, everyMinutes: 20 })
  assert.equal(out.everyMinutes, 20, '新键优先，老键不能覆盖用户刚设的值')
})

test('migrateConfig：没配过间隔 / 值非法 → 原样返回（交给 schema 默认值）', () => {
  const a = { enabled: true }
  assert.equal(plugin.migrateConfig(a), a)
  const b = { everyHours: 0 }
  assert.equal(plugin.migrateConfig(b), b)
  const c = { everyHours: 'abc' }
  assert.equal(plugin.migrateConfig(c), c)
})

test('migrateConfig：不修改入参（纯函数）', () => {
  const raw = { everyHours: 2 }
  plugin.migrateConfig(raw)
  assert.equal(raw.everyMinutes, undefined, '不能顺手把调用方的对象改了（内核还在用它做 raw 快照）')
})

test('migrateConfig：小时值超范围时夹到 1~4320 分钟', () => {
  assert.equal(plugin.migrateConfig({ everyHours: 100 }).everyMinutes, 4320, '100 小时超出上限，夹到 4320')
  assert.equal(plugin.migrateConfig({ everyHours: 0.001 }).everyMinutes, 1, '极小值夹到下限 1 分钟')
})

// ── 2026-11-25：长视频分档（与「文件与图片」页两个视频插件对齐）──────
test('长视频分档：抽帧请求带上 framesLong 与 framesSplitSec（分钟换秒）', async () => {
  const s = setup({ cfg: { autoEnabled: true, frames: 8, framesLong: 12, framesSplitMin: 10 } })
  try {
    await s.shared.videoWanderRunNow('测试')
    const body = s.readBodies[0]
    assert.ok(body, '应请求过侧车 /read')
    assert.equal(body.frames, 8, '短视频帧数照旧')
    assert.equal(body.framesLong, 12, '长视频帧数要传下去（侧车 pickFrames 用它）')
    assert.equal(body.framesSplitSec, 600, '10 分钟应换成 600 秒传给侧车')
  } finally { s.restore() }
})

test('长视频分档：面板上的「多长算长视频」真能改（20 分钟 = 1200 秒）', async () => {
  const s = setup({ cfg: { autoEnabled: true, frames: 8, framesLong: 16, framesSplitMin: 20 } })
  try {
    await s.shared.videoWanderRunNow('测试')
    const body = s.readBodies[0]
    assert.equal(body.framesLong, 16)
    assert.equal(body.framesSplitSec, 1200)
  } finally { s.restore() }
})

test('未配置抽帧和时长时，侧车收到短片 10 帧、长片 13 帧、上限 40 分钟', async () => {
  const s = setup({ cfg: { autoEnabled: true, frames: undefined, framesLong: undefined, framesSplitMin: undefined, maxMinutes: undefined } })
  try {
    await s.shared.videoWanderRunNow('测试')
    const body = s.readBodies[0]
    assert.equal(body.frames, 10)
    assert.equal(body.framesLong, 13)
    assert.equal(body.maxSeconds, 40 * 60)
    assert.equal(body.framesSplitSec, 600, '缺省回落 10 分钟')
  } finally { s.restore() }
})

test('长视频分档：帧数被夹在合法范围（侧车硬上限 24，最小 1）', async () => {
  const s = setup({ cfg: { autoEnabled: true, framesLong: 999, framesSplitMin: 1 } })
  try {
    await s.shared.videoWanderRunNow('测试')
    const body = s.readBodies[0]
    assert.equal(body.framesLong, 24, '超过侧车上限要夹到 24，不能把离谱值传下去')
    assert.equal(body.framesSplitSec, 60, '1 分钟至少 60 秒')
  } finally { s.restore() }
})

// ── 2026-10-30 线上：它点了「去看」，但看完的结果没回到它自己的记录里 ─────
test('WATCH-READ 翻自己看过的视频：给完整感想，并能带出当时抽的帧', async () => {
  const s = setup({ turnCtx: ownerChat, cfg: { autoEnabled: true, masterQq: '10001' } })
  try {
    await s.shared.videoWanderRunNow('测试')
    // ① 帧要留一份自己的（侧车 10 分钟就删）
    const framesRoot = path.join(s.dir, 'state', 'video-wander', 'frames')
    assert.ok(fs.existsSync(framesRoot), '要把帧留在自己这儿，不能只靠侧车的临时目录')
    const days = fs.readdirSync(framesRoot)
    assert.ok(days.length >= 1, '按天分目录')
    // 挑中的是哪条视频不固定（随机），别钉死 bvid
    const watched = s.selfLogRows.find((r) => String(r.thought || '').trim())
    assert.ok(watched?.bvid, '流水账里要记下这次看的是哪条')
    const bvidDir = path.join(framesRoot, days[0], watched.bvid)
    assert.ok(fs.existsSync(bvidDir), '按 bvid 分目录')
    assert.ok(fs.readdirSync(bvidDir, { recursive: true }).some((f) => /\.jpg$/i.test(f)), '帧文件要真的在')

    // ② watch_read 要把感想原文带出来 + 帧路径
    const r = await s.tools.watch_read.execute({ bvid: watched.bvid })
    assert.equal(r.ok, true)
    // 正常看完只记一条（「看完了」），不再先记「看了」；
    // watch_read 按 bvid 找带感想的即可。
    const mine = r.items.filter((it) => it.bvid === watched.bvid && /街道/.test(it.thought))
    assert.equal(mine.length, 1, '刚看的那一条要能查到，且带完整感想原文')
    assert.ok(r.items[0].frames.length >= 1, '带上当时抽的帧')
    assert.ok(r.images.length >= 1, 'images 里给可读的图片路径')
  } finally { s.restore() }
})

test('WATCH-READ 只看到保留期内；按 bvid 查单条；没交感想要如实说', async () => {
  const s = setup({ turnCtx: ownerChat, cfg: { autoEnabled: true, masterQq: '10001', historyKeepDays: 30 } })
  try {
    const old = Date.now() - 20 * 86400 * 1000
    s.selfLogRows.push({ kind: 'watch', ts: old, at: '09:00', bvid: 'BVold', what: '看完了「很久以前」', thought: '早忘光了' })
    s.selfLogRows.push({ kind: 'watch', ts: Date.now(), at: '10:00', bvid: 'BVempty', what: '看完了「没交感想的那条」', thought: '' })

    const r = await s.tools.watch_read.execute({ days: '3' })
    assert.equal(r.count, 1, '缩短查询窗口不应返回 20 天前的记录')
    assert.equal(r.items[0].thought, undefined, '即使只有一条，最近列表也只给索引')
    const selected = await s.tools.watch_read.execute({ record_id: r.items[0].record_id })
    assert.match(selected.items[0].thought, /没交感想/, '没感想要说没有，别让它编')

    const one = await s.tools.watch_read.execute({ bvid: 'BVold', days: '30' })
    assert.equal(one.items.length, 1, '按 bvid + 放宽天数能查到')
    assert.equal(one.items[0].bvid, 'BVold')

    const none = await s.tools.watch_read.execute({ bvid: 'BVnotexist' })
    assert.equal(none.items.length, 0)
    assert.match(String(none.note), /没找到/)
  } finally { s.restore() }
})

test('多条匹配只列短索引，分页末条仍需选取，重复 BV 可定位原次画面和字幕', async () => {
  const s = setup({ turnCtx: ownerChat })
  try {
    const { put } = createWatchHistory({ dataDir: s.dir, dsh: s.bot.dsh, log: quiet })
    const read = s.tools.watch_read.execute
    const ts = Date.now(), bvid = 'BV1GJ411x7h7'
    for (let i = 0; i < 6; i++) {
      const file = path.join(s.dir, i + '.jpg')
      fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, i]))
      put({ id: 'session:example:' + i, ts: ts - i * 1000, bvid, title: '片段' + i + '长'.repeat(100),
        thought: '当时感想' + i, frames: [{ file }], subtitle: { text: '字幕' + i + '词'.repeat(5000) } })
    }
    const page = await read({ query: '片段' })
    assert.equal(page.count, 6)
    assert.equal(page.nextOffset, 5)
    assert.equal(page.items.length, 5)
    assert.equal(new Set(page.items.map(r => r.record_id)).size, 5)
    assert.ok(page.items.every(r => r.title.endsWith('…')))
    const tail = await read({ query: '片段', offset: '5' })
    assert.equal(tail.items.length, 1)
    for (const result of [page, tail, await read({})]) {
      assert.equal(result.images.length, 0)
      assert.doesNotMatch(JSON.stringify(result), /感想|字幕|session:example|\.jpg/)
    }
    const record_id = page.items[2].record_id
    put({ id: 'new', ts: ts + 1, bvid, title: '新一次', thought: '最新感想', frames: [] })
    put({ id: 'different', ts: ts + 2, bvid: 'BV1gJ411x7h7', title: '仅大小写不同的另一条', frames: [] })
    assert.equal((await read({ bvid })).items[0].thought, '最新感想')
    const byPage = await read({ bvid, offset: '3', frames: '0' })
    assert.equal(byPage.items[0].record_id, record_id)
    assert.equal(byPage.images.length, 0)
    assert.match(byPage.note, /本条 record_id.*省略 frames/)
    assert.match(byPage.items[0].subtitle.text, /^字幕2/)
    for (const result of [await read({ record_id }), await read({ query: '片段2' })]) {
      assert.equal(result.items[0].thought, '当时感想2')
      assert.equal(result.note, undefined)
      assert.equal(result.images.length, 1)
      assert.equal(Buffer.from(result.images[0].data, 'base64').at(-1), 2)
    }
    assert.equal(s.prompts.length + s.readBodies.length + s.delivered.length, 0)
  } finally { s.restore() }
})

test('观看记录号只作定位，群聊不继承主人私聊权限，公开视频不回填私人内容', async () => {
  const s = setup({ turnCtx: ownerChat })
  try {
    const { put } = createWatchHistory({ dataDir: s.dir, dsh: s.bot.dsh, log: quiet })
    const read = s.tools.watch_read.execute
    const original = { ts: Date.now(), bvid: 'BV1GJ411x7h7', title: '公开标题', channel: 'timer',
      sessionId: 'watch-session', status: 'reported', thought: '私人感想', subtitle: { text: '私人字幕' },
      frames: [{ file: path.join(s.dir, 'f0.jpg') }] }
    put({ ...original, id: 'public' })
    put({ ...original, id: 'private', bvid: 'BV1aa411c7dd', title: '后台点看', channel: 'master', chatKey: ownerChat.chatKey })
    put({ ...original, id: 'unknown', bvid: 'BVold', title: '未知来源', channel: '' })
    put({ ...original, id: 'incorrect', bvid: 'BVincorrect', title: '旧误记群', channel: 'master', chatKey: 'group:20002' })
    put({ ...original, id: 'inline', bvid: 'BVinline', title: '旧就地观看', channel: 'master', status: 'inline', sessionId: 'origin', thought: '' })
    const records = await read({})
    assert.equal(records.count, 5)
    assert.equal((await read({ bvid: original.bvid })).items[0].thought, '私人感想')
    s.over.turnCtx = { ...ownerChat, chatKey: 'group:20002', isMaster: true, sessionId: 'another' }
    for (const row of records.items) {
      assert.equal((await read({ record_id: row.record_id })).count, 0)
    }
    const list = await read({})
    assert.equal(list.count, 1)
    assert.equal(list.items[0].publicOnly, true)
    const pub = await read({ bvid: original.bvid })
    assert.match(pub.items[0].url, /BV1GJ411x7h7/)
    assert.doesNotMatch(JSON.stringify([pub, list]), /私人|record_id|watch-session|后台点看|未知来源|\.jpg/)
    s.over.turnCtx.sessionId = 'origin'
    assert.equal((await read({ bvid: 'BVinline' })).items[0].title, '旧就地观看')
    s.over.turnCtx = { chatKey: 'private:10002', sessionId: 'recipient' }
    const recipient = { ...original, id: 'recipient', bvid: 'BVsent', channel: 'master', chatKey: 'private:10002' }
    put({ ...recipient, sent: false })
    assert.equal((await read({ bvid: 'BVsent' })).count, 0)
    put({ ...recipient, sent: false, thought: '' })
    assert.equal((await read({ bvid: 'BVsent' })).count, 0, '感想为空也不开放后台字幕或图片')
    put({ ...recipient, sent: true })
    assert.equal((await read({ bvid: 'BVsent' })).items[0].thought, '私人感想')
    s.over.turnCtx = null
    assert.equal((await read({})).ok, false)
  } finally { s.restore() }
})

test('就地观看仅当前聊天及主人可见，观看状态也不向别处暴露片名', async () => {
  const s = setup({ turnCtx: { chatKey: 'group:20001', sessionId: 'first' } })
  try {
    const url = 'BV1GJ411x7h7'
    await s.tools.watch_now.execute({ url }, { agent: { session: { id: 'first' } } })
    s.over.turnCtx.sessionId = 'second'
    assert.equal((await s.tools.watch_read.execute({ bvid: url })).images.length, 1)
    assert.equal((await s.tools.watch_status.execute()).lastWatched.bvid, url)
    assert.doesNotMatch(JSON.stringify(s.shared.videoWanderStatus().recent), /group:20001/)
    s.over.turnCtx.chatKey = 'group:20002'
    assert.equal((await s.tools.watch_read.execute({ bvid: url })).count, 0)
    assert.equal((await s.tools.watch_status.execute()).lastWatched, null)
    s.over.turnCtx = ownerChat
    assert.equal((await s.tools.watch_read.execute({ bvid: url })).images.length, 1)
  } finally { s.restore() }
})

test('连续视频使用不同会话；原映射保留；过期 self-log 不影响重载后读感想和留帧', async () => {
  const s = setup()
  let reloaded
  try {
    await s.shared.videoWanderRunNow('第一条')
    await s.shared.videoWanderRunNow('第二条')
    assert.notEqual(s.prompts[0].sid, s.prompts[1].sid)
    assert.equal(s.bot.dsh.sessions.get('desk:video-wander'), 'old-wander')
    assert.equal(s.shared.__concluded, 2, '每次报告通过宿主接口结束，不额外要求模型确认')
    assert.ok(s.prompts.every((p) => p.imageParts.length === 1), '只发送本条视频的画面')
    const bvid = s.selfLogRows[0].bvid
    s.selfLogRows.length = 0
    s.shared.__dispose?.()
    reloaded = setup({ dir: s.dir, turnCtx: ownerChat })
    const r = await reloaded.tools.watch_read.execute({ bvid })
    assert.equal(r.items.length, 1)
    assert.match(r.items[0].thought, /街道/)
    assert.ok(r.images.length > 0)
    assert.equal(reloaded.delivered.length, 0, '查询旧记录不发送 QQ 消息')
  } finally { reloaded?.restore(); s.restore() }
})

test('最终提交只接受当前观看的首次结果；旧会话及重复提交不能覆盖', async () => {
  const replies = []
  const s = setup({ turnCtx: ownerChat, onPrompt: async ({ tools, sid, exec }) => {
    replies.push(await tools.report_watched.execute({ thought: '旧会话内容' }, { ...exec, agent: { session: { id: 'old-wander' } } }))
    replies.push(await tools.report_watched.execute({ thought: '应保留的最终感想' }, exec))
    replies.push(await tools.skip_watching.execute({ reason: '不应覆盖' }, exec))
    assert.ok(sid)
  } })
  try {
    await s.shared.videoWanderRunNow('测试')
    assert.deepEqual(replies.map((r) => r.ok), [false, true, false])
    assert.equal(s.delivered.length, 1)
    assert.match(s.delivered[0].text, /应保留的最终感想/)
    assert.equal(s.shared.__concluded, 1)
    assert.equal((await s.tools.watch_read.execute({ bvid: s.selfLogRows[0].bvid })).items[0].thought, '应保留的最终感想')
  } finally { s.restore() }
})

test('旧观看记录补建索引：原始材料配对成功报告，忽略压缩摘要，重载不重复', async () => {
  const ts = Date.now() - 86400000
  const message = (seq, title, surfaceOp = 'append') => ({ type: 'user/message', seq, time: ts, surfaceOp,
    data: { content: [{ type: 'text', text: '[看视频的地方]\n视频：' + title }] } })
  const events = [message(1, '旧视频完整标题'),
    { type: 'tool/call', seq: 2, data: { name: 'mcp__qq__report_watched', callId: 'r', arguments: JSON.stringify({ thought: '旧感想原文' }) } },
    { type: 'tool/result', seq: 3, data: { message: { source: { callId: 'r' }, content: [{ type: 'text', text: '{"ok":true}' }] } } },
    message(4, '压缩摘要不可当成观看', { op: 'replace', startSeq: 1, endSeq: 3 })]
  const s = setup({ turnCtx: ownerChat, legacyEvents: events })
  try {
    s.selfLogRows.push({ kind: 'watch', ts: ts + 1000, bvid: 'BVold', what: '看完了「旧视频完整标题」', thought: '截短的旧感想' })
    const day = new Date(ts)
    const dayName = [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-')
    const fd = path.join(s.dir, 'state', 'video-wander', 'frames', dayName, 'BVold')
    fs.mkdirSync(fd, { recursive: true })
    fs.copyFileSync(path.join(s.dir, 'f0.jpg'), path.join(fd, '00.jpg'))
    const r = await s.tools.watch_read.execute({ bvid: 'BVold' })
    assert.equal(r.count, 1)
    assert.equal(r.items[0].thought, '旧感想原文')
    assert.equal(r.items[0].sessionId, 'old-wander')
    assert.equal(r.images.length, 1)
    assert.equal((await s.tools.watch_read.execute({ query: '压缩摘要' })).count, 0)
    assert.equal((await s.tools.watch_read.execute({})).count, 1)
    assert.equal(s.prompts.length, 0, '索引迁移不能调用模型')
    const { put } = createWatchHistory({ dataDir: s.dir, dsh: s.bot.dsh, log: quiet })
    put({ id: 'another', ts, bvid: 'BVold', title: '同天又看' })
    const ambiguous = await s.tools.watch_read.execute({ record_id: r.items[0].record_id })
    assert.equal(ambiguous.images.length, 0, '同日旧版帧不能确定是哪一次时不传图片')
    put({ id: 'another', ts, bvid: 'BVold', title: '同天又看', frames: [] })
    assert.equal((await s.tools.watch_read.execute({ query: '同天又看' })).images.length, 0, '新版未留帧不借用同日旧帧')
  } finally { s.restore() }
})

test('保留期控制查询窗和分页；查询及修改天数不提前清理档案', async () => {
  const s = setup({ turnCtx: ownerChat, cfg: { historyKeepDays: 30 } })
  try {
    for (let i = 0; i < 8; i += 1) s.selfLogRows.push({ kind: 'watch', ts: Date.now() - i * 86400000,
      bvid: 'BV' + i, what: '看完了「历史测试' + i + '」', thought: '感想' + i })
    const first = await s.tools.watch_read.execute({ frames: '0' })
    assert.equal(first.items.length, 5)
    assert.equal(first.nextOffset, 5)
    const next = await s.tools.watch_read.execute({ offset: String(first.nextOffset), frames: '0' })
    assert.equal(next.items.length, 3)
    assert.equal((await s.tools.watch_read.execute({ record_id: next.items[2].record_id })).items[0].thought, '感想7')
    assert.equal((await s.tools.watch_read.execute({ query: '历史测试7' })).items[0].thought, '感想7')
    s.cfg.historyKeepDays = 3
    assert.equal((await s.tools.watch_read.execute({ record_id: next.items[2].record_id })).count, 0)
    const pruned = await s.tools.watch_read.execute({ bvid: 'BV7', days: '30' })
    assert.equal(pruned.count, 0)
    const files = fs.readdirSync(path.join(s.dir, 'state', 'video-wander', 'history', 'records'))
    assert.equal(files.length, 8, '物理清理须等待23:00，查询不能触发删除')
    s.cfg.historyKeepDays = 30
    assert.equal((await s.tools.watch_read.execute({ bvid: 'BV7' })).count, 1, '未到清理时间，可按调大的窗口查询尚存记录')
    assert.equal(s.selfLogRows.length, 8, '原始 self-log 由原保留策略管理')
    assert.equal(s.bot.dsh.sessions.get('desk:video-wander'), 'old-wander')
  } finally { s.restore() }
})

test('每日北京时间23:00清理超过3天的档案和帧；重载、观看、查询与改配置不额外扫描', async (t) => {
  const begin = Date.parse('2026-12-02T22:59:00+08:00')
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: begin })
  const s = setup({ turnCtx: ownerChat })
  const framesRoot = path.join(s.dir, 'state', 'video-wander', 'frames')
  const stale = (name, ts, nested = false) => {
    const d = path.join(framesRoot, '2026-11-29', name, ...(nested ? ['watch-id'] : []))
    fs.mkdirSync(d, { recursive: true })
    const file = path.join(d, '00.jpg')
    fs.writeFileSync(file, 'x')
    fs.utimesSync(file, ts / 1000, ts / 1000)
    return file
  }
  try {
    const expiredAt = begin - 3 * 86400000 - 60000
    const liveAt = begin - 3 * 86400000 + 120000
    const archivedSessions = []
    const archiveFailures = new Set(['retry-session'])
    for (const [key, sid] of [['desk:video-wander:old', 'old-session'],
      ['desk:video-wander:live', 'live-session'], ['desk:video-wander:busy', 'busy-session'],
      ['desk:video-wander:retry', 'retry-session']]) s.bot.dsh.sessions.set(key, sid)
    s.over.sessionSummaries = [
      { sessionId: 'old-session', updatedAt: expiredAt, running: false },
      { sessionId: 'live-session', updatedAt: liveAt, running: false },
      { sessionId: 'busy-session', updatedAt: expiredAt, running: true },
      { sessionId: 'retry-session', updatedAt: expiredAt, running: false },
    ]
    s.over.archiveFailures = archiveFailures
    s.over.archivedSessions = archivedSessions
    const oldFrame = stale('BVold', expiredAt)
    const liveFrame = stale('BVlive', liveAt, true)
    s.selfLogRows.push({ kind: 'watch', ts: expiredAt, bvid: 'BVold', what: '看完了「旧视频」', thought: '旧感想' },
      { kind: 'watch', ts: liveAt, bvid: 'BVlive', what: '看完了「边界内视频」', thought: '边界内感想' })
    await s.tools.watch_read.execute({})
    const recordsDir = path.join(s.dir, 'state', 'video-wander', 'history', 'records')
    assert.equal(fs.readdirSync(recordsDir).length, 2)
    s.shared.videoWanderReload()
    s.bot.currentTurn = () => ({ ...ownerChat, wakeKind: 'at' })
    assert.equal((await s.tools.watch_now.execute({}, { agent: { session: { id: 'private-test' } } })).ok, true)
    assert.ok(fs.existsSync(oldFrame), '重载、查询和观看均不清理过期帧')
    const status = s.shared.videoWanderStatus()
    assert.equal(status.frames.keepDays, 3)
    assert.equal(status.frames.cleanupTime, '23:00')
    assert.equal(status.frames.nextCleanupAt, Date.parse('2026-12-02T23:00:00+08:00'))
    t.mock.timers.tick(59000)
    assert.ok(fs.existsSync(oldFrame), '到点前不清理')
    t.mock.timers.tick(1000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(fs.existsSync(oldFrame), false, '23:00删除超过保留期的旧版帧')
    assert.deepEqual(archivedSessions, ['old-session'], '只归档到期且空闲的视频会话')
    assert.equal(s.bot.dsh.sessions.get('desk:video-wander:old'), 'old-session', '归档不清除会话映射')
    assert.equal(archivedSessions.includes('live-session'), false, '未满保留期的会话保留')
    assert.equal(archivedSessions.includes('busy-session'), false, '宿主报告仍运行的会话保留')
    assert.equal(archivedSessions.includes('retry-session'), false, '归档失败的会话保留')
    assert.ok(fs.existsSync(liveFrame), '同一天未满3天的新目录帧必须保留')
    assert.equal(fs.readdirSync(recordsDir).length, 2, '旧档案删除，新观看和边界内档案保留')
    assert.equal((await s.tools.watch_read.execute({ bvid: 'BVlive' })).items[0].thought, '边界内感想')
    const st = JSON.parse(fs.readFileSync(path.join(s.dir, 'video-wander-state.json'), 'utf8'))
    assert.equal(st.framesPrunedAt, Date.now())

    const lateFrame = stale('BVlate', expiredAt, true)
    st.interests = [{ owner: '作者', category: '分区', at: liveAt }]
    fs.writeFileSync(path.join(s.dir, 'video-wander-state.json'), JSON.stringify(st))
    s.cfg.historyKeepDays = 1
    archiveFailures.delete('retry-session')
    s.shared.videoWanderReload()
    await s.tools.watch_read.execute({})
    assert.ok(fs.existsSync(lateFrame), '改天数、重载、查询不立即清理')
    t.mock.timers.tick(86400000 - 1000)
    assert.ok(fs.existsSync(lateFrame), '一整天内不重复清理')
    t.mock.timers.tick(1000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(fs.existsSync(lateFrame), false, '下一次23:00按新天数清理')
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.dir, 'video-wander-state.json'), 'utf8')).interests, [])
    assert.ok(archivedSessions.includes('live-session'), '延长一天后已到期的原始会话归档')
    assert.ok(archivedSessions.includes('retry-session'), '上次归档失败的会话在下一次清理重试')
    assert.equal(archivedSessions.includes('busy-session'), false, '仍在运行的会话始终交给宿主保护')
    assert.equal(fs.existsSync(liveFrame), false)
    assert.equal(fs.readdirSync(recordsDir).length, 0)
    assert.equal(s.selfLogRows.length, 3, '原始self-log不被档案清理改写')
    assert.equal(s.bot.dsh.sessions.get('desk:video-wander'), 'old-wander')

    const disabledFrame = stale('BVdisabled', expiredAt)
    s.cfg.enabled = false
    s.shared.videoWanderReload()
    assert.equal(s.shared.videoWanderStatus().frames.nextCleanupAt, 0)
    t.mock.timers.tick(86400000)
    assert.ok(fs.existsSync(disabledFrame), '停用插件取消清理定时器')
    s.cfg.enabled = true
    s.shared.videoWanderReload()
    assert.ok(fs.existsSync(disabledFrame), '重新启用也等待下一次23:00')
    s.shared.__dispose()
    t.mock.timers.tick(86400000)
    assert.ok(fs.existsSync(disabledFrame), '卸载后不再清理')
  } finally { s.restore() }
})

// ── 2026-10-30：watch_now（在当前对话里真的看）───────────────────
test('watch_now：抽到的帧随当前工具回执返回，不换会话', async () => {
  const s = setup({ cfg: { autoEnabled: true } })
  try {
    const turnCtx = { wakeKind: 'at' }
    s.bot.currentTurn = () => turnCtx
    const r = await s.tools.watch_now.execute({}, { agent: { session: { id: 's1' } } })
    assert.equal(r.ok, true)
    assert.equal(r.frames, 1, '示例侧车只回一帧')
    assert.equal(r.images.length, 1, '帧必须跟随当前工具回执')
    assert.ok(r.images[0].data)
    assert.ok(r.frames > 0)
    assert.ok(r.url.includes('bilibili'))
    assert.match(r.message, /你现在就把看到的说出来/, '要明确让它自己开口，而不是等转述')
  } finally { s.restore() }
})

test('watch_now：不在任何一轮对话里 → 明确拒绝（它只能聊天里用）', async () => {
  const s = setup({ cfg: { autoEnabled: true } })
  try {
    s.bot.currentTurn = () => null
    const r = await s.tools.watch_now.execute({}, { agent: { session: { id: 's1' } } })
    assert.equal(r.ok, false)
    assert.match(r.reason, /不在任何一轮对话里/)
  } finally { s.restore() }
})

test('watch_now：自己起的念头受 chatMaxPerDay 限制', async () => {
  const s = setup({ cfg: { autoEnabled: true, chatMaxPerDay: 0 } })
  try {
    s.bot.currentTurn = () => ({ wakeKind: 'proactive' })
    const r = await s.tools.watch_now.execute({}, { agent: { session: { id: 's1' } } })
    assert.equal(r.ok, false)
    assert.match(r.reason, /主动接话观看每日上限.*设成 0/)
  } finally { s.restore() }
})

test('普通点看连续两次仍用点看额度，不受自主观看冷却影响', async () => {
  const s = setup({ cfg: { autoEnabled: true, chatCooldownMin: 30, chatMaxPerDay: 1 } })
  try {
    for (const wakeKind of ['at', 'private']) {
      s.bot.currentTurn = () => ({ wakeKind, isMaster: true })
      const r = await s.tools.watch_now.execute({}, { agent: { session: { id: 's1' } } })
      assert.equal(r.ok, true)
      assert.equal(r.channel, 'master')
    }
    const st = s.shared.videoWanderStatus()
    assert.equal(st.self.todayCount, 0)
    assert.equal(st.master.todayCount, 2)
  } finally { s.restore() }
})

test('回归：主动接话起的轮才是 self（这条才占额度）', async () => {
  const s = setup({ cfg: { autoEnabled: true, chatMaxPerDay: 1 } })
  try {
    s.bot.currentTurn = () => ({ wakeKind: 'proactive' })
    const r = await s.tools.watch_now.execute({}, { agent: { session: { id: 's1' } } })
    assert.equal(r.ok, true)
    assert.equal(r.channel, 'self')
    const st = s.shared.videoWanderStatus()
    assert.equal(st.self.todayCount, 1)
  } finally { s.restore() }
})

test('重置额度：只清「自己起的念头」的次数与冷却，不动主人叫的', async () => {
  const s = setup({ cfg: { autoEnabled: true, chatCooldownMin: 30, chatMaxPerDay: 1 } })
  try {
    // 自己看一次（占额度）
    s.bot.currentTurn = () => ({ wakeKind: 'proactive' })
    await s.tools.watch_now.execute({}, { agent: { session: { id: 's1' } } })
    // 主人叫看一次（不占额度）
    s.bot.currentTurn = () => ({ wakeKind: 'private', isMaster: true })
    await s.tools.watch_now.execute({}, { agent: { session: { id: 's1' } } })
    let st = s.shared.videoWanderStatus()
    assert.equal(st.self.todayCount, 1)
    assert.equal(st.master.todayCount, 1)

    const r = s.shared.videoWanderResetQuota()
    assert.equal(r.ok, true)
    st = s.shared.videoWanderStatus()
    assert.equal(st.self.todayCount, 0, '自己那份要清空')
    assert.equal(st.master.todayCount, 1, '主人叫的不能跟着被清掉')
    assert.equal(st.self.lastAt, null, '冷却时间戳要清（0 会被 stats 渲染成 null）')
  } finally { s.restore() }
})

test('重置后：本来被冷却挡住的自看又能看了', async () => {
  const s = setup({ cfg: { autoEnabled: true, chatCooldownMin: 30 } })
  try {
    s.bot.currentTurn = () => ({ wakeKind: 'proactive' })
    await s.tools.watch_now.execute({}, { agent: { session: { id: 's1' } } })
    // 冷却中：再自看会被挡
    const blocked = await s.tools.watch_now.execute({}, { agent: { session: { id: 's1' } } })
    assert.equal(blocked.ok, false)
    assert.match(blocked.reason, /刚看过一个/)
    // 重置后放行
    s.shared.videoWanderResetQuota()
    const ok = await s.tools.watch_now.execute({}, { agent: { session: { id: 's1' } } })
    assert.equal(ok.ok, true)
  } finally { s.restore() }
})

test('watch_now 传 url：直接看这条，不挑热门；非 B 站链接如实拒绝', async () => {
  const s = setup({ turnCtx: { wakeKind: 'private' } })
  try {
    const exec = { agent: { session: { id: 'sess-test' } } }
    const r = await s.tools.watch_now.execute({ url: 'https://www.bilibili.com/video/BV1GJ411x7h7?spm_id_from=333' }, exec)
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(s.readBodies.length, 1, '只该打一次侧车 /read')
    assert.equal(s.readBodies[0].url, 'https://www.bilibili.com/video/BV1GJ411x7h7', 'query 要剥掉、只用 BV 链接')
    assert.ok(r.frames > 0)
    assert.equal(r.bvid, 'BV1GJ411x7h7')

    // 裸 BV 号也认
    const r2 = await s.tools.watch_now.execute({ url: 'BV1GJ411x7h7' }, exec)
    assert.equal(r2.ok, true)

    // 不是 B 站链接：不下载、不猜，直接说清
    const before = s.readBodies.length
    const bad = await s.tools.watch_now.execute({ url: 'https://example.com/video/BV1GJ411x7h7' }, exec)
    assert.equal(bad.ok, false)
    assert.match(bad.reason, /不是 B 站视频/)
    assert.equal(s.readBodies.length, before, '认不出的链接不该去打侧车')
  } finally { s.restore() }
})

test('字幕贯通：当前观看和独立观看都同步设置、提供字幕，重载后仍能回看', async (t) => {
  for (const mode of ['inline', 'background']) await t.test(mode, async () => {
    let s
    let reloaded
    let syncs = 0
    const shared = {
      videoSubtitleSettings: () => ({ subtitle: true, subtitleMaxChars: 500 }),
      syncVideoSidecar: async (url) => {
        assert.equal(url, 'http://127.0.0.1:3972')
        assert.equal(s.readBodies.length, 0, '读取前同步登录态与字幕设置')
        syncs += 1
      },
    }
    s = setup({ shared, turnCtx: ownerChat, sidecarData: {
      subtitleStatus: 'available', subtitle: { text: '字幕内容'.repeat(200), lines: 80, truncated: false },
    } })
    try {
      if (mode === 'inline') {
        const r = await s.tools.watch_now.execute({}, { agent: { session: { id: 's1' } } })
        assert.equal(r.subtitle.text.length, 500)
        assert.equal(r.subtitle.truncated, true)
        assert.equal(r.subtitleStatus, 'available')
      } else {
        await s.shared.videoWanderRunNow('字幕测试')
        assert.match(s.prompts[0].text, /平台字幕/)
        assert.ok(s.prompts[0].text.includes('字幕内容'.repeat(125)))
        assert.doesNotMatch(s.prompts[0].text, /没有完整对白/)
      }
      assert.equal(syncs, 1)
      assert.equal(s.readBodies[0].subtitle, true)
      assert.equal(s.readBodies[0].subtitleMaxChars, 500)
      const original = await s.tools.watch_read.execute({ query: '测试视频', frames: '0' })
      assert.equal(original.items[0].subtitle.chars, 500)
      assert.match(original.subtitleNote, /截断/)
      s.shared.__dispose?.()
      reloaded = setup({ turnCtx: ownerChat, dir: s.dir, shared: { videoSubtitleSettings: shared.videoSubtitleSettings } })
      const old = await reloaded.tools.watch_read.execute({ record_id: original.items[0].record_id, frames: '0' })
      assert.deepEqual(old.items[0].subtitle, original.items[0].subtitle)
      assert.equal(old.items[0].subtitleStatus, 'available')
      assert.equal(reloaded.readBodies.length, 0, '回看只读本地档案，不重新下载')
      assert.equal(reloaded.delivered.length, 0)
    } finally { reloaded?.restore(); s.restore() }
  })
})

test('字幕降级：只对未取得且原因不明的详情提示证据边界，旧档案不冒充没有字幕轨', async (t) => {
  for (const status of ['disabled', 'unavailable', 'login_required', 'download_failed', 'parse_failed']) await t.test(status, async () => {
    const settings = { subtitle: status !== 'disabled', subtitleMaxChars: 6000 }
    const s = setup({ turnCtx: ownerChat,
      shared: { videoSubtitleSettings: () => settings },
      sidecarData: status === 'disabled' ? { subtitleStatus: 'available', subtitle: { text: '不应显示' } }
        : { subtitleStatus: status, subtitle: null },
    })
    try {
      const r = await s.tools.watch_now.execute({}, { agent: { session: { id: 's1' } } })
      assert.equal(r.ok, true, '字幕失败不影响已有画面')
      assert.equal(r.subtitle, null)
      assert.equal(r.subtitleStatus, status)
      const old = await s.tools.watch_read.execute({ query: '测试视频', frames: '0' })
      assert.equal(old.items[0].subtitleStatus, status)
      assert.equal(old.items[0].subtitle, null)
      if (status === 'unavailable') assert.match(old.subtitleNote, /无法据此判断片源有无字幕或登录是否有效/)
      else assert.equal(old.subtitleNote, undefined)
    } finally { s.restore() }
  })
  await t.test('旧档案', async () => {
    const s = setup({ turnCtx: ownerChat })
    try {
      s.selfLogRows.push({ kind: 'watch', ts: Date.now(), bvid: 'BVold', what: '旧记录' })
      const r = await s.tools.watch_read.execute({ bvid: 'BVold', frames: '0' })
      assert.equal(r.items[0].subtitleStatus, 'not_recorded')
      assert.equal(r.items[0].subtitle, null)
      assert.equal(r.subtitleNote, undefined)
      assert.equal(s.readBodies.length, 0)
    } finally { s.restore() }
  })
})
