import test from 'node:test'
import assert from 'node:assert/strict'
import { bootKernel, emitRaw, groupAtEvent, GROUP_ID, ADMIN_QQ } from './helpers.mjs'
import { setupPacing, flushPacing, MIN } from './pacing-fixture.mjs'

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
    proactive: 'inherit', historyImages: 'inherit', freeTime: 'inherit',
  })
  await kernel.handleAdminRpc('group', { kind: 'ignore', op: 'add', group_id: GROUP_ID })
  assert.equal(kernel.pacing.groupProactiveAllowed(GROUP_ID, 'silence'), false)
  assert.equal(kernel.pacing.groupProactiveAllowed(OTHER_GROUP, 'silence'), true)
  await kernel.handleAdminRpc('set', { key: 'pacing.reply.enabled', value: false })
  assert.equal(kernel.pacing.groupProactiveAllowed(OTHER_GROUP, 'silence'), false)
})
