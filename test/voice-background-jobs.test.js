import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DeliveryError } from '../kernel/onebot-adapter.js'
import { createVoiceJobs } from '../plugins/voice/jobs.js'
import { bootKernel, tmpDir, ADMIN_QQ, GROUP_ID, MEMBER_QQ, waitFor, emitRaw, groupAtEvent } from './helpers.mjs'

const audio = Buffer.from('fixture-mp3').toString('base64')
const silk = Buffer.from('fixture-silk').toString('base64')
const json = value => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
const deferred = () => {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

function jobState(h) {
  const rows = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'state', 'voice-jobs.json'), 'utf8'))
  return rows[0]?.state
}

function waitForJobState(h, state, label) {
  return waitFor(() => jobState(h) === state, { label })
}

async function makeBot(t, { pauseJob = false, chatKey = `group:${GROUP_ID}`, subType = 'normal' } = {}) {
  const dataDir = tmpDir('voice-background')
  const h = await bootKernel({ dataDir, simulatePersonaRead: false, config: {
    pluginConfig: {
      voice: { singEnabled: true, remoteUrl: 'http://pc.example.invalid', singCooldownMin: 0 },
      'gate-wake': { groupAtRequired: true },
      'private-friend-gate': { replyTempSession: false },
      'free-time': { singPerHour: 2, singPerDay: 2 },
    },
  } })
  t.after(() => { h.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }) })
  const sessionId = `voice-session-${Math.random()}`
  const isGroup = chatKey.startsWith('group:')
  const qq = isGroup ? MEMBER_QQ : Number(chatKey.slice(8))
  const turn = { chatKey, sessionId, senderQq: qq, voiceRequesterQq: qq, isMaster: qq === ADMIN_QQ,
    isGroup, groupId: isGroup ? GROUP_ID : null, subType, wakeKind: 'at', voiceSang: 0 }
  h.kernel.dsh.sessions.set(chatKey, sessionId)
  h.kernel.turnBySession.set(sessionId, turn)
  const pollStarted = deferred()
  const releasePoll = deferred()
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const route = new URL(url).pathname
    requests.push(route)
    if (route === '/health') return json({ ok: true })
    if (route === '/sing-by-name') return json({ ok: true, job: 'fixture' })
    if (route === '/job/fixture') {
      pollStarted.resolve()
      if (pauseJob) {
        if (init.signal?.aborted) throw init.signal.reason
        return new Promise((resolve, reject) => {
          const abort = () => reject(init.signal.reason || new DOMException('Aborted', 'AbortError'))
          init.signal?.addEventListener('abort', abort, { once: true })
          releasePoll.promise.then(value => {
            init.signal?.removeEventListener('abort', abort)
            resolve(value)
          })
        })
      }
      return json({ ok: true, state: 'done', mp3: audio, result: { title: '测试歌曲', ms: 123 } })
    }
    if (route === '/to-silk') return json({ ok: true, silk, seconds: 3, bytes: 12 })
    throw new Error(`意外请求：${route}`)
  })
  return { h, sessionId, turn, pollStarted: pollStarted.promise, releasePoll, requests,
    finishPoll: () => releasePoll.resolve(json({ ok: true, state: 'done', mp3: audio, result: { title: '测试歌曲', ms: 123 } })) }
}

test('PC 唱歌工具先返回任务号，完成后经受控出口回到原聊天', async t => {
  const { h, sessionId } = await makeBot(t)
  const result = await h.ctx.dispatchTool('mcp__qq__sing', { song: '测试歌曲' }, { agent: { session: { id: sessionId } } })
  assert.equal(result.ok, true)
  assert.equal(result.accepted, true)
  assert.match(result.taskId, /^S/)
  assert.equal(h.sent.length, 0, '工具返回时后台投递尚未完成')
  await waitFor(() => h.sent.some(item => item.kind === 'media'), { label: '后台歌曲投递' })
  assert.equal(h.sent.filter(item => item.kind === 'media').length, 1)
  assert.equal(jobState(h), 'sent')
})

