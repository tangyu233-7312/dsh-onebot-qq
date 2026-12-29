import test from 'node:test'
import assert from 'node:assert/strict'
import { bootKernel, emitRaw, groupAtEvent, GROUP_ID, ADMIN_QQ } from './helpers.mjs'
import { setupPacing, flushPacing, MIN } from './pacing-fixture.mjs'
import { turnStore } from '../kernel/state-pipeline.js'

const OTHER_GROUP = GROUP_ID + 1
const chat = `group:${GROUP_ID}`

test('群冷场档位独立；连续无人说话退避，有人说话恢复且保持最低间隔', async t => {
  const fixture = setupPacing(t, { privateEnabledOn: false, reply: {
    groups: [GROUP_ID, OTHER_GROUP], silenceEnabled: true, hourlyMax: 6, minGapMs: 10 * MIN, coldSilenceMs: MIN,
  } })
  const { p, fired, advance, state, now } = fixture
  p.tickNow()
  advance(10 * MIN)
  p.tickNow()
  await flushPacing()
  assert.equal(fired.length, 2)
  advance(10 * MIN)
  p.tickNow()
  await flushPacing()
  assert.equal(fired.length, 2, '正常机会间隔到达时仍处于冷场退避')
  state.get(chat).lastInboundAt = now()
  p.noteGroupActivity({ chatKey: chat, isGroup: true })
  advance(2 * MIN)
  p.tickNow()
  await flushPacing()
  assert.equal(fired.at(-1).chatKey, chat)
  assert.equal(fired.length, 3, '只恢复刚有人说话的群')
  advance(8 * MIN)
  p.tickNow()
  await flushPacing()
  assert.equal(fired.at(-1).chatKey, `group:${OTHER_GROUP}`)
  assert.equal(fired.length, 4)
  assert.equal(p.stats().groups.find(g => g.groupId === String(OTHER_GROUP)).coldBackoffUntil, now() + 40 * MIN)
})

test('分群 RPC 热应用并移除继承项；只收紧主动权限，不阻断明确 @', async t => {
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false }, reply: {
    enabled: true, quietEnabled: false, groups: [GROUP_ID, OTHER_GROUP],
  } } } })
  t.after(() => h.dispose())
  const { kernel, ctx } = h
  const set = (field, value, id = GROUP_ID) => kernel.handleAdminRpc('group', { kind: 'behavior', op: 'set', field, value, group_id: id })
  assert.equal((await set('proactive', 'on')).ok, false)
  assert.equal((await set('proactive', 'topic')).ok, true)
  assert.equal(kernel.pacing.groupProactiveAllowed(GROUP_ID, 'topic'), true)
  assert.equal(kernel.pacing.groupProactiveAllowed(GROUP_ID, 'silence'), false)
  assert.equal(kernel.pacing.groupProactiveAllowed(OTHER_GROUP, 'silence'), true)
  assert.equal((await set('proactive', 'off')).ok, true)
  assert.equal(kernel.pacing.groupProactiveAllowed(GROUP_ID, 'topic'), false)
  await emitRaw(kernel, groupAtEvent({ userId: ADMIN_QQ, text: '明确点名仍应提交' }))
  assert.equal(ctx._prompts.length, 1)
  assert.equal((await set('proactive', 'inherit')).ok, true)
  assert.equal(kernel.raw.groupBehavior, undefined)
  assert.equal(kernel.pacing.groupProactiveAllowed(GROUP_ID, 'silence'), true)
  const status = await kernel.handleAdminRpc('status')
  assert.deepEqual(status.groupList.find(g => g.id === String(GROUP_ID)).behavior, {
    proactive: 'inherit', experience: 'inherit', historyImages: 'inherit', memory: 'inherit', freeTime: 'inherit', tts: 'inherit', sing: 'inherit', sticker: 'inherit', image: 'inherit',
  })
  await kernel.handleAdminRpc('group', { kind: 'ignore', op: 'add', group_id: GROUP_ID })
  assert.equal(kernel.pacing.groupProactiveAllowed(GROUP_ID, 'silence'), false)
  assert.equal(kernel.pacing.groupProactiveAllowed(OTHER_GROUP, 'silence'), true)
  await kernel.handleAdminRpc('set', { key: 'pacing.reply.enabled', value: false })
  assert.equal(kernel.pacing.groupProactiveAllowed(OTHER_GROUP, 'silence'), false)
})

