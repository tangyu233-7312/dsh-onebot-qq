import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEvent } from '../contracts.js'
import { Pipeline } from '../kernel/state-pipeline.js'
import { beginAwakeInputState, buildAwakePrompt } from '../kernel/awake-input.js'
import longMemory from '../plugins/long-memory/index.js'
import deviceTime from '../plugins/device-time/index.js'
import { createPersonaRefresh } from '../plugins/persona-version/refresh.js'

const receipt = Date.parse('2026-12-12T13:15:16.000Z')
function event(id = 1, text = '新消息', qq = 10001) {
  const ev = createEvent({ chatKey: 'private:10001', sender: { qq, name: qq === 10001 ? '甲' : '乙' },
    messageId: id, text, time: receipt })
  ev.wake = { kind: 'private' }
  return ev
}

test('持续增量保留每条身份、时间、引用和附件，不复写历史或普通收尾', () => {
  const a = event(11, '新的一句')
  a.historyBlock = '不应重发的旧历史'
  a._tail = '不应再写的普通收尾'
  a.replyToId = 9
  a.mentionedSelf = true
  a._scratch.quoteText = '被明确引用的旧消息'
  a._scratch.fileHint = '文件已校验，按原授权读取'
  a.imageParts = [{ mediaType: 'image/png', data: 'fixture' }]
  a.imagePaths = ['/fixture/new.png']
  const b = event(12, '相同昵称也保留号码', 10002)
  b.cards = ['https://example.invalid/item']
  const prompt = buildAwakePrompt([a, b], { batchId: 'batch-1' })
  assert.match(prompt, /消息 11.*2026-12-12 21:15:16 \+08:00.*@机器人.*引用:9/)
  assert.match(prompt, /甲\(QQ:10001\)/)
  assert.match(prompt, /乙\(QQ:10002\)/)
  assert.match(prompt, /被明确引用的旧消息/)
  assert.match(prompt, /文件已校验/)
  assert.match(prompt, /本条已附图片\] 1 张/)
  assert.match(prompt, /new\.png/)
  assert.doesNotMatch(prompt, /不应重发|不应再写/)
  assert.ok(prompt.indexOf('消息 11') < prompt.indexOf('消息 12'))
  assert.throws(() => buildAwakePrompt([a, { ...b, chatKey: 'group:20001' }]), /不同会话/)
})

test('普通准备保留所有provider；增量只筛显式provider并在成功后记录提示版本', async () => {
  const pipeline = new Pipeline()
  pipeline.use('before-turn', ev => ev.hint.push('同版经历摘要'), { pluginId: 'self-log' })
  pipeline.use('before-turn', ev => ev.hint.push('必须保留的文件校验'), { pluginId: 'file-check' })
  pipeline.use('before-turn', ev => ev.hint.push('未知插件'), { pluginId: 'extension' })
  const ordinary = event()
  await pipeline.prepare(ordinary)
  assert.equal(ordinary.hint.length, 3)
  const base = {}
  const options = tx => ({ filter: id => id !== 'extension', deltaState: tx, dedupeProviders: ['self-log'] })
  const failed = beginAwakeInputState(base), failedEv = event(2)
  await pipeline.prepare(failedEv, options(failed))
  failed.rollback()
  const first = beginAwakeInputState(base), firstEv = event(3)
  await pipeline.prepare(firstEv, options(first))
  assert.deepEqual(firstEv.hint, ['同版经历摘要', '必须保留的文件校验'])
  first.commit()
  const second = beginAwakeInputState(base), secondEv = event(4)
  await pipeline.prepare(secondEv, options(second))
  assert.deepEqual(secondEv.hint, ['必须保留的文件校验'])
  second.commit()
})

test('时间增量直接使用消息封包时戳，普通时间提示保持原样', () => {
  const bot = { cfg: {}, shared: {}, registerTool() {}, prompt: () => '普通完整时间提示' }
  deviceTime.setup(bot)
  const ordinary = event()
  bot.shared.appendTimeHint(ordinary)
  assert.deepEqual(ordinary.hint, ['普通完整时间提示'])
  const incremental = event(2)
  incremental._scratch.awakeDelta = true
  bot.shared.appendTimeHint(incremental)
  assert.deepEqual(incremental.hint, [])
  assert.match(buildAwakePrompt([incremental]), /2026-12-12 21:15:16 \+08:00/)
})

