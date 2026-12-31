import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { bootKernel, createMockCtx, emitRaw, groupAtEvent, ADMIN_QQ, MEMBER_QQ, GROUP_ID, waitFor } from './helpers.mjs'
import { createMediaJobs } from '../kernel/media-jobs.js'
import { collectSchema, writeValue } from '../admin/schema.js'
import { reviewLimits } from '../plugins/imagegen/review.js'
import { shrinkImageForModel } from '../kernel/image-resize.js'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL9WQAAAABJRU5ErkJggg=='
const target = 'group:' + GROUP_ID
const draw = { prompt: '一把雨伞', target, review: '只看看伞面的颜色', text: '提前写的评价不能发送' }
const answer = '蓝色伞面还挺显眼。'

async function fixture(t, mode = '') {
  const ctx = createMockCtx()
  const requests = [], saved = []
  const result = Promise.withResolvers()
  const llm = {
    async resolveModelInfo() { return { inputModalities: mode === '文字' ? ['text'] : ['text', 'image'] } },
    async prepareCall(config) {
      return { config, inputModalities: mode === '切换纯文字' ? ['text'] : ['text', 'image'], stream: this.stream }
    },
    async *stream(options) {
      requests.push(options)
      const text = await result.promise
      yield { type: 'text-delta', text }
      yield { type: 'finish', reason: { kind: mode === '截断' ? 'max-tokens' : 'stop' } }
    },
  }
  const get = ctx.get.bind(ctx)
  ctx.get = name => name === 'llm' ? llm : name === 'attachments' ? {
    async saveImages(inputs) {
      if (mode === '附件拒收') throw new Error('模拟超额')
      saved.push(...inputs)
      return inputs.map(im => ({ attachmentId: 'sample-image', mediaType: im.mediaType,
        width: mode === '预览越界' ? 321 : 1, height: 1, bytes: im.data.length }))
    },
  } : get(name)
  const route = { provider: 'mock-provider', model: 'mock-vision', reasoningEffort: 'low' }
  ctx.sessionController.projections = async () => ({ kind: 'sequenced',
    values: { modelSelection: { next: mode === '无会话模型' ? undefined : route } } })
  const h = await bootKernel({ ctx, config: {
    credentials: { gptImage: { protocol: 'openai-images', baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'test' } },
    pacing: { merge: { enabled: false } }, pluginConfig: { imagegen: { optimizePrompt: false,
      ...(mode === '关闭' && { reviewEnabled: false }), ...(mode === '预览越界' && { reviewMaxSide: 320 }) } },
    promptTexts: { imagegen: { review: mode === '清空' ? '' : '用简短口语回答' } },
  } })
  const pending = Promise.withResolvers()
  const calls = []
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(String(url))
    await pending.promise
    return Response.json({ data: [{ b64_json: png }] })
  })
  t.after(() => { result.resolve(''); pending.resolve(); return h.dispose() })
  await emitRaw(h.kernel, groupAtEvent({ text: '无关的上文。帮我画伞并点评。', messageId: 702 }))
  const first = await waitFor(() => ctx._prompts[0])
  const session = { id: first.sessionId }
  ctx.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', session, { type: 'user/message', data: { source: { rpcId: first.requestId } } })
  const end = () => ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  const call = args => ctx.dispatchTool('mcp__qq__generate_image', args, { agent: { session } })
  const state = () => h.kernel.shared.drawJobs()[0]?.state
  const release = () => pending.resolve()
  const render = value => ctx._registeredTools.get('mcp__qq__generate_image').output.render(draw, value)
  return { ...h, state, call, end, release, render, requests, saved, calls, result, route }
}

