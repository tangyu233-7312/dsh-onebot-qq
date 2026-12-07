import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createAlarmService } from '../plugins/alarms/service.js'
import { writeJsonFileSync } from '../platform/atomic.js'
import { collectSchema, writeValue } from '../admin/schema.js'
import { bootKernel, tmpDir, ADMIN_QQ, GROUP_ID, MEMBER_QQ } from './helpers.mjs'

const turn = (chatKey = 'group:20001', owner = '10002') => ({ chatKey, participants: [owner], isMaster: false })
function fixture(t, overrides = {}) {
  const dir = tmpDir('alarms'), file = path.join(dir, 'state.json')
  let at = Date.parse('2026-12-07T05:00:00Z'), cfg = { minDelaySeconds: 1, ...overrides }
  const wakes = []
  const make = extra => createAlarmService({ file, config: () => cfg, now: () => at,
    wake: async row => { wakes.push(row); return { ok: true, requestId: 'request-1' } }, ...extra })
  const service = make()
  t.after(() => { service.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  return { service, file, make, wakes, advance: ms => { at += ms }, configure: patch => { cfg = { ...cfg, ...patch } } }
}

test('群/私聊闹钟持久化、到点一次唤醒；回执后不重复发送', async t => {
  for (const chatKey of ['group:20001', 'private:10002']) {
    const f = fixture(t), who = turn(chatKey)
    const row = f.service.create({ note: '五分钟后喝水', delaySeconds: 300 }, who)
    assert.equal(JSON.parse(fs.readFileSync(f.file)).alarms[0].id, row.id)
    f.advance(299000); await f.service.tick(); assert.equal(f.wakes.length, 0)
    f.advance(1000); await f.service.tick(); await f.service.tick()
    assert.equal(f.wakes.length, 1)
    assert.equal(f.wakes[0].chatKey, chatKey)
    assert.equal(f.service.list(who)[0].status, 'queued')
    assert.equal(f.service.valid(row.id, 1, chatKey), true)
    f.service.delivered(row.id, 1, -100)
    assert.equal(f.service.valid(row.id, 1, chatKey), false)
    assert.equal(f.service.list(who)[0].status, 'fired')
  }
})

test('中途取消/修改使旧版本失效；取消可在配置关闭时完成', async t => {
  const f = fixture(t), who = turn()
  const first = f.service.create({ note: '取消样例', delaySeconds: 300 }, who)
  f.service.cancel({ id: first.id }, who)
  f.advance(300000); await f.service.tick(); assert.equal(f.wakes.length, 0)
  const second = f.service.create({ note: '改时间', delaySeconds: 1 }, who)
  f.advance(1000); await f.service.tick()
  assert.equal(f.service.valid(second.id, 1, who.chatKey), true)
  const changed = f.service.update({ id: second.id, delaySeconds: 60 }, who)
  assert.equal(changed.version, 2)
  assert.equal(f.service.valid(second.id, 1, who.chatKey), false)
  f.configure({ enabled: false })
  assert.equal(f.service.cancel({ id: second.id }, who).status, 'cancelled')
  assert.throws(() => f.service.create({ note: '关闭时不能设', delaySeconds: 1 }, who), /关闭/)
})

test('重启恢复未到点钟，已分发但未确认的钟转未知而不重放', async t => {
  const f = fixture(t), who = turn()
  const row = f.service.create({ note: '恢复', delaySeconds: 5 }, who)
  f.service.close()
  const recovered = f.make(); t.after(() => recovered.close())
  f.advance(5000); await recovered.tick()
  assert.equal(f.wakes.length, 1)
  recovered.close()
  const again = f.make(); t.after(() => again.close())
  assert.equal(again.list(who).find(r => r.id === row.id).status, 'unknown')
  await again.tick(); assert.equal(f.wakes.length, 1)
})

test('超期/离线/配置热改与未知发送确认等待均有界', async t => {
  const f = fixture(t, { overdueGraceMinutes: 1, wakeWaitSeconds: 15 }), who = turn()
  const row = f.service.create({ note: '过期', delaySeconds: 1 }, who)
  f.advance(62000); await f.service.tick()
  assert.equal(f.service.list(who).find(r => r.id === row.id).status, 'expired')
  const queued = f.service.create({ note: '未回执', delaySeconds: 1 }, who)
  f.advance(1000); await f.service.tick(); f.advance(16000); await f.service.tick()
  assert.equal(f.service.list(who).find(r => r.id === queued.id).status, 'unknown')
  const offline = f.make({ online: () => false }); t.after(() => offline.close())
  offline.create({ note: '离线不调用模型', delaySeconds: 1 }, who)
  f.advance(1000); await offline.tick(); assert.equal(f.wakes.length, 1)
})

test('闹钟隔离、实际参与者归属、限额、时间与自唤醒链限制', t => {
  const f = fixture(t, { maxPerChat: 1, maxChainDepth: 0 }), who = turn()
  const row = f.service.create({ note: '自己的', delaySeconds: 1 }, who)
  assert.equal(f.service.list(turn('private:10002')).length, 0)
  for (const other of [turn('private:10002'), turn('group:20001', '10003')]) {
    assert.throws(() => f.service.cancel({ id: row.id }, other), /没有你可管理/)
  }
  assert.throws(() => f.service.create({ note: '超限', delaySeconds: 2 }, who), /上限/)
  assert.throws(() => f.service.create({ note: '借人', delaySeconds: 2, recipientQq: '10003' }, turn('group:20002')), /实际参与者/)
  assert.throws(() => f.service.create({ note: '无时区', at: '2026-12-07T14:00:00' }, turn('group:20003')), /时区/)
  assert.throws(() => f.service.create({ note: '无限链', delaySeconds: 2 }, { ...turn('group:20004'), alarmDepth: 1 }), /连续自主唤醒/)
  assert.throws(() => f.service.create({ note: '混合', delaySeconds: 2 }, { ...turn('group:20005'), participants: ['10002', '10003'] }), /多人参与/)
  f.configure({ allowAutonomous: false })
  assert.throws(() => f.service.create({ note: '无人', delaySeconds: 2 }, { chatKey: 'group:20006', participants: [] }), /自主闹钟已关闭/)
})

test('状态落盘失败不会虚假确认设钟/取消；同工具调用重放返回原钟', t => {
  const f = fixture(t), who = turn()
  const row = f.service.create({ note: '幂等', delaySeconds: 5, _requestKey: 's:call-1' }, who)
  assert.equal(f.service.create({ note: '幂等', delaySeconds: 5, _requestKey: 's:call-1' }, who).id, row.id)
  const denied = f.make({ persist: () => { throw new Error('写盘失败') } }); t.after(() => denied.close())
  assert.throws(() => denied.cancel({ id: row.id }, who), /写盘失败/)
  assert.equal(denied.list(who)[0].status, 'scheduled')
  assert.throws(() => denied.create({ note: '不能确认', delaySeconds: 2 }, turn('group:20002')), /写盘失败/)
  assert.equal(denied.snapshot().length, 1)
})

test('真实内核工具创建/取消接线，控制台schema包含可改选项', async t => {
  const h = await bootKernel({ config: { plugins: { alarms: true }, pluginConfig: { alarms: { minDelaySeconds: 1 } } } })
  t.after(h.dispose)
  const sid = 'alarm-user', who = { ...turn('group:' + GROUP_ID, String(MEMBER_QQ)), sessionId: sid }
  h.kernel.turnBySession.set(sid, who)
  const exec = { agent: { session: { id: sid } } }
  const made = await h.ctx.dispatchTool('mcp__qq__set_alarm', { delaySeconds: 300, note: '记得喝水' }, exec)
  assert.equal(made.ok, true); assert.equal(made.alarm.chatKey, who.chatKey)
  const listed = await h.ctx.dispatchTool('mcp__qq__list_alarms', {}, exec)
  assert.equal(listed.alarms.length, 1)
  assert.equal((await h.ctx.dispatchTool('mcp__qq__cancel_alarm', { id: made.alarm.id }, exec)).alarm.status, 'cancelled')
  assert.equal((await h.ctx._registeredTools.get('mcp__qq__set_alarm').execute({ note: '借身份', delaySeconds: 1 }, { agent: { session: { id: 'unknown' } } })).ok, false)
  const def = h.kernel.pluginDefs.find(p => p.id === 'alarms')
  assert.equal(def.loaded, true)
  const schema = collectSchema(h.kernel, h.raw)
  const controls = schema.controls.filter(control => control.plugin === 'alarms')
  assert.ok(controls.length >= 14)
  assert.ok(controls.some(control => control.key === 'alarms.overdueGraceMinutes' && control.unit === '分钟'))
  assert.ok(schema.groups.some(group => group.name === '闹钟'))
  const raw = structuredClone(h.raw)
  writeValue(h.kernel, 'alarms.maxPerChat', 3, raw)
  writeValue(h.kernel, 'alarms.enabled', false, raw)
  fs.writeFileSync(h.configPath, JSON.stringify(raw))
  await h.kernel.reloadConfig()
  assert.equal(h.kernel.shared.alarms.settings().enabled, false)
  assert.equal(h.kernel.shared.alarms.settings().perChat, 3)
})

test('到点走正式DSH输入并发送到原会话；取消后的旧模型回执被拦', async t => {
  for (const cancelled of [false, true]) {
    const dataDir = tmpDir('alarm-wake'), file = path.join(dataDir, 'state', 'alarms.json')
    const row = { id: 'wake-case', chatKey: 'group:' + GROUP_ID, ownerQq: String(ADMIN_QQ), note: '提醒喝水', dueAt: Date.now() - 50,
      status: 'scheduled', version: 1, depth: 0, createdAt: Date.now(), updatedAt: Date.now() }
    writeJsonFileSync(file, { version: 1, alarms: [row] })
    const h = await bootKernel({ dataDir, config: { pluginConfig: { 'persona-voice': { splitReplyEnabled: false }, alarms: { minDelaySeconds: 1 } } } })
    t.after(() => { h.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }) })
    h.kernel.onebot.health = () => ({ linked: true, qqLoggedIn: true })
    await h.kernel.shared.alarms.tick()
    const req = h.ctx._prompts.find(req => JSON.stringify(req).includes('wake-case'))
    assert.ok(req, '提交真实宿主输入，而非只发送固定文本')
    assert.equal(req.mode, 'queue')
    assert.ok(!JSON.stringify(req.content).includes(']: 提醒喝水'), '不是伪造用户消息')
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
    if (cancelled) h.kernel.shared.alarms.cancel({ id: row.id }, { ...turn(row.chatKey, String(ADMIN_QQ)), isMaster: true })
    const execution = { agent: { session: { id: req.sessionId } } }
    if (cancelled) {
      await assert.rejects(h.ctx.dispatchTool('mcp__qq__send_message', { target: row.chatKey, text: '该取消的提醒' }, execution), /闹钟已/)
      assert.equal(h.sent.length, 0)
    } else {
      await h.ctx.dispatchTool('mcp__qq__send_message', { target: 'private:' + ADMIN_QQ, text: '喝水时间到了' }, execution)
      assert.equal(h.sent.length, 1)
      assert.equal(h.sent[0].target, row.chatKey)
      assert.match(h.sent[0].wire, /CQ:at/)
      assert.equal(h.kernel.shared.alarms.snapshot()[0].status, 'fired')
    }
  }
})