test('后台歌曲区分明确拒绝和未收到确认，两种情况都不再发第二次语音', async t => {
  for (const rejected of [true, false]) await t.test(rejected ? 'QQ 明确拒绝' : '协议未返回消息号', async st => {
    const { h, sessionId } = await makeBot(st)
    const execution = { agent: { session: { id: sessionId } } }
    const send = st.mock.method(h.kernel.onebot, 'sendMedia', async () => {
      if (rejected) throw new DeliveryError('QQ 拒绝', { outcome: 'rejected' })
      return null
    })
    const job = await h.ctx.dispatchTool('mcp__qq__sing', { song: '测试歌曲' }, execution)
    assert.equal(job.accepted, true)
    const state = rejected ? 'failed' : 'delivery_unknown'
    await waitForJobState(h, state, '后台唱歌送达异常')
    const { tasks } = await h.ctx.dispatchTool('mcp__qq__chat_tasks', {}, execution)
    assert.equal(tasks.find(task => task.id === job.taskId)?.state, state)
    if (rejected) {
      await waitFor(() => h.sent.some(item => item.wire.includes('语音没能发出去')), { label: '明确拒绝后仅发失败提示' })
      assert.ok(!h.sent[0].wire.includes(job.taskId))
    }
    assert.equal(h.sent.length, rejected ? 1 : 0)
    assert.equal(send.mock.callCount(), 1)
  })
})

test('后台投递重新检查原 session、群黑名单、全局允许名单与私聊临时会话门禁', async t => {
  const cases = [
    { name: '会话已重置', action: ({ h, sessionId, turn }) => h.kernel.dsh.sessions.set(turn.chatKey, sessionId + '-new') },
    { name: '本群已关闭唱歌', skipSilk: true, action: ({ h }) => h.kernel.handleAdminRpc('group', {
      kind: 'behavior', op: 'set', field: 'sing', value: 'off', group_id: GROUP_ID,
    }) },
    { name: '群内黑名单已修改', action: ({ h }) => { h.kernel.plugins.find(plugin => plugin.id === 'gate-wake').cfg.groupUserBlocklist = `${GROUP_ID}:${MEMBER_QQ}` } },
    { name: '全局允许用户已收紧', action: ({ h }) => { h.kernel.plugins.find(plugin => plugin.id === 'gate-wake').cfg.allowedUsers = [ADMIN_QQ] } },
    { name: '私聊临时会话门禁', chatKey: `private:${MEMBER_QQ}`, subType: 'group', action: () => {} },
  ]
  for (const entry of cases) await t.test(entry.name, async st => {
    const ctx = await makeBot(st, { pauseJob: true, chatKey: entry.chatKey, subType: entry.subType })
    const { h, sessionId } = ctx
    const result = await h.ctx.dispatchTool('mcp__qq__sing', { song: '测试歌曲' }, { agent: { session: { id: sessionId } } })
    assert.equal(result.accepted, true)
    await ctx.pollStarted
    await entry.action(ctx)
    ctx.finishPoll()
    await waitForJobState(h, 'failed', '迟到任务被投递门禁挡住')
    assert.equal(h.sent.some(item => item.kind === 'media'), false)
    assert.equal(ctx.requests.includes('/to-silk'), !entry.skipSilk, '本群关闭唱歌时可提前跳过转码')
  })
})

test('取消正在轮询的歌曲会中止本地等待且不进入 Silk 转换/投递', async t => {
  const { h, sessionId, pollStarted, requests } = await makeBot(t, { pauseJob: true })
  const execution = { agent: { session: { id: sessionId } } }
  const result = await h.ctx.dispatchTool('mcp__qq__sing', { song: '测试歌曲' }, execution)
  await pollStarted
  const cancelled = await h.ctx.dispatchTool('mcp__qq__cancel_song', {}, execution)
  assert.equal(cancelled.ok, true)
  await waitForJobState(h, 'cancelled', `任务 ${result.taskId} 取消`)
  assert.equal(requests.includes('/to-silk'), false)
  assert.equal(h.sent.some(item => item.kind === 'media'), false)
})

test('/cancel_song 入站命令可取消本会话任务', async t => {
  const ctx = await makeBot(t, { pauseJob: true })
  const { h, sessionId, pollStarted, requests } = ctx
  const result = await h.ctx.dispatchTool('mcp__qq__sing', { song: '测试歌曲' }, {
    agent: { session: { id: sessionId } },
  })
  await pollStarted
  await emitRaw(h.kernel, groupAtEvent({ text: `/cancel_song ${result.taskId}`, userId: MEMBER_QQ, messageId: 7001 }))
  await waitForJobState(h, 'cancelled', '命令取消任务')
  assert.equal(requests.includes('/to-silk'), false)
  assert.equal(h.sent.some(item => item.kind === 'media'), false)
})