test('仅按需同步查看本次成品，原工具回执携带正式宿主附件，预览失败不重画', async t => {
  for (const mode of ['附图', '不点评', '文字', '无会话模型', '附件拒收', '预览越界', '关闭']) await t.test(mode, async st => {
    const h = await fixture(st, mode)
    h.release()
    const result = await h.call(mode === '不点评' ? { prompt: draw.prompt, target } : draw)
    const blocks = h.render(result)
    assert.equal(result.ok, true)
    assert.equal(h.sent.filter(row => row.kind === 'media').length, 1)
    assert.doesNotMatch(h.sent.find(row => row.kind === 'media').wire, /提前写的评价/)
    assert.equal(h.calls.length, 1)
    assert.equal(h.requests.length, 0)
    assert.equal(h.ctx._prompts.length, 1)
    assert.equal(blocks.filter(p => p.type === 'image').length, mode === '附图' ? 1 : 0)
    assert.doesNotMatch(blocks[0].text, /sample-image|iVBOR|模拟超额/)
    if (mode === '附图') {
      assert.equal(blocks[1].attachment.attachmentId, 'sample-image')
      assert.equal(h.saved.length, 1)
      assert.deepEqual(h.saved[0].data, Buffer.from(png, 'base64'))
    } else if (mode === '关闭' || mode === '不点评') {
      assert.equal(h.saved.length, 0)
      assert.equal(result.visualStatus, mode === '关闭' ? 'disabled' : undefined)
    } else assert.equal(result.visualStatus, 'unavailable')
  })
})

test('后台点评脱离已结束的原回合，只在原图确认后发一条，不重画也不借后续输入', async t => {
  for (const mode of ['完成', '不点评', '关闭', '清空', '取消', '重置', '撤权', '文字', '切换纯文字', '截断', '图未确认', '点评未确认', '越权提及']) await t.test(mode, async st => {
    const h = await fixture(st, mode)
    if (mode === '图未确认') h.kernel.onebot.sendMedia = async () => null
    let attempts = 0
    if (mode === '点评未确认') h.kernel.onebot.sendMessage = async () => { attempts++; return null }
    const result = await h.call(mode === '不点评' ? { prompt: draw.prompt, target, background: true } : { ...draw, background: true })
    assert.equal(result.accepted, true)
    assert.equal(h.state(), '进行中')
    assert.equal(h.requests.length, 0)
    h.end()
    assert.equal(h.kernel.turnBySession.size, 0)
    h.release()
    if (['图未确认', '关闭', '清空', '文字', '切换纯文字', '不点评'].includes(mode)) {
      await waitFor(() => !['进行中', '发送中', '成品已发，点评中'].includes(h.state()))
      assert.equal(h.requests.length, 0)
      assert.equal(h.sent.length, mode === '图未确认' ? 0 : 1)
      if (mode !== '切换纯文字') assert.equal(h.saved.length, 0)
      return
    }
    const request = await waitFor(() => h.requests[0])
    assert.equal(h.kernel.workCounts().processing, 1)
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0].kind, 'media')
    for (const [key, value] of Object.entries(h.route)) assert.equal(request[key], value)
    assert.equal(request.tools, undefined)
    assert.equal(request.maxTokens, 512)
    assert.match(request.system, /用简短口语回答/)
    assert.deepEqual(request.messages.map(m => m.role), ['user'])
    const parts = request.messages[0].content
    assert.deepEqual(parts.map(p => p.type), ['text', 'image'])
    assert.match(parts[0].text, /只看看伞面的颜色/)
    assert.doesNotMatch(JSON.stringify(request), /无关的上文|一把雨伞|iVBOR/)
    assert.equal(parts[1].attachment.attachmentId, 'sample-image')
    if (mode === '取消') {
      const tasks = h.kernel.shared.chatTasks.draw
      assert.equal(tasks.cancel({ chatKey: target, senderQq: MEMBER_QQ }, result.taskId).ok, false)
      assert.equal(tasks.cancel({ chatKey: target, senderQq: ADMIN_QQ }, result.taskId).ok, true)
    }
    if (mode === '重置') h.kernel.shared.cancelPendingReplies(target, { reset: true })
    if (mode === '撤权') h.kernel.plugins.find(p => p.id === 'imagegen').cfg.enabled = false
    if (mode === '取消' || mode === '重置') assert.equal(request.signal.aborted, true)
    h.result.resolve(mode === '越权提及' ? '[AT:某人]' : answer)
    await waitFor(() => !['成品已发，点评中', '成品已发，点评发送中'].includes(h.state()))
    assert.equal(h.kernel.workCounts().processing, 0)
    assert.equal(h.calls.length, 1)
    assert.equal(h.requests.length, 1)
    assert.equal(h.ctx._prompts.length, 1)
    assert.equal(h.sent.length, mode === '完成' ? 2 : 1)
    if (mode === '完成') {
      assert.equal(h.sent[1].target, target)
      assert.match(h.sent[1].wire, /\[CQ:reply,id=5001\].*蓝色伞面/)
    }
    if (mode === '点评未确认') {
      assert.equal(attempts, 1)
      assert.match(h.state(), /未确认/)
    }
  })
})

