import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFreeTimeBudget } from '../kernel/free-time-budget.js'
import { bootKernel, emitRaw, groupAtEvent, waitFor, GROUP_ID } from './helpers.mjs'

function setup(t, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-free-budget-'))
  const file = path.join(dir, 'budget.json')
  let clock = 100000000
  const epochs = new Set(['a', 'b'])
  const options = { file, config: () => config, now: () => clock,
    active: turn => epochs.has(turn.awakeEpoch) }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { file, config, epochs, create: () => createFreeTimeBudget(options),
    advance(ms) { clock += ms }, get now() { return clock } }
}

test('自由时间额度跨会话共用、重开不刷新、重启保留，滚动窗口到期恢复', t => {
  const f = setup(t, { stickerPerMinute: 2 })
  const first = f.create()
  assert.equal(first.claim({ awakeEpoch: 'a', chatKey: 'group:20001' }, 'sticker').ok, true)
  assert.equal(first.claim({ awakeEpoch: 'b', chatKey: 'private:10001' }, 'sticker').ok, true)
  f.epochs.delete('a'); f.epochs.add('reopened')
  const blocked = first.claim({ awakeEpoch: 'reopened', chatKey: 'group:20001' }, 'sticker')
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.retryAfterMs, 60000)
  assert.equal(blocked.retryAt, f.now + 60000)
  const restarted = f.create()
  assert.equal(restarted.claim({ awakeEpoch: 'reopened' }, 'sticker').blocked, true)
  f.advance(60000)
  assert.equal(restarted.claim({ awakeEpoch: 'reopened' }, 'sticker').ok, true)
})

test('小时与24小时额度同时生效，短窗口恢复不能绕过全天总量', t => {
  const f = setup(t, { imagePerHour: 2, imagePerDay: 3 })
  const budget = f.create(), turn = { awakeEpoch: 'a' }
  const display = b => b.snapshot().resources.find(row => row.kind === 'image').limits
  assert.deepEqual(display(budget).map(row => row.remaining), [2, 3])
  assert.equal(fs.existsSync(f.file), false)
  assert.equal(budget.claim(turn, 'image').ok, true)
  assert.equal(budget.claim(turn, 'image').ok, true)
  assert.equal(budget.claim(turn, 'image').retryAfterMs, 3600000)
  const original = fs.readFileSync(f.file, 'utf8')
  assert.equal(display(f.create())[0].retryAt, f.now + 3600000)
  assert.deepEqual(display(budget).map(row => row.remaining), [0, 1])
  assert.equal(fs.readFileSync(f.file, 'utf8'), original)
  f.advance(3600000)
  assert.deepEqual(display(budget).map(row => row.remaining), [2, 1])
  assert.equal(budget.claim(turn, 'image').ok, true)
  const full = budget.claim(turn, 'image')
  assert.equal(full.blocked, true)
  assert.equal(full.retryAfterMs, 86400000 - 3600000)
  assert.equal(display(budget)[1].retryAt, full.retryAt)
  f.config.imagePerHour = 0
  assert.equal(display(budget)[0].cap, 0)
  f.config.imagePerHour = 2
  f.advance(86400000 - 3600000)
  assert.equal(budget.claim(turn, 'image').ok, true)
})

test('配置0关闭能力，过期代次与普通回合无权使用，热改后按新额度检查', t => {
  const f = setup(t, { ttsPerMinute: 0 })
  const budget = f.create(), turn = { awakeEpoch: 'a' }
  assert.equal(budget.active(turn), true)
  assert.equal(budget.claim(turn, 'tts').blocked, true)
  assert.equal(fs.existsSync(f.file), false, '拒绝不消耗额度或重写账本')
  assert.equal(budget.active({}), false)
  assert.equal(budget.claim({}, 'tts').ok, false)
  f.epochs.delete('a')
  assert.equal(budget.claim(turn, 'tts').ok, false)
  f.epochs.add('a'); f.config.ttsPerMinute = 1
  assert.equal(budget.claim(turn, 'tts').ok, true)
  f.config.ttsPerMinute = 0
  assert.equal(budget.claim(turn, 'tts').blocked, true)
  f.config.enabled = false
  assert.equal(budget.active(turn), true, '关闭瞬间仍保持自由时间身份，不能回落到普通额度')
  assert.match(budget.claim(turn, 'sticker').reason, /已关闭/)
  f.config.enabled = true
  assert.equal(budget.claim(turn, '__proto__').ok, false)
})