test('群里主人不带任务号不会取消他人的歌曲，指定任务号才能代管', async t => {
  const { h, sessionId, turn, pollStarted } = await makeBot(t, { pauseJob: true })
  const execution = { agent: { session: { id: sessionId } } }
  const song = await h.ctx.dispatchTool('mcp__qq__sing', { song: '群友点的歌' }, execution)
  await pollStarted
  h.kernel.turnBySession.set(sessionId, { ...turn, senderQq: ADMIN_QQ, isMaster: true })
  assert.equal((await h.ctx.dispatchTool('mcp__qq__cancel_song', {}, execution)).ok, false)
  await emitRaw(h.kernel, groupAtEvent({ text: '/cancel_song', userId: ADMIN_QQ, messageId: 7111 }))
  assert.equal(jobState(h), 'running')
  await emitRaw(h.kernel, groupAtEvent({ text: `/cancel_song ${song.taskId}`, userId: ADMIN_QQ, messageId: 7112 }))
  await waitForJobState(h, 'cancelled', '主人用任务号代管当前群的歌曲')
})

test('取消唱歌的否定、引用和明确请求都先交模型，只有工具调用才取消', async t => {
  const ctx = await makeBot(t, { pauseJob: true })
  const { h, sessionId, pollStarted, requests } = ctx
  await h.ctx.dispatchTool('mcp__qq__sing', { song: '测试歌曲' }, {
    agent: { session: { id: sessionId } },
  })
  await pollStarted
  const execution = { agent: { session: { id: sessionId } } }
  const jobs = await h.ctx.dispatchTool('mcp__qq__chat_tasks', {}, execution)
  assert.equal(jobs.tasks[0].label, '唱歌')
  h.kernel.pacing.apply({ merge: { enabled: false } })
  for (const [i, text] of ['我刚才没说让你别唱了呀。', '他说“停止唱歌”是什么意思', '别唱了'].entries()) {
    await emitRaw(h.kernel, groupAtEvent({ text, userId: MEMBER_QQ, messageId: 7002 + i }))
    const request = h.ctx._prompts[i]
    assert.ok(request.content[0].text.includes(text))
    h.ctx.emit('session/event', execution.agent.session, { type: 'user/message', data: { source: { rpcId: request.requestId } } })
    assert.notEqual(jobState(h), 'cancelled')
  }
  const read = await h.ctx.dispatchTool('mcp__qq__read_persona', { which: 'md' }, execution)
  assert.equal(read.ok, true)
  assert.equal((await h.ctx.dispatchTool('mcp__qq__cancel_song', { taskId: jobs.tasks[0].id }, execution)).ok, true)
  await waitForJobState(h, 'cancelled', '自然语言取消任务')
  assert.equal(requests.includes('/to-silk'), false)
  assert.equal(h.sent.some(item => item.kind === 'media'), false)
})

test('自由时间结束后阻止后台歌曲投递', async t => {
  const ctx = await makeBot(t, { pauseJob: true })
  const { h, sessionId, pollStarted } = ctx
  const execution = { agent: { session: { id: sessionId } } }
  const awake = await h.ctx.dispatchTool('mcp__qq__start_awake', {}, execution)
  assert.equal(awake.ok, true)
  const result = await h.ctx.dispatchTool('mcp__qq__sing', { song: '测试歌曲' }, execution)
  assert.equal(result.accepted, true)
  await pollStarted
  await h.kernel.applyRuntimeConfig({ ...h.kernel.runtime,
    plugins: { ...h.kernel.runtime.plugins, 'free-time': false } })
  ctx.finishPoll()
  await waitForJobState(h, 'failed', '自由时间结束后拦截歌曲')
  assert.equal(h.sent.some(item => item.kind === 'media'), false)
})

test('自由时间同一任务重复请求被去重且不多扣额度', async t => {
  const ctx = await makeBot(t, { pauseJob: true })
  const { h, sessionId, pollStarted } = ctx
  const execution = { agent: { session: { id: sessionId } } }
  assert.equal((await h.ctx.dispatchTool('mcp__qq__start_awake', {}, execution)).ok, true)
  const first = await h.ctx.dispatchTool('mcp__qq__sing', { song: '测试歌曲' }, execution)
  assert.equal(first.accepted, true)
  await pollStarted
  const duplicate = await h.ctx.dispatchTool('mcp__qq__sing', { song: '另一首歌' }, execution)
  assert.equal(duplicate.busy, true)
  assert.equal((await h.ctx.dispatchTool('mcp__qq__cancel_song', {}, execution)).ok, true)
  const next = await h.ctx.dispatchTool('mcp__qq__sing', { song: '第三首歌' }, execution)
  assert.equal(next.accepted, true, '重复请求不应吃掉第二次自由时间额度')
  ctx.finishPoll()
  await waitFor(() => h.sent.some(item => item.kind === 'media'), { label: '本段自主歌曲正常投递' })
  assert.equal(h.sent.filter(item => item.kind === 'media').length, 1)
})

