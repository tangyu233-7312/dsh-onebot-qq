import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAlarmService, alarmSettings } from '../plugins/alarms/service.js'
import { writeJsonFileSync } from '../platform/atomic.js'

const human = (chatKey = 'group:20001', owner = '10002') => ({ chatKey, participants: [owner], wakeKind: 'at', isMaster: false })
const quiet = { warn() {}, error() {} }
const flush = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve() }
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
function fixture(t, config = {}, initialWake = async () => ({ ok: true })) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alarms-edge-')), file = path.join(dir, 'state.json')
  let at = Date.parse('2026-12-07T05:00:00Z'), cfg = { minDelaySeconds: 1, ...config }, online = true, sequence = 0
  let wake = initialWake, persist = writeJsonFileSync
  const timers = new Map(), wakes = [], services = []
  const make = () => {
    const service = createAlarmService({ file, now: () => at, config: () => cfg, online: () => online,
      persist: (...args) => persist(...args), log: quiet,
      wake: row => { wakes.push(row); return wake(row) },
      setTimer(fn, delay) { const handle = { id: ++sequence, at: at + delay, unref() {} }; timers.set(handle, fn); return handle },
      clearTimer(handle) { timers.delete(handle) },
    })
    services.push(service)
    return service
  }
  const service = make()
  t.after(() => { for (const instance of services) instance.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  return { service, make, file, wakes, timers, now: () => at, advance: ms => { at += ms },
    configure: patch => { cfg = { ...cfg, ...patch } }, online: value => { online = value },
    wake: fn => { wake = fn }, persist: fn => { persist = fn },
    async runTimers() {
      for (;;) {
        const ready = [...timers.keys()].filter(handle => handle.at <= at).sort((a, b) => a.at - b.at)[0]
        if (!ready) break
        const fn = timers.get(ready); timers.delete(ready); fn(); await flush()
      }
    },
  }
}

test('零补响宽限：本进程在线轮询迟1ms仍响，重启/离线/停顿/热关闭的旧钟不借容差复活', async t => {
  for (const scenario of ['live', 'restart-overdue', 'offline', 'paused-loop', 'disabled', 'restart-before-due']) await t.test(scenario, async t => {
    const f = fixture(t, { overdueGraceMinutes: 0 })
    const row = f.service.create({ note: scenario, delaySeconds: 1 }, human())
    let service = f.service
    if (scenario === 'restart-overdue') { service.close(); f.advance(1001); service = f.make() }
    else if (scenario === 'restart-before-due') { service.close(); service = f.make(); f.advance(1001) }
    else if (scenario === 'offline') { f.online(false); f.advance(900); await service.tick(); f.online(true); f.advance(101) }
    else if (scenario === 'disabled') { f.configure({ enabled: false }); f.advance(900); await service.tick(); f.configure({ enabled: true }); f.advance(101) }
    else f.advance(scenario === 'paused-loop' ? 10000 : 1001)
    await service.tick()
    const expected = ['live', 'restart-before-due'].includes(scenario)
    assert.equal(f.wakes.length, expected ? 1 : 0)
    assert.equal(service.snapshot().find(value => value.id === row.id).status, expected ? 'queued' : 'expired')
  })
})

test('零宽限容差跟随已配置poll精度，不把加载时已经过期的钟算正常轮询', async t => {
  const f = fixture(t, { overdueGraceMinutes: 0, pollSeconds: 30 })
  f.service.create({ note: '30秒轮询内的正常到点', delaySeconds: 1 }, human())
  f.advance(30001)
  await f.service.tick()
  assert.equal(f.wakes.length, 1)
  f.service.close(); f.advance(1)
  const reopened = f.make()
  assert.equal(reopened.snapshot()[0].status, 'unknown', '分发过的钟重启保守未知，不重放')
})

test('恢复旧钟时清理过期历史不打断同轮其它到点钟', async t => {
  const f = fixture(t), at = f.now(), day = 86400000
  f.service.close()
  const base = { chatKey: 'group:20001', ownerQq: '10002', note: '旧记录', version: 1, depth: 0, createdAt: at - day * 10 }
  writeJsonFileSync(f.file, { version: 1, alarms: [
    { ...base, id: 'old-scheduled', status: 'scheduled', dueAt: at - day * 9, updatedAt: at - day * 10 },
    { ...base, id: 'stale-history', status: 'fired', dueAt: at - day * 8, updatedAt: at - day * 8 },
    { ...base, id: 'due-now', status: 'scheduled', dueAt: at, updatedAt: at - 1000 },
  ] })
  const reopened = f.make()
  await reopened.tick()
  assert.equal(reopened.snapshot().find(row => row.id === 'old-scheduled').status, 'expired')
  assert.equal(reopened.snapshot().some(row => row.id === 'stale-history'), false)
  assert.deepEqual(f.wakes.map(row => row.id), ['due-now'])
})

test('按due排序且同chat仅一个在途；确认后才启动同chat下一只钟', async t => {
  const pending = new Map()
  const f = fixture(t, {}, row => { const task = deferred(); pending.set(row.note, task); return task.promise })
  const late = f.service.create({ note: '同群较晚', delaySeconds: 3 }, human())
  const early = f.service.create({ note: '另一群最早', delaySeconds: 1 }, human('group:20002'))
  const first = f.service.create({ note: '同群最早', delaySeconds: 2 }, human())
  f.advance(3000)
  const running = f.service.tick(); await flush()
  assert.deepEqual(f.wakes.map(row => row.id), [early.id, first.id])
  pending.get('另一群最早').resolve({ ok: true }); pending.get('同群最早').resolve({ ok: true }); await running
  f.service.delivered(first.id, 1, 123)
  f.wake(async () => ({ ok: true }))
  await f.service.tick()
  assert.equal(f.wakes.at(-1).id, late.id)
})

test('卡住的wake不阻塞其它会话或下一poll，全局并发仍有上限', async t => {
  const hanging = deferred()
  const f = fixture(t, { maxConcurrentWake: 2, wakeWaitSeconds: 15 }, row => row.note === '卡住' ? hanging.promise : Promise.resolve({ ok: true }))
  const stuck = f.service.create({ note: '卡住', delaySeconds: 1 }, human())
  f.service.create({ note: '下一poll到点', delaySeconds: 2 }, human('group:20002'))
  f.service.start()
  f.advance(1000); await f.runTimers()
  assert.equal(f.wakes.length, 1)
  assert.ok(f.timers.size >= 2, '挂起wake仍保留下一poll及截止timer')
  f.advance(1000); await f.runTimers()
  assert.equal(f.wakes.length, 2)
  assert.equal(f.service.snapshot().find(row => row.chatKey === 'group:20002').status, 'queued')
  f.advance(14000); await f.runTimers()
  assert.equal(f.service.snapshot().find(row => row.id === stuck.id).status, 'unknown')
  hanging.resolve({ ok: true, requestId: '迟到' }); await flush()
  assert.equal(f.service.snapshot().find(row => row.id === stuck.id).status, 'unknown')
  assert.equal(alarmSettings({ maxConcurrentWake: 200 }).maxConcurrentWake, 16)
  assert.equal(alarmSettings().maxConcurrentWake, 4)
})

test('全局wake上限约束未完成调用，空出后其它会话可继续', async t => {
  const jobs = new Map()
  const f = fixture(t, { maxConcurrentWake: 2 }, row => { const job = deferred(); jobs.set(row.id, job); return job.promise })
  const rows = [1, 2, 3].map(n => f.service.create({ note: '任务' + n, delaySeconds: 1 }, human('group:' + (20000 + n))))
  f.advance(1000)
  const first = f.service.tick(); await flush()
  assert.equal(f.wakes.length, 2)
  jobs.get(rows[0].id).resolve({ ok: true }); await flush()
  const next = f.service.tick(); await flush()
  assert.equal(f.wakes.length, 3)
  jobs.get(rows[1].id).resolve({ ok: true }); jobs.get(rows[2].id).resolve({ ok: true })
  await Promise.all([first, next])
})

test('真实deadline timer独立结束永不返回的wake，迟到ok/deferred都不能回写', async t => {
  for (const result of [{ ok: true }, { deferred: true }]) await t.test(JSON.stringify(result), async t => {
    const task = deferred(), f = fixture(t, { wakeWaitSeconds: 15 }, () => task.promise)
    const row = f.service.create({ note: '有限等待', delaySeconds: 1 }, human())
    f.advance(1000); const running = f.service.tick(); await flush()
    f.advance(15000); await f.runTimers(); await running
    assert.equal(f.service.snapshot()[0].status, 'unknown')
    assert.equal(f.service.valid(row.id, 1, row.chatKey), false)
    task.resolve(result); await flush()
    assert.equal(f.service.snapshot()[0].status, 'unknown')
    await f.service.tick(); assert.equal(f.wakes.length, 1)
  })
})

test('取消/修改/关闭及热关闭期间的迟到wake不能恢复旧版本许可', async t => {
  for (const action of ['cancel', 'update', 'close', 'disable']) await t.test(action, async t => {
    const task = deferred(), f = fixture(t, {}, () => task.promise)
    const row = f.service.create({ note: '竞态', delaySeconds: 1 }, human())
    f.advance(1000); const running = f.service.tick(); await flush()
    if (action === 'cancel') f.service.cancel({ id: row.id }, human())
    if (action === 'update') f.service.update({ id: row.id, delaySeconds: 30 }, human())
    if (action === 'close') f.service.close()
    if (action === 'disable') f.configure({ enabled: false })
    assert.equal(f.service.valid(row.id, 1, row.chatKey), false)
    task.resolve({ ok: true }); await running
    const current = f.service.snapshot()[0]
    assert.equal(current.status, action === 'cancel' ? 'cancelled' : action === 'update' ? 'scheduled' : action === 'disable' ? 'blocked' : 'dispatching')
    if (action === 'update') assert.equal(current.version, 2)
  })
})

test('wake仍挂起而发送已claim时，独立截止timer也结束sending且迟到ACK不复活', async t => {
  const task = deferred(), f = fixture(t, { wakeWaitSeconds: 15 }, () => task.promise)
  const row = f.service.create({ note: '发送中仍有截止', delaySeconds: 1 }, human())
  f.advance(1000); const running = f.service.tick(); await flush()
  assert.equal(f.service.beginDelivery(row.id, 1, row.chatKey), true)
  f.advance(15000); await f.runTimers(); await running
  assert.equal(f.service.snapshot()[0].status, 'unknown')
  f.service.delivered(row.id, 1, 123)
  task.resolve({ ok: true }); await flush()
  assert.equal(f.service.snapshot()[0].status, 'unknown')
  assert.equal(f.service.beginDelivery(row.id, 1, row.chatKey), false)
})

test('core确定未提交的deferred可安全等待，但不刷新due或无限延长补响宽限', async t => {
  const f = fixture(t, { overdueGraceMinutes: 1 }, async () => ({ deferred: true, reason: '原会话忙' }))
  const row = f.service.create({ note: '等待用户会话', delaySeconds: 1 }, human())
  f.advance(1000); await f.service.tick()
  const waiting = f.service.snapshot()[0]
  assert.equal(waiting.status, 'scheduled')
  assert.equal(waiting.wakeAt, undefined)
  assert.equal(waiting.dispatchDeadline, undefined)
  assert.equal(waiting.dueAt, row.dueAt)
  f.advance(1000); await f.service.tick(); assert.equal(f.wakes.length, 2)
  f.advance(60000); await f.service.tick()
  assert.equal(f.service.snapshot()[0].status, 'expired')
  assert.equal(f.wakes.length, 2)
})

test('同requestKey先幂等：满额、时间已过去或配置关闭都不新建/复活，冲突明确拒绝', async t => {
  const f = fixture(t, { maxPerChat: 1, maxTotal: 1 })
  const args = { note: '原始请求', delaySeconds: 1, _requestKey: 'same-call' }
  const row = f.service.create(args, human())
  f.advance(5000); f.configure({ minDelaySeconds: 100, enabled: false })
  assert.equal(f.service.create(args, human()).id, row.id)
  for (const [changed, who] of [[{ ...args, note: '不同事项' }, human()], [{ ...args, delaySeconds: 2 }, human()], [args, human('group:20001', '10003')]]) {
    assert.throws(() => f.service.create(changed, who), error => error.code === 'alarm_request_conflict')
  }
  f.service.cancel({ id: row.id }, human())
  assert.equal(f.service.create(args, human()).status, 'cancelled')
  assert.equal(f.service.snapshot().length, 1)
  const other = fixture(t)
  const absolute = { note: '绝对时间原请求', at: new Date(other.now() + 1000).toISOString(), _requestKey: 'absolute-call' }
  const first = other.service.create(absolute, human())
  other.advance(2000)
  assert.equal(other.service.create(absolute, human()).id, first.id)
  assert.throws(() => other.service.create({ ...absolute, _requestKey: 'new-call' }, human()), error => error.code === 'alarm_time')
})

test('无人请求开关按可信wakeKind判断，私聊对象/欢迎者不冒充本轮请求者', t => {
  const f = fixture(t, { allowAutonomous: false })
  for (const chatKey of ['group:20001', 'private:10002']) {
    for (const wakeKind of ['proactive', 'welcome', 'alarm', '']) {
      assert.throws(() => f.service.create({ note: '没有真实新请求', delaySeconds: 1 }, { ...human(chatKey), wakeKind, alarmOwnerQq: '10002' }), error => error.code === 'alarm_autonomous_disabled')
    }
    for (const wakeKind of ['at', 'quote', 'keyword', 'private', 'followup']) {
      const row = f.service.create({ note: '真实请求' + wakeKind, delaySeconds: 1 }, { ...human(chatKey), wakeKind, alarmOwnerQq: '10003' })
      assert.equal(row.ownerQq, '10002', '人类轮不借用alarmOwnerQq元数据')
    }
  }
  f.configure({ allowAutonomous: true })
  const autonomous = f.service.create({ note: '机器人自主', delaySeconds: 1 }, { ...human('private:10002'), wakeKind: 'proactive' })
  assert.equal(autonomous.ownerQq, '0')
  const chained = f.service.create({ note: '原钟后续', delaySeconds: 1 }, { ...human(), wakeKind: 'alarm', alarmOwnerQq: '10002', alarmDepth: 1 })
  assert.equal(chained.ownerQq, '10002')
  f.configure({ allowAutonomous: false })
  assert.equal(f.service.cancel({ id: autonomous.id }, { ...human('private:10002'), isMaster: true }).status, 'cancelled')
})

test('分发前保存失败不调用wake；完成状态保存失败保守未知，重启不重放', async t => {
  const f = fixture(t)
  f.service.create({ note: '落盘边界', delaySeconds: 1 }, human())
  f.advance(1000)
  f.persist((file, next, options) => {
    if (next.alarms.some(row => row.status === 'dispatching')) throw new Error('模拟分发前写盘失败')
    return writeJsonFileSync(file, next, options)
  })
  await f.service.tick()
  assert.equal(f.wakes.length, 0)
  assert.equal(f.service.snapshot()[0].status, 'scheduled')
  f.persist((file, next, options) => {
    if (next.alarms.some(row => row.status === 'queued')) throw new Error('模拟分发后状态写盘失败')
    return writeJsonFileSync(file, next, options)
  })
  await f.service.tick()
  assert.equal(f.wakes.length, 1)
  assert.equal(f.service.snapshot()[0].status, 'unknown')
  f.service.close()
  const reopened = f.make(); await reopened.tick()
  assert.equal(reopened.snapshot()[0].status, 'unknown')
  assert.equal(f.wakes.length, 1)
})

test('单次投递claim持久互斥；明确拒绝可纠正，未知后禁止再次claim和迟到ack复活', async t => {
  const f = fixture(t)
  const row = f.service.create({ note: '只发一次', delaySeconds: 1 }, human())
  f.advance(1000); await f.service.tick()
  assert.equal(f.service.beginDelivery(row.id, 1, row.chatKey), true)
  assert.equal(JSON.parse(fs.readFileSync(f.file)).alarms[0].status, 'sending')
  assert.equal(f.service.beginDelivery(row.id, 1, row.chatKey), false)
  assert.equal(f.service.valid(row.id, 1, row.chatKey), false)
  f.service.deliveryFailed(row.id, 1, { code: 'delivery_rejected', deliveryOutcome: 'rejected' })
  assert.equal(f.service.valid(row.id, 1, row.chatKey), true)
  assert.equal(f.service.beginDelivery(row.id, 1, row.chatKey), true)
  f.service.deliveryFailed(row.id, 1, { code: 'delivery_unknown', deliveryOutcome: 'unknown' })
  assert.equal(f.service.snapshot()[0].status, 'unknown')
  assert.equal(f.service.beginDelivery(row.id, 1, row.chatKey), false)
  f.service.delivered(row.id, 1, 123)
  assert.equal(f.service.snapshot()[0].status, 'unknown')
})

test('sending重启保守未知；claim写盘失败不假确认，取消/更新后旧ack不改新版本', async t => {
  const f = fixture(t)
  const row = f.service.create({ note: 'claim故障', delaySeconds: 1 }, human())
  f.advance(1000); await f.service.tick()
  f.persist((file, next, options) => {
    if (next.alarms.some(row => row.status === 'sending')) throw new Error('模拟claim写盘失败')
    return writeJsonFileSync(file, next, options)
  })
  assert.throws(() => f.service.beginDelivery(row.id, 1, row.chatKey), /claim写盘失败/)
  assert.equal(f.service.snapshot()[0].status, 'queued')
  f.persist(writeJsonFileSync)
  assert.equal(f.service.beginDelivery(row.id, 1, row.chatKey), true)
  f.service.close()
  const reopened = f.make()
  assert.equal(reopened.snapshot()[0].status, 'unknown')
  assert.equal(reopened.beginDelivery(row.id, 1, row.chatKey), false)
  const next = reopened.create({ note: '下一只', delaySeconds: 1 }, human())
  f.advance(1000); await reopened.tick()
  reopened.beginDelivery(next.id, 1, next.chatKey)
  reopened.update({ id: next.id, delaySeconds: 20 }, human())
  reopened.delivered(next.id, 1, 999)
  assert.equal(reopened.snapshot().find(value => value.id === next.id).status, 'scheduled')
})

test('部分确认保留ID与进度但整体unknown，不因首段fired恢复许可', async t => {
  for (const alreadyFired of [false, true]) await t.test(String(alreadyFired), async t => {
    const f = fixture(t), row = f.service.create({ note: '分段边界', delaySeconds: 1 }, human())
    f.advance(1000); await f.service.tick(); f.service.beginDelivery(row.id, 1, row.chatKey)
    if (alreadyFired) f.service.delivered(row.id, 1, -11)
    f.service.deliveryFailed(row.id, 1, { code: 'delivery_unknown', deliveryOutcome: 'partial', confirmedMessageIds: [-11], deliveryProgress: { confirmedParts: 1, totalParts: 2 } })
    const stored = f.service.snapshot()[0]
    assert.equal(stored.status, 'unknown')
    assert.deepEqual(stored.confirmedMessageIds, [-11])
    assert.deepEqual(stored.deliveryProgress, { confirmedParts: 1, totalParts: 2 })
    assert.equal(f.service.beginDelivery(row.id, 1, row.chatKey), false)
  })
})