test('同一步并行申请不会超额，写入失败不能返回成功或遗失已有额度', async t => {
  const f = setup(t, { singPerHour: 2, singPerDay: 4 })
  const budget = f.create(), turn = { awakeEpoch: 'a' }
  const results = await Promise.all(Array.from({ length: 5 }, () => Promise.resolve().then(() => budget.claim(turn, 'sing'))))
  assert.equal(results.filter(result => result.ok).length, 2)
  assert.equal(f.create().claim(turn, 'sing').blocked, true)
  const original = fs.readFileSync(f.file, 'utf8')
  const failure = t.mock.method(fs, 'writeFileSync', () => { throw new Error('测试额度账本写入失败') })
  const result = budget.claim(turn, 'sticker')
  assert.equal(result.ok, false)
  assert.equal(result.unavailable, true)
  assert.equal(fs.readFileSync(f.file, 'utf8'), original)
  failure.mock.restore()
  assert.equal(budget.claim(turn, 'sticker').unavailable, true, '写入故障后不反复重试或重置额度')
  assert.equal(budget.active(turn), true, '预算异常不能伪装成普通回合')
  assert.equal(fs.readFileSync(f.file, 'utf8'), original)
  assert.equal(f.create().claim(turn, 'sing').blocked, true, '重启后已成功保存的额度仍然保留')
})

test('额度账本损坏只关闭自由时间能力，不抛异常也不覆盖原始内容', async t => {
  const damaged = ['{bad json', 'null', '[]', '{"version":2,"uses":{}}', '{"version":1,"uses":[]}',
    '{"version":1,"uses":{"sticker":{}}}', '{"version":1,"uses":{"sticker":["1"]}}',
    '{"version":1,"uses":{"sticker":[-1]}}']
  for (const [index, original] of damaged.entries()) await t.test(String(index + 1), st => {
    const f = setup(st)
    fs.writeFileSync(f.file, original)
    const budget = f.create()
    assert.equal(budget.status().unavailable, true)
    assert.equal(budget.snapshot().unavailable, true)
    assert.equal(budget.snapshot().resources, undefined)
    assert.equal(budget.active({ awakeEpoch: 'a' }), true)
    assert.equal(budget.claim({ awakeEpoch: 'a' }, 'sticker').unavailable, true)
    assert.equal(fs.readFileSync(f.file, 'utf8'), original)
  })
})

test('系统校时留下的无序时间戳仍保留额度，并按最早记录计算恢复时间', t => {
  const f = setup(t, { stickerPerMinute: 2 })
  fs.writeFileSync(f.file, JSON.stringify({ version: 1, uses: { sticker: [f.now - 1000, f.now - 2000] } }))
  const budget = f.create(), turn = { awakeEpoch: 'a' }
  assert.equal(budget.status().ok, true)
  assert.equal(budget.claim(turn, 'sticker').retryAfterMs, 58000)
  f.advance(58000)
  assert.equal(budget.claim(turn, 'sticker').ok, true)
  f.advance(-500)
  assert.equal(budget.claim(turn, 'tts').ok, true)
  f.advance(-500)
  assert.equal(budget.claim(turn, 'tts').ok, true)
  assert.equal(f.create().status().ok, true)
})

test('额度账本不可读时拒绝自由预算且不尝试重建', t => {
  const f = setup(t)
  const originalRead = fs.readFileSync
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === f.file) throw Object.assign(new Error('测试不可读'), { code: 'EACCES' })
    return originalRead(file, ...args)
  })
  const budget = f.create()
  assert.equal(budget.status().unavailable, true)
  assert.equal(budget.claim({ awakeEpoch: 'a' }, 'image').unavailable, true)
  assert.equal(fs.existsSync(f.file), false)
})

test('损坏的自由时间账本不妨碍普通机器人启动、收消息和回复', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-free-budget-boot-'))
  let h
  t.after(() => { h?.dispose(); fs.rmSync(dir, { recursive: true, force: true }) })
  fs.mkdirSync(path.join(dir, 'state'))
  const file = path.join(dir, 'state', 'free-time-budget.json'), original = '{broken ledger'
  fs.writeFileSync(file, original)
  h = await bootKernel({ dataDir: dir, config: { pacing: { merge: { enabled: false } },
    pluginConfig: { 'persona-voice': { splitReplyEnabled: false }, 'link-parser': { enabled: false } } } })
  assert.equal(h.kernel.shared.freeTime.status().unavailable, true)
  await emitRaw(h.kernel, groupAtEvent({ text: '普通消息仍然正常' }))
  const req = await waitFor(() => h.ctx._prompts[0], { label: '普通会话仍可唤醒' })
  const agent = { session: { id: req.sessionId } }
  h.ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } })
  h.ctx.emit('session/event', agent.session, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
  const start = await h.ctx.dispatchTool('mcp__qq__start_awake', {}, { agent })
  assert.equal(start.unavailable, true)
  assert.equal(h.kernel.awake.isActive(req.sessionId), false)
  const sent = await h.ctx.dispatchTool('mcp__qq__send_message', { target: 'group:' + GROUP_ID, text: '普通回复仍然正常' }, { agent })
  assert.equal(sent.ok, true)
  assert.match(h.sent.at(-1).wire, /普通回复仍然正常/)
  assert.equal(fs.readFileSync(file, 'utf8'), original)
})