test('看成品的请求绑定原会话与已消费的发送者，跨群、无权请求和已解除绑定均不画图', async t => {
  const h = await fixture(t)
  h.release()
  assert.equal((await h.call({ ...draw, target: 'group:' + (GROUP_ID + 1) })).blocked, true)
  await assert.rejects(h.call({ ...draw, request_id: '999' }), /已读/)
  h.kernel.dsh.sessions.delete(target)
  assert.equal((await h.call(draw)).blocked, true)
  assert.equal(h.calls.length, 0)
  assert.equal(h.sent.length, 0)
})

test('成品点评独立显示默认值，面板拒绝越界，实例手填也不能突破上限', async t => {
  const h = await fixture(t)
  const fields = collectSchema(h.kernel, h.raw).controls.filter(c => c.group === '生图' && c.section === '成品点评')
  assert.deepEqual(Object.fromEntries(fields.map(c => [c.field, c.value])), {
    reviewEnabled: true, reviewMaxSide: 960, reviewTimeoutSec: 60, reviewMaxChars: 240, reviewMaxTokens: 512,
  })
  for (const field of fields.filter(c => c.type === 'int')) {
    assert.equal(field.parentKey, 'imagegen.reviewEnabled')
    assert.throws(() => writeValue(h.kernel, field.key, field.min - 1, h.raw))
    assert.throws(() => writeValue(h.kernel, field.key, field.max + 1, h.raw))
  }
  assert.deepEqual(reviewLimits({ reviewMaxSide: '错误', reviewTimeoutSec: 0, reviewMaxChars: 500, reviewMaxTokens: 99999 }),
    { maxSide: 960, timeoutMs: 5000, maxChars: 400, maxTokens: 2048 })
})

test('修改短评预算后即时生效，超长或中途关闭均保留已发的图', async t => {
  for (const mode of ['超长', '中途关闭']) await t.test(mode, async st => {
    const h = await fixture(st)
    async function change(values) {
      for (const [key, value] of Object.entries(values)) writeValue(h.kernel, 'imagegen.' + key, value, h.raw)
      fs.writeFileSync(h.configPath, JSON.stringify(h.raw))
      await h.kernel.reloadConfig()
    }
    await change({ reviewMaxTokens: 256, reviewMaxChars: 20 })
    assert.equal((await h.call({ ...draw, background: true })).accepted, true)
    h.end()
    h.release()
    const request = await waitFor(() => h.requests[0])
    assert.equal(request.maxTokens, 256)
    assert.match(request.system, /不超过20字/)
    if (mode === '中途关闭') {
      await change({ reviewEnabled: false })
      assert.equal(request.signal.aborted, true)
    }
    h.result.resolve(mode === '超长' ? '蓝'.repeat(21) : answer)
    await waitFor(() => !h.kernel.workCounts().processing)
    assert.equal(h.calls.length, 1)
    assert.deepEqual(h.sent.map(row => row.kind), ['media'])
  })
})

test('无法缩图时保留普通入站原图，成品看图请求不能改用超预算或未知尺寸的原图', async () => {
  const header = Buffer.from(png, 'base64').subarray(0, 24)
  header.writeUInt32BE(321, 16)
  assert.deepEqual(await shrinkImageForModel(header), header)
  assert.equal(await shrinkImageForModel(header, 320), null)
  assert.equal(await shrinkImageForModel(header.subarray(0, 4), 320), null)
})

test('后台点评仅接受单聊天的一次提交，过期后拒发晚到的结果', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sent = [], shared = {}
  const jobs = createMediaJobs({ shared, deliver: (...args) => sent.push(args) }, 'draw')
  const job = jobs.begin({ chatKey: target, senderQq: ADMIN_QQ, sessionId: 'session' }, target)
  job.sending()
  const pending = Promise.withResolvers()
  const { timeoutMs } = reviewLimits({ reviewTimeoutSec: 7 })
  const review = job.review(482, timeoutMs, () => pending.promise)
  await job.review(482, timeoutMs, () => '另一条')
  t.mock.timers.tick(6999)
  assert.equal(job.signal.aborted, false)
  t.mock.timers.tick(1)
  pending.resolve('超时的结果')
  await review
  assert.equal(job.signal.aborted, true)
  assert.match(shared.drawJobs()[0].state, /点评超时/)
  assert.equal(sent.length, 0)
})