test('自由时间未选请求时不能查看、占用或取消最后发话人的歌曲', async t => {
  const { h, sessionId, pollStarted } = await makeBot(t, { pauseJob: true })
  const execution = { agent: { session: { id: sessionId } } }
  const call = (name, args = {}) => h.ctx.dispatchTool('mcp__qq__' + name, args, execution)
  h.kernel.pacing.apply({ merge: { enabled: false } })
  await emitRaw(h.kernel, groupAtEvent({ text: '点一首歌', userId: MEMBER_QQ, messageId: 7113 }))
  const request = h.ctx._prompts[0]
  h.ctx.emit('session/event', execution.agent.session, { type: 'user/message', data: { source: { rpcId: request.requestId } } })
  assert.equal((await call('read_persona', { which: 'md' })).ok, true)
  assert.equal((await call('start_awake')).ok, true)
  const song = await call('sing', { request_id: '7113', song: '群友点的歌' })
  assert.equal(song.accepted, true)
  await pollStarted
  assert.deepEqual((await call('song_jobs')).tasks, [])
  assert.equal((await call('cancel_song', { taskId: song.taskId })).ok, false)
  assert.equal((await call('cancel_song')).ok, false)
  const autonomous = await call('sing', { song: '自主歌曲' })
  assert.equal(autonomous.accepted, true)
  assert.deepEqual((await call('song_jobs')).tasks.map(task => task.id), [autonomous.taskId])
  assert.deepEqual((await call('song_jobs', { request_id: '7113' })).tasks.map(task => task.id), [song.taskId])
  assert.equal((await call('cancel_song')).taskId, autonomous.taskId)
  assert.equal((await call('cancel_song', { request_id: '7113' })).taskId, song.taskId)
})

test('下一段自由时间不能查看、占用或取消上一段的自主唱歌任务', t => {
  const jobs = createVoiceJobs({ run: async () => {} })
  t.after(() => jobs.close())
  const chatKey = `group:${GROUP_ID}`
  const reserve = awakeEpoch => jobs.reserve({ chatKey, requesterQq: 0, free: true, turnCtx: { awakeEpoch } })
  const first = reserve('first')
  const scope = { chatKey, autonomousEpoch: 'second' }
  assert.deepEqual(jobs.list(scope), [])
  assert.equal(jobs.cancel(first.taskId, scope).ok, false)
  assert.equal(jobs.cancel(null, scope).ok, false)
  const second = reserve('second')
  assert.equal(second.ok, true)
  assert.equal(jobs.cancel(null, scope).taskId, second.taskId)
  assert.equal(first.signal.aborted, false)
})

test('语音合成轮询随本轮中止，不再等待或转码投递', async t => {
  const h = await bootKernel({ config: { pluginConfig: {
    voice: { remoteUrl: 'http://pc.example.invalid', ttsEnabled: true, ttsPerTurn: 1 } } } })
  t.after(() => h.dispose())
  const ctl = new AbortController()
  const session = { id: 'synthetic-tts' }
  h.kernel.turnBySession.set(session.id, { chatKey: 'private:' + ADMIN_QQ, sessionId: session.id })
  const seen = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const route = new URL(url).pathname
    seen.push(route)
    if (route === '/health') return json({ ok: true })
    if (route === '/tts') return json({ ok: true, job: 'tts-job' })
    if (route === '/job/tts-job') {
      ctl.abort()
      if (!init.signal.aborted) return json({ state: 'failed' })
      throw init.signal.reason
    }
    throw Error('不应继续')
  })
  const result = await h.ctx.dispatchTool('mcp__qq__speak', { text: '测试' }, { agent: { session }, signal: ctl.signal })
  assert.equal(result.cancelled, true)
  assert.deepEqual(seen, ['/health', '/tts', '/job/tts-job'])
  assert.equal(h.sent.length, 0)
})
