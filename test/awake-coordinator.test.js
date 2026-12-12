import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEvent } from '../contracts.js'
import { createAwakeCoordinator } from '../kernel/awake-coordinator.js'

const deferred = () => Promise.withResolvers()
const message = (id, text = '普通群消息', options = {}) => Object.assign(createEvent({
  chatKey: 'group:20001', groupId: 20001, isGroup: true, messageId: id,
  time: 1800000000000 + Number(id), sender: { qq: 10002, name: '群友', isMaster: false }, text,
}), options)

function setup(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-awake-'))
  const submitted = [], replayed = []
  const coordinator = createAwakeCoordinator({ dataDir, log: { info() {} },
    submitBatch: async (events, meta) => { submitted.push({ events, meta }); return { ok: true } },
    replay: async (events, meta) => { replayed.push({ events, meta }); return { ok: true } }, ...options })
  t.after(async () => {
    await coordinator.close()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  coordinator.start({ chatKey: 'group:20001', sessionId: 'session-a' })
  return { coordinator, submitted, replayed, dataDir }
}

test('收消息不触发模型，交付按顺序合批、去重并隔离会话', async t => {
  const h = setup(t, { maxBatch: 2 })
  assert.equal(h.coordinator.capture(message(1)), true)
  assert.equal(h.coordinator.capture(message(1)), true)
  assert.equal(h.coordinator.capture(message(2)), true)
  assert.equal(h.coordinator.capture(message(3)), true)
  assert.equal(h.coordinator.capture(message(4, '', { chatKey: 'group:20002' })), false)
  assert.equal(h.submitted.length, 0)
  assert.equal(h.coordinator.snapshot('session-a').queued, 3)
  await h.coordinator.flush('session-a', { step: '1:1' })
  assert.deepEqual(h.submitted[0].events.map(event => event.messageId), [1, 2])
  assert.equal(h.coordinator.snapshot('session-a').queued, 1)
  await h.coordinator.flush('session-a', { step: '1:1' })
  assert.equal(h.submitted.length, 1)
  await h.coordinator.flush('session-a', { step: '1:2' })
  assert.deepEqual(h.submitted[1].events.map(event => event.messageId), [3])
})

test('空批次不占用步骤交付额度，收消息与在途准入也不互相阻塞', async t => {
  const entered = deferred(), release = deferred()
  const h = setup(t, { submitBatch: async () => { entered.resolve(); await release.promise; return true } })
  assert.equal((await h.coordinator.flush('session-a', { step: '1:1' })).reason, 'empty')
  h.coordinator.capture(message(1))
  const first = h.coordinator.flush('session-a', { step: '1:1' })
  await entered.promise
  assert.equal(h.coordinator.capture(message(2)), true)
  assert.equal(h.coordinator.snapshot('session-a').queued, 2)
  release.resolve()
  assert.equal((await first).count, 1)
  assert.equal(h.coordinator.snapshot('session-a').queued, 1)
})

test('同一步其他工具已交付消息时，等待工具立即返回而不阻塞下一步消费', async t => {
  const h = setup(t)
  h.coordinator.capture(message(1))
  await h.coordinator.flush('session-a', { step: '1:1' })
  const waiting = h.coordinator.wait('session-a', { step: '1:1' })
  assert.equal(h.coordinator.isWaiting('session-a'), false)
  assert.deepEqual(await waiting, { ok: true, reason: 'step-delivered', count: 0 })
  assert.equal(h.submitted.length, 1)
})

test('被准备门禁全部过滤的消息不会成为永远等消费的宿主准入', async t => {
  const h = setup(t, { submitBatch: async () => ({ ok: true, skipped: true }) })
  h.coordinator.capture(message(1))
  assert.equal((await h.coordinator.flush('session-a', { step: '1:1' })).reason, 'skipped')
  assert.deepEqual(h.coordinator.snapshot('session-a').pendingRequestIds, [])
  assert.equal(h.coordinator.snapshot('session-a').queued, 0)
  await h.coordinator.finish('session-a')
  await h.coordinator.turnEnd('session-a')
  assert.equal(h.coordinator.snapshot('session-a'), null)
})

test('失败保留消息和稳定请求ID，重试成功才推进准入水位', async t => {
  const attempts = []
  const h = setup(t, { submitBatch: async (events, meta) => {
    attempts.push({ events, meta })
    if (attempts.length === 1) return false
    return { ok: true }
  } })
  h.coordinator.capture(message(1))
  await assert.rejects(h.coordinator.flush('session-a', { step: '1:1' }), /准入未成功/)
  assert.equal(h.coordinator.snapshot('session-a').queued, 1)
  await h.coordinator.flush('session-a', { step: '1:1' })
  assert.equal(attempts[0].meta.requestId, attempts[1].meta.requestId)
  assert.equal(h.coordinator.snapshot('session-a').admitted, 1)
  assert.equal(h.coordinator.acknowledge('session-a', attempts[1].meta.requestId), true)
  assert.equal(h.coordinator.acknowledge('session-a', attempts[1].meta.requestId), false)
  assert.equal(h.coordinator.snapshot('session-a').consumed, 1)
})

test('等待只在新消息到达时提交，无事件不循环；已超五分钟仍保持当前代次', async t => {
  let clock = 1800000000000
  const h = setup(t, { now: () => clock })
  const waiting = h.coordinator.wait('session-a', { step: '1:1' })
  assert.equal(h.coordinator.isWaiting('session-a'), true)
  assert.equal(h.submitted.length, 0)
  clock += 60 * 60 * 1000
  assert.equal(h.coordinator.isActive('session-a'), true)
  h.coordinator.capture(message(1))
  assert.equal((await waiting).count, 1)
  assert.equal(h.submitted.length, 1)
  assert.equal(h.coordinator.isWaiting('session-a'), false)
  assert.deepEqual(await h.coordinator.wait('session-a', { timeoutMs: 1 }), { ok: true, reason: 'timeout', count: 0 })
  assert.equal(h.submitted.length, 1)
})

test('取消及卸载均释放等待，旧代次不会自动重新启用', async t => {
  for (const action of ['cancel', 'close']) {
    const h = setup(t)
    const waiting = h.coordinator.wait('session-a')
    const rejected = assert.rejects(waiting, { name: 'AbortError' })
    await h.coordinator[action]('session-a')
    await rejected
    assert.equal(h.coordinator.isActive('session-a'), false)
    assert.equal(h.coordinator.capture(message(1)), false)
  }
})

test('最终正文关闸，未交付的明确请求在turn/end后转交，普通观察不续醒', async t => {
  const h = setup(t, { maxBatch: 2 })
  h.coordinator.capture(message(1))
  h.coordinator.capture(message(2, '请回答', { wake: { kind: 'at' } }))
  h.coordinator.capture(message(3))
  h.coordinator.capture(message(4, '另一个请求', { wake: { kind: 'quote' } }))
  await h.coordinator.finish('session-a')
  assert.equal(h.coordinator.capture(message(5)), false)
  assert.equal(h.replayed.length, 0)
  const ended = await h.coordinator.turnEnd('session-a')
  assert.equal(ended.count, 2)
  assert.deepEqual(h.replayed.flatMap(batch => batch.events.map(event => event.messageId)), [2, 4])
  assert.deepEqual(h.replayed[0].events.map(event => event.wake.kind), ['at', 'quote'])
  assert.equal(h.submitted.length, 0)
  assert.equal(h.coordinator.snapshot('session-a'), null)
})

test('取消等待已开始的准入完成，已消费批次不重放，未交付请求保留', async t => {
  const entered = deferred(), release = deferred()
  let h
  h = setup(t, { submitBatch: async (_events, meta) => {
    entered.resolve()
    h.coordinator.acknowledge('session-a', meta.requestId)
    await release.promise
    return true
  } })
  h.coordinator.capture(message(1, '已准入', { wake: { kind: 'at' } }))
  const flushing = h.coordinator.flush('session-a', { step: '1:1' })
  await entered.promise
  h.coordinator.capture(message(2, '未交付', { wake: { kind: 'at' } }))
  let closed = false
  const cancelling = h.coordinator.cancel('session-a').then(() => { closed = true })
  assert.equal(h.coordinator.isActive('session-a'), false)
  assert.equal(closed, false)
  release.resolve()
  await flushing
  await cancelling
  assert.equal(h.coordinator.snapshot('session-a').consumed, 1)
  await h.coordinator.turnEnd('session-a')
  assert.deepEqual(h.replayed[0].events.map(event => event.messageId), [2])
})

test('实际消费后准入回调报错或返回失败，不重复投递已见请求', async t => {
  for (const outcome of ['throw', 'reject']) {
    let h
    let calls = 0
    h = setup(t, { submitBatch: async (_events, meta) => {
      calls += 1
      h.coordinator.acknowledge('session-a', meta.requestId)
      if (outcome === 'throw') throw new Error('准入尾部故障')
      return { ok: false }
    } })
    h.coordinator.capture(message(1, '已被宿主消费', { wake: { kind: 'at' } }))
    assert.equal((await h.coordinator.flush('session-a', { step: '1:1' })).ok, true)
    assert.equal(h.coordinator.snapshot('session-a').queued, 0)
    assert.equal(h.coordinator.snapshot('session-a').admitted, 1)
    assert.equal(h.coordinator.snapshot('session-a').consumed, 1)
    assert.deepEqual(h.coordinator.snapshot('session-a').pendingRequestIds, [])
    assert.equal((await h.coordinator.flush('session-a', { step: '1:2' })).reason, 'empty')
    await h.coordinator.turnEnd('session-a')
    assert.equal(calls, 1)
    assert.equal(h.replayed.length, 0)
  }
})

test('已准入未消费的批次取消后仍保留，宿主确认移除后才转交明确请求', async t => {
  const h = setup(t)
  h.coordinator.capture(message(1, '明确请求', { wake: { kind: 'at' } }))
  h.coordinator.capture(message(2, '旁观消息'))
  const admitted = await h.coordinator.flush('session-a', { step: '1:1' })
  assert.equal(h.coordinator.snapshot('session-a').queued, 0)
  assert.deepEqual(h.coordinator.snapshot('session-a').pendingRequestIds, [admitted.requestId])
  await h.coordinator.cancel('session-a')
  await h.coordinator.turnEnd('session-a')
  assert.equal(h.replayed.length, 0)
  assert.equal(await h.coordinator.discardAdmission('session-a', admitted.requestId), true)
  assert.equal(h.coordinator.snapshot('session-a').queued, 2)
  assert.equal(await h.coordinator.discardAdmission('session-a', admitted.requestId), false)
  await h.coordinator.turnEnd('session-a')
  assert.deepEqual(h.replayed.flatMap(batch => batch.events.map(event => event.messageId)), [1])
  assert.equal(h.coordinator.snapshot('session-a'), null)
})

test('宿主已消费的批次不能再次撤回或转交', async t => {
  const h = setup(t)
  h.coordinator.capture(message(1, '明确请求', { wake: { kind: 'at' } }))
  const admitted = await h.coordinator.flush('session-a', { step: '1:1' })
  await h.coordinator.cancel('session-a')
  assert.equal(h.coordinator.acknowledge('session-a', admitted.requestId), true)
  assert.equal(await h.coordinator.discardAdmission('session-a', admitted.requestId), false)
  await h.coordinator.turnEnd('session-a')
  assert.equal(h.replayed.length, 0)
})

test('重放失败不丢请求，后续可重试；积压不保存在运行TurnContext中', async t => {
  let attempts = 0
  const replayed = []
  const h = setup(t, { replay: async events => {
    attempts += 1
    if (attempts === 1) throw new Error('转交故障')
    replayed.push(...events)
  } })
  const ev = message(1, '明确请求', { wake: { kind: 'at' }, turnCtx: { secret: '不可保留' },
    imageParts: [{ data: '不可复制的base64' }] })
  ev._scratch.runtimeSecret = '不可落盘'
  h.coordinator.capture(ev)
  h.coordinator.capture(message(2))
  await assert.rejects(h.coordinator.turnEnd('session-a'), /转交故障/)
  await h.coordinator.turnEnd('session-a')
  assert.deepEqual(replayed.map(event => event.messageId), [1])
  assert.equal(replayed[0].turnCtx, null)
  assert.equal(replayed[0]._scratch.runtimeSecret, undefined)
  assert.deepEqual(replayed[0].imageParts, [])
})

test('增量恢复转发与本条原生视频来源，排除旧权限、运行对象和内联媒体', async t => {
  const h = setup(t)
  const event = message(1, '看看这条转发和视频', {
    rawSegments: [{ type: 'video', data: { file: 'video-handle', url: 'https://media.example/video' } },
      { type: 'image', data: { file: 'base64://SECRET_IMAGE_BYTES' } }],
    imageParts: [{ data: 'SECRET_IMAGE_BYTES' }],
  })
  event._scratch.forwards = [{ id: 'forward-1', content: [{ type: 'text', data: { text: '转发正文' } },
    { type: 'image', data: { file: 'data:image/png;base64,SECRET_FORWARD_BYTES', url: 'https://media.example/image' } }] }]
  event._scratch['video-read:seg'] = { kind: 'video', file: 'video-handle', fileId: 'native-video-id',
    url: 'https://media.example/video', keys: ['file', 'fileId', 'url'], grant: { id: '旧授权' } }
  event._scratch.quote = { senderId: '10003', messageId: '99', body: '旧引用正文', fileReadGrants: ['旧授权'] }
  event._scratch.turnExtras = { fileReadGrants: [{ fileId: '旧授权' }] }
  event._scratch.runtimePromise = Promise.resolve('运行时')
  h.coordinator.capture(event)
  const files = fs.readdirSync(path.join(h.dataDir, 'awake'), { recursive: true })
    .filter(file => /^\d+\.json$/.test(path.basename(file)))
  const diskText = fs.readFileSync(path.join(h.dataDir, 'awake', files[0]), 'utf8')
  assert.doesNotMatch(diskText, /SECRET_|旧授权|runtimePromise|旧引用正文/)
  await h.coordinator.flush('session-a', { step: '1:1' })
  const restored = h.submitted[0].events[0]
  assert.equal(restored._scratch.forwards[0].content[0].data.text, '转发正文')
  assert.deepEqual(restored._scratch.forwards[0].content[1].data, { url: 'https://media.example/image' })
  assert.equal(restored._scratch['video-read:seg'].fileId, 'native-video-id')
  assert.equal(restored._scratch['video-read:seg'].grant, undefined)
  assert.deepEqual(restored._scratch.quote, { senderId: '10003', messageId: '99' })
  assert.equal(restored._scratch.turnExtras, undefined)
  assert.deepEqual(restored.imageParts, [])

  const fileEvent = message(2, '普通文件不恢复为原生视频', { rawSegments: [{ type: 'file', data: { file: 'movie.mp4' } }] })
  fileEvent._scratch['video-read:seg'] = { kind: 'video', fileId: 'stale-native-video' }
  h.coordinator.capture(fileEvent)
  await h.coordinator.flush('session-a', { step: '1:2' })
  assert.equal(h.submitted[1].events[0]._scratch['video-read:seg'], undefined)
})

test('同群不同DSH会话不继承持续代次，原会话仍可绑定', async t => {
  const h = setup(t)
  const detached = { chatKey: 'group:20001', sessionId: 'alarm-session' }
  const original = { chatKey: 'group:20001', sessionId: 'session-a' }
  h.coordinator.bindTurn(detached)
  h.coordinator.bindTurn(original)
  assert.equal(detached.awakeEpoch, undefined)
  assert.equal(original.awakeEpoch, h.coordinator.epoch('session-a'))
  assert.equal(h.coordinator.isActive('session-a'), true)
})

test('跨批材料去重只在提交确认后推进，重建协调器不恢复旧活动', async t => {
  const h = setup(t)
  assert.equal(h.coordinator.delta('session-a', 'persona', { version: 1 }), true)
  h.coordinator.commitDelta('session-a', 'persona', { version: 1 })
  assert.equal(h.coordinator.delta('session-a', 'persona', { version: 1 }), false)
  assert.equal(h.coordinator.delta('session-a', 'persona', { version: 2 }), true)
  const turn = { chatKey: 'group:20001', sessionId: 'session-a' }
  h.coordinator.bindTurn(turn)
  assert.equal(turn.awakeEpoch, h.coordinator.epoch('session-a'))
  h.coordinator.capture(message(1))
  await h.coordinator.close()
  const restarted = createAwakeCoordinator({ dataDir: h.dataDir, log: { info() {} } })
  assert.deepEqual(restarted.snapshot(), [])
  assert.equal(restarted.isActive('session-a'), false)
  await restarted.close()
})
