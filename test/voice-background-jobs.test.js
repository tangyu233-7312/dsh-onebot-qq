import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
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

test('被明确唤醒后说“别唱了”会取消本人任务', async t => {
  const ctx = await makeBot(t, { pauseJob: true })
  const { h, sessionId, pollStarted, requests } = ctx
  await h.ctx.dispatchTool('mcp__qq__sing', { song: '测试歌曲' }, {
    agent: { session: { id: sessionId } },
  })
  await pollStarted
  await emitRaw(h.kernel, groupAtEvent({ text: '别唱了', userId: MEMBER_QQ, messageId: 7002 }))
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
