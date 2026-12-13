import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bootKernel, emitRaw, tmpDir, privateEvent, groupAtEvent, GROUP_ID, MEMBER_QQ, ADMIN_QQ } from './helpers.mjs'
import { setupPacing, flushPacing, MIN } from './pacing-fixture.mjs'

const group = `group:${GROUP_ID}`, home = `private:${ADMIN_QQ}`

test('主人临时安静按聊天隔离，重启不延期，到北京时间次日零点恢复，明确唤醒照常', async t => {
  const start = Date.parse('2026-12-13T23:30:00+08:00')
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const dataDir = tmpDir('pause')
  const boot = () => bootKernel({ dataDir, config: { pacing: { merge: { enabled: false }, reply: {
    enabled: true, groups: [GROUP_ID], silenceEnabled: true, quietEnabled: false,
  } } } })
  let h = await boot()
  t.after(() => h.dispose())
  const say = (text, options = {}) => emitRaw(h.kernel, groupAtEvent({ text, messageId: ++seq, ...options }))
  let seq = 100
  await say('/help')
  assert.match(h.sent.at(-1).wire, /\/quiet .*仅主人/)
  await say('/quiet 30', { userId: MEMBER_QQ })
  assert.match(h.sent.at(-1).wire, /只有主人/)
  await say('安静2小时', { at: false })
  assert.equal(h.kernel.pacing.pause.paused(group), false)
  await say('安静2小时')
  for (const type of ['silence', 'topic']) assert.equal(h.kernel.pacing.groupProactiveAllowed(GROUP_ID, type), false)
  await emitRaw(h.kernel, privateEvent({ text: '今天先别主动找我' }))
  assert.equal(h.ctx._prompts.length, 0)
  await h.dispose()
  t.mock.timers.tick(15 * MIN)
  h = await boot()
  const pause = h.kernel.pacing.pause
  assert.equal(pause.until(group), start + 120 * MIN)
  assert.equal(pause.until(home), start + 30 * MIN)
  await say('/quiet')
  assert.match(h.sent.at(-1).wire, /北京时间 .*0?1:30:00/)
  await say('/quiet 0')
  assert.match(h.sent.at(-1).wire, /用法/)
  assert.equal(pause.until(group), start + 120 * MIN)
  await say('现在叫你还是能回应吗')
  assert.equal(h.ctx._prompts.length, 1)
  t.mock.timers.tick(15 * MIN)
  assert.equal(pause.paused(home), false)
  assert.equal(pause.paused(group), true)
  await say('恢复主动接话')
  assert.equal(h.kernel.pacing.groupProactiveAllowed(GROUP_ID, 'silence'), true)
  assert.equal(h.ctx._prompts.length, 1)
})

test('好友查询已开始时临时安静仍能阻止起念，不扣本次私聊额度', async t => {
  const { p, fired, now, state, advance } = setupPacing(t)
  state.get(home).lastInboundAt = now() - 200 * MIN
  p.tickNow()
  p.pause.set(home, 1)
  await flushPacing()
  assert.equal(fired.length, 0)
  advance(MIN)
  p.tickNow()
  await flushPacing()
  assert.deepEqual(fired.map(row => row.chatKey), [home])
})

test('静默状态损坏时保留文件并暂停起念，保存失败不误报已修改', t => {
  const dataDir = tmpDir('pause-failure')
  const file = path.join(dataDir, 'state', 'proactive-pause.json')
  const { p } = setupPacing(t, { dataDir })
  p.pause.set(group, 30)
  const old = p.pause.until(group)
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw new Error('写入失败')
    return rename(from, to)
  })
  assert.throws(() => p.pause.set(group, 'off'), /保存失败/)
  assert.equal(p.pause.until(group), old)
  fs.writeFileSync(file, 'bad')
  const other = setupPacing(t, { dataDir }).p
  assert.equal(other.pause.paused(group), true)
  assert.throws(() => other.pause.set(group, 'off'), /无法读取/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'bad')
})