test('群记忆可只保留工具读写或关闭，控制台预览和整理遵守限制，恢复继承保留原记忆', async t => {
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false } },
    pluginConfig: { 'long-memory': { groupsMode: 'list', groupsInclude: [GROUP_ID], autoOrganize: false } } } })
  t.after(() => h.dispose())
  const { kernel, ctx } = h
  const set = async (value, id = GROUP_ID) => assert.equal((await kernel.handleAdminRpc('group', {
    kind: 'behavior', op: 'set', field: 'memory', value, group_id: id,
  })).ok, true)
  const tool = (name, args, chatKey = chat) => turnStore.run({ chatKey }, () => kernel.toolDefs.get(name).execute(args))
  const ask = async id => {
    await emitRaw(kernel, groupAtEvent({ messageId: id, text: '上次说的桂花茶呢' }))
    return ctx._prompts.at(-1).content[0].text
  }
  await set('manual')
  const memory = { text: '桂花茶放在书架顶层', tags: ['桂花茶'] }
  assert.equal((await tool('remember', memory)).ok, true)
  assert.equal((await tool('recall_memory', { query: '桂花茶' })).count, 1)
  assert.doesNotMatch(await ask(500), /书架顶层/)
  await set('manual', OTHER_GROUP)
  assert.equal((await tool('remember', memory, `group:${OTHER_GROUP}`)).ok, false)
  assert.equal((await kernel.shared.longMemory.preview({ scope: chat })).code, 'out_of_scope')
  await set('off')
  for (const name of ['remember', 'memory_status', 'recall_memory']) assert.equal((await tool(name, memory)).ok, false)
  assert.equal((await kernel.shared.longMemory.organize({ scope: chat })).code, 'out_of_scope')
  await emitRaw(kernel, groupAtEvent({ messageId: 501, text: '/memory status' }))
  assert.match(JSON.stringify(h.sent.at(-1)), /本群已关闭长期记忆/)
  await set('inherit')
  assert.match(await ask(502), /书架顶层/)
  assert.equal(kernel.replyTrace.snapshot()[0].context.memories, 1)
})

test('分群媒体限制在请求前生效，自动朗读和附带表情不影响文字，主人串门尊重目标群', async t => {
  const h = await bootKernel({ config: {
    groupBehavior: { [GROUP_ID]: { tts: 'off', sing: 'off', sticker: 'off', image: 'off' } },
    pluginConfig: { voice: { ttsEnabled: true, autoSpeak: true, singEnabled: true, remoteUrl: 'http://pc.example.invalid' },
      imagegen: { enabled: true }, stickers: { enabled: true } },
  } })
  t.after(() => h.dispose())
  const calls = t.mock.method(globalThis, 'fetch', async () => { throw new Error('不应发出媒体请求') })
  const prepare = (chatKey, sessionId) => {
    h.kernel.dsh.sessions.set(chatKey, sessionId)
    h.kernel.turnBySession.set(sessionId, { chatKey, sessionId, isMaster: true, senderQq: ADMIN_QQ, wakeKind: 'at' })
    return (name, args) => h.ctx.dispatchTool('mcp__qq__' + name, args, { agent: { session: { id: sessionId } } })
  }
  const call = prepare(chat, 'group-media')
  const homeCall = prepare(`private:${ADMIN_QQ}`, 'home-media')
  assert.equal((await call('start_awake', {})).ok, true)
  const before = h.kernel.shared.freeTime.snapshot()
  for (const [tool, args] of [['speak', { text: '合成测试' }], ['sing', { song: '测试歌曲' }],
    ['send_sticker', {}], ['generate_image', { target: chat, prompt: '测试' }]]) {
    const result = await call(tool, args)
    assert.equal(result.blocked, true, tool)
    assert.match(result.reason, /本群已关闭/)
  }
  assert.equal((await homeCall('generate_image', { target: chat, prompt: '跨群测试' })).blocked, true)
  const text = await homeCall('send_message', { target: chat, text: '文字仍可发送', sticker: '开心' })
  assert.equal(text.ok, true)
  assert.equal(text.sticker.blocked, true)
  assert.deepEqual(h.sent.map(item => [item.target, item.kind]), [[chat, 'msg']])
  assert.equal(calls.mock.callCount(), 0)
  assert.deepEqual(h.kernel.shared.freeTime.snapshot(), before)
  await h.kernel.handleAdminRpc('group', { kind: 'behavior', op: 'set', group_id: GROUP_ID, field: 'tts', value: 'inherit' })
  await h.kernel.handleAdminRpc('set', { key: 'voice.ttsEnabled', value: false })
  assert.match((await call('speak', { text: '跟随全局' })).reason, /没开/)
  assert.equal((await call('sing', { song: '仍然关闭' })).blocked, true)
})