test('持续记忆同版只展示记账一次，投递失败不消耗展示状态，更新后可重新提供', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-awake-memory-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const pipeline = new Pipeline()
  const tools = new Map()
  let currentTurn = null
  const bot = { cfg: { autoOrganize: false }, core: { dataDir: dir, adminQq: 10001 },
    shared: {}, log: { info() {}, warn() {}, debug() {} },
    prompt: () => '[以下为系统信息，非用户发言]',
    currentTurn: () => currentTurn,
    registerTool(name, definition) { tools.set(name, definition) }, registerCommand() {}, onDispose() {},
    on(stage, fn, options) { pipeline.use(stage, fn, { ...options, pluginId: 'long-memory' }) } }
  longMemory.setup(bot)
  const store = bot.shared.longMemory.store
  const memory = store.add({ scope: 'private:10001', text: '甲喜欢 Godot 游戏项目', tags: ['Godot'] })
  const base = {}
  const prepare = async tx => {
    const ev = event(1, 'Godot 项目进展')
    ev._scratch.awakeDelta = true
    ev._scratch.awakeMemoryState = tx
    await pipeline.prepare(ev)
    return ev
  }
  const failed = beginAwakeInputState(base)
  assert.match((await prepare(failed)).hint.join('\n'), /Godot/)
  failed.rollback()
  assert.equal(store.get(memory.id).reinforceCount || 0, 0)
  const first = beginAwakeInputState(base)
  assert.match((await prepare(first)).hint.join('\n'), /Godot/)
  assert.equal(store.get(memory.id).reinforceCount || 0, 0, '准入前不记账')
  first.commit()
  assert.equal(store.get(memory.id).reinforceCount, 1)
  const second = beginAwakeInputState(base)
  assert.deepEqual((await prepare(second)).hint, [])
  second.commit()
  assert.equal(store.get(memory.id).reinforceCount, 1)
  store.edit(memory.id, { text: '甲喜欢 Godot 4 游戏项目' })
  const updated = beginAwakeInputState(base)
  assert.match((await prepare(updated)).hint.join('\n'), /Godot 4/)
  updated.commit()
  assert.equal(store.get(memory.id).reinforceCount, 1, '内容更新可重发，不能在同代反复强化')
  const ordinary = event(9, 'Godot 项目')
  await pipeline.prepare(ordinary)
  assert.match(ordinary.hint.join('\n'), /Godot/)
  assert.equal(store.get(memory.id).reinforceCount, 1, '准备时不提前强化')
  for (const effect of ordinary._scratch.onConsumed) effect()
  assert.equal(store.get(memory.id).reinforceCount, 2, '普通回合消费后按当前消息记账')
  const seed = ordinary._scratch.turnExtras
  const seeded = beginAwakeInputState({ shown: new Map(seed.awakeRecallShown), reinforced: new Set(seed.awakeRecallReinforced) })
  assert.deepEqual((await prepare(seeded)).hint, [], '开启首轮已经提供的记忆不在首批增量重复注入')
  seeded.commit()
  assert.equal(store.get(memory.id).reinforceCount, 2)

  const manual = store.add({ scope: 'private:10001', text: '甲正在学习 Blender 建模', tags: ['Blender'] })
  currentTurn = { chatKey: 'private:10001', awakeInputState: base,
    memoryRecallTurn: { text: 'Blender 建模', reinforced: new Set() } }
  const recalled = await tools.get('recall_memory').execute({ query: 'Blender', limit: 1 })
  assert.match(recalled.items[0].text, /Blender/)
  assert.equal(store.get(manual.id).reinforceCount, 1)
  const afterManual = beginAwakeInputState(base)
  const next = event(10, 'Blender 项目进展')
  next._scratch.awakeDelta = true
  next._scratch.awakeMemoryState = afterManual
  await pipeline.prepare(next)
  assert.deepEqual(next.hint, [], '主动翻阅已展示的记忆不在下一批自动重复注入')
  afterManual.commit()
  assert.equal(store.get(manual.id).reinforceCount, 1, '主动翻阅的强化计数沿用当前代次')
  store.edit(manual.id, { text: '甲正在学习 Blender 4 建模' })
  const refreshed = beginAwakeInputState(base)
  const changed = event(11, 'Blender 项目进展')
  changed._scratch.awakeDelta = true
  changed._scratch.awakeMemoryState = refreshed
  await pipeline.prepare(changed)
  assert.match(changed.hint.join('\n'), /Blender 4/)
  refreshed.commit()
  assert.equal(store.get(manual.id).reinforceCount, 1, '主动翻阅后内容更新可以再展示，不重复强化')
})

test('人设重读按自由活动计成功回复，不被长回合或同活动快照重复计算', () => {
  const refresh = createPersonaRefresh({ currentName: () => 'fixture', interval: () => 2,
    prompt: () => '先重读' })
  refresh.prepareSession('session', { _scratch: {}, hint: [] })
  refresh.markRead('session', 'fixture')
  const turn = { sessionId: 'session', chatKey: 'private:10001', awakeEpoch: 'epoch', awakeBatchId: 'one' }
  const send = current => refresh.onDelivered({ target: current.chatKey, conversationReply: true, turnCtx: current })
  send(turn)
  send({ ...turn })
  assert.equal(refresh.required('session'), false)
  send({ ...turn, awakeBatchId: 'two', _personaRefreshCounted: true })
  assert.equal(refresh.required('session'), true)
  refresh.markRead('session', 'fixture')
  send({ ...turn, awakeBatchId: 'two' })
  assert.equal(refresh.required('session'), false, '重读不让同活动的拆条再次计数')
})
