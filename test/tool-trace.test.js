import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bootKernel, emitRaw, privateEvent, ADMIN_QQ } from './helpers.mjs'
import { renderClientPage, findElement, textOfNode } from './client-fixture.mjs'

const send = 'mcp__qq__send_message'
const watch = 'mcp__qq__watch_read'
const names = [send, watch, 'web_search', 'mcp__qq__report_watched']
const secret = '不应回显的内容'

async function start(t, toolPolicy = {}, hasProjection = true, earlyUser = false, beforeInput, input = {}) {
  const { kernel, ctx, dispose, sent } = await bootKernel({ config: { toolPolicy, pacing: { merge: { enabled: false }, reply: { enabled: false } } } })
  t.after(dispose)
  if (beforeInput) await beforeInput(kernel)
  await emitRaw(kernel, { ...privateEvent({ text: secret }), ...input })
  const request = ctx._prompts[0]
  const header = { config: { provider: 'test', model: 'combo:兜底' }, tools: names.map(name => ({ name, description: secret })) }
  const session = { id: request.sessionId, ...(hasProjection ? { requestHeader: () => header } : {}) }
  const agent = { ctx: {}, session }
  const emit = (type, data, time) => ctx.emit('session/event', session, { type, data, time })
  const read = req => emit('user/message', { source: { rpcId: req.requestId } })
  const call = (name, callId, time) => emit('tool/call', { name, callId, arguments: secret }, time)
  const result = (name, callId, time, value, message = {}) => {
    ctx.emit('tools/result', { agent, name, callId, arguments: { text: secret } }, { isError: false, value })
    emit('tool/result', { message: { toolCallId: callId, isError: false, content: [{ type: 'text', text: secret }], ...message } }, time)
  }
  ctx._agentPresets.composedPreset = () => 'qq-chat'
  emit('turn/start', { turn: 1 })
  if (earlyUser) emit('user/message', { source: { kind: 'user' } })
  const hook = ctx._listeners.get('system-prompt/assemble')[0]
  await hook({}, { agent, scope: agent, toolStep: { agent, declarations: header.tools } }, async () => ({ sections: [] }))
  emit('step/start', { turn: 1, step: 1 })
  read(request)
  return { kernel, ctx, emit, read, call, result, agent, session, sent, snapshot: () => kernel.replyTrace.snapshot()[0].toolUse }
}

function replyDetails(status) {
  const view = renderClientPage({ tab: 'overview', schema: { controls: [] }, status })
  for (const title of ['最近回复诊断', '#' + status.recentReplies[0].id]) {
    const panel = findElement(view.tree, e => e.type === 'details' && textOfNode(e.props.children[0]).includes(title))
    panel.props.onToggle({ currentTarget: { open: true } })
    view.rerender()
  }
  return textOfNode(view.tree)
}

// 通过真实工具定义执行，分别模拟执行层及会话回执。旧宿主可能不返回收尾确认。
async function sendStep(h, step, final, opts = {}) {
  if (step > 1) h.emit('step/start', { turn: 1, step })
  const id = 'private-send-' + step
  const args = { target: 'private:' + ADMIN_QQ, text: secret, ...(final !== undefined && { final }), ...opts.args }
  const calls = [{ type: 'tool-call', name: send, id }]
  if (opts.parallel) calls.push({ type: 'tool-call', name: watch, id: 'parallel' })
  h.emit('assistant/message', { step, message: { content: calls } })
  h.emit('tool/call', { step, name: send, callId: id, arguments: JSON.stringify(opts.raw ?? args) }, 100 * step)
  let requested = 0
  const exec = { agent: h.agent, callId: id, name: send, arguments: args,
    concludeTurn() { requested++ }, ...opts.exec }
  const reply = await h.ctx.dispatchTool(send, args, exec)
  assert.equal(reply.ok, true)
  if (opts.beforeReceipt) await opts.beforeReceipt()
  h.ctx.emit('tools/result', exec, { isError: false, value: reply, concludesTurn: opts.confirm ?? !!requested })
  if (!opts.noReceipt) h.emit('tool/result', { step, message: {
    toolCallId: id, isError: false, ...opts.message,
  } }, 100 * step + 10)
  h.emit('step/end', { step })
  return requested
}

// 模型先选择自主观看档案。只注入已脱敏的工具结果，不下载视频或读取个人留档。
function watchStep(h, opts = {}) {
  const args = { frames: '0', query: secret, ...opts.args }
  const callId = 'watch-private'
  const item = { record_id: 'abc0def123456789', subtitleStatus: 'available', subtitle: { text: secret, truncated: false }, ...opts.item }
  const value = { ok: true, count: 1, items: [item], visualStatus: 'not_requested', ...opts.value }
  const call = { type: 'tool-call', id: callId, name: watch }
  if (opts.retry) h.emit('llm/retry', { step: 1 })
  h.emit('assistant/message', { step: 1, message: { content: [call] } })
  h.emit('tool/call', { step: 1, name: watch, callId, arguments: JSON.stringify(args) })
  if (!opts.noExecution) h.ctx.emit('tools/result', { agent: h.agent, callId, name: watch, arguments: args, ...opts.exec }, { isError: false, value })
  h.emit('tool/result', { step: 1, message: { toolCallId: callId, isError: false } })
  h.emit('step/end', { step: 1 })
}

test('私聊文字后戳一戳不虚增第二条发送或缺失回执，也不请求自动停轮', async t => {
  const h = await start(t, {}, true, false, undefined, { sub_type: 'friend', message_id: 710 })
  h.kernel.onebot.poke = async () => true
  watchStep(h)
  assert.equal(await sendStep(h, 2, false), 0)
  assert.equal(await sendStep(h, 3, undefined, { args: { text: '', poke: true, reply_to: 710 } }), 0)
  h.emit('turn/end', { reason: { kind: 'completed' } })
  const { privateObservationStats: stats } = await h.kernel.handleAdminRpc('status')
  assert.equal(stats.multi, 0)
  assert.equal(stats.incomplete, 0)
  assert.equal(h.sent.length, 1)
})

for (const [mode, choices, counts] of [
  ['答完后只写正文', [false, true], { more: 1, candidate: 1, text: 1 }],
  ['前两条明确继续', [false, false, true], { more: 1, candidate: 1, text: 1 }],
  ['首条早报完成再补发', [true, undefined], { done: 1, early: 1 }],
  ['两次省略', [undefined, undefined], { missing: 1 }],
  ['第二条早报完成还有第三条', [false, true, true], { more: 1, candidate: 1, action: 1, early: 1 }],
]) test('查询后多发只观察 · ' + mode, async t => {
  const h = await start(t)
  watchStep(h)
  for (const [i, choice] of choices.entries()) assert.equal(await sendStep(h, 2 + i, choice), 0)
  h.emit('step/start', { step: choices.length + 2 })
  h.emit('assistant/message', { message: { content: [{ type: 'text', text: secret }] } })
  h.emit('turn/end', { reason: { kind: 'completed' } })
  const { privateObservationStats: stats, privateSeriesStats, privateEndStats } = await h.kernel.handleAdminRpc('status')
  assert.deepEqual(Object.fromEntries(Object.entries(stats).filter(([, n]) => n)), { multi: 1, watch: 1, ...counts })
  assert.equal(privateEndStats.requested, 0)
  assert.equal(privateSeriesStats.sent, 0)
  const row = h.snapshot().privateObservation
  assert.equal(row.sends, choices.length)
  assert.equal(row.step, counts.candidate ? choices.indexOf(true) + 2 : undefined)
  assert.doesNotMatch(JSON.stringify([stats, row]), /watch-private|private-send-|private:|abc0def|不应回显的内容/)
})

for (const [mode, opts, sendOpts, field] of [
  ['重试', { retry: true }, {}, 'retry'],
  ['仅有感想', { item: { subtitleStatus: 'unavailable', subtitle: null } }, {}, 'noSubtitle'],
  ['截断', { item: { subtitle: { text: secret, truncated: true } } }],
  ['档案有警告', { value: { historyWarning: 'partial' } }],
  ['返回索引', { value: { count: 2 } }],
  ['聊天视频', { args: { message_id: '23' } }],
  ['嵌套', { exec: { parent: {} } }],
  ['缺失执行层回执', { noExecution: true }, {}, 'incomplete'],
  ['首发未填', {}, {}, 'missing'],
  ['发送参数被纠正', {}, { raw: { target: 'group:20001', final: false } }],
  ['并行发送', {}, { parallel: true }],
  ['发送回执缺失', {}, { noReceipt: true }, 'incomplete'],
]) test('查询或发送条件不足时不列候选 · ' + mode, async t => {
  const h = await start(t)
  watchStep(h, opts)
  assert.equal(await sendStep(h, 2, field === 'missing' ? undefined : false, sendOpts), 0)
  assert.equal(await sendStep(h, 3, true), 0)
  h.emit('turn/end', { reason: { kind: 'completed' } })
  const stats = h.kernel.replyTrace.toolTrace.observationSummary()
  assert.equal(stats.candidate, 0)
  assert.equal(stats.multi, Number(field !== 'incomplete'))
  if (field) assert.equal(stats[field], 1)
})

test('自动拆条按调用计数，拆条或实时插话都不能生成查询候选', async t => {
  const h = await start(t, {}, true, false, async kernel => {
    for (const [key, value] of [['splitEnabled', true], ['splitProbability', 100], ['splitMinLen', 6], ['splitDelayMs', 0]]) {
      assert.equal((await kernel.handleAdminRpc('set', { key: 'pacing.reply.style.' + key, value })).ok, true)
    }
  })
  watchStep(h)
  assert.equal(await sendStep(h, 2, false, { args: { text: '这句话先发。然后再发第二句。' } }), 0)
  assert.equal(h.sent.length, 2)
  assert.equal(await sendStep(h, 3, true), 0)
  await emitRaw(h.kernel, privateEvent({ messageId: 7703 }))
  h.read(h.ctx._prompts[1])
  assert.equal(await sendStep(h, 4, true), 0)
  h.emit('turn/end', { reason: { kind: 'completed' } })
  const stats = h.kernel.replyTrace.toolTrace.observationSummary()
  assert.equal(h.sent.length, 4)
  assert.equal(h.snapshot().privateObservation.sends, 3)
  assert.deepEqual([stats.multi, stats.split, stats.steered, stats.candidate, stats.earlyAfterInput], [1, 1, 1, 0, 1])
})

for (const earlier of [false, true]) {
  test('拟结束后按实际读到新输入的时刻区分动作 · ' + (earlier ? '先补发再插话' : '回执落账前插话'), async t => {
    const h = await start(t)
    watchStep(h)
    await sendStep(h, 2, false)
    const arrive = () => emitRaw(h.kernel, privateEvent({ messageId: 7701 }))
    assert.equal(await sendStep(h, 3, true, { beforeReceipt: earlier ? undefined : arrive }), 0)
    let step = 4
    if (earlier) {
      assert.equal(await sendStep(h, step++, true), 0)
      await arrive()
    }
    const input = h.ctx._prompts[1]
    assert.equal(input.mode, 'steer')
    h.emit('step/start', { step })
    h.read(input)
    h.call('web_search', 'query', 600)
    h.result('web_search', 'query', 610, { sources: [] })
    h.emit('step/end', { step })
    assert.equal(await sendStep(h, step + 1, true), 0)
    h.emit('turn/end', { reason: { kind: 'completed' } })
    const stats = h.kernel.replyTrace.toolTrace.observationSummary()
    assert.deepEqual([stats.multi, stats.steered, stats.candidate, stats.input, stats.action, stats.afterInput], [1, 1, 1, 1, Number(earlier), 1])
    assert.deepEqual([stats.early, stats.earlyAfterInput], [1, Number(!earlier)])
    assert.equal(h.snapshot().privateObservation.step, 3)
  })
}

for (const mode of ['回执后输入尚未消费', '运行时增量', '追加上下文', '取消', '轮中暂停']) {
  test('查询候选后续证据独立计数 · ' + mode, async t => {
    const h = await start(t)
    watchStep(h)
    await sendStep(h, 2, false)
    assert.equal(await sendStep(h, 3, true), 0)
    if (mode === '回执后输入尚未消费') await emitRaw(h.kernel, privateEvent({ messageId: 7702 }))
    if (mode === '轮中暂停') {
      for (const value of [false, true]) {
        const saved = await h.kernel.handleAdminRpc('set', { key: 'toolPolicy.privateObserve', value })
        assert.equal(saved.ok, true)
        if (!value) assert.equal(h.kernel.replyTrace.toolTrace.observationSummary(), undefined)
      }
    }
    h.emit('step/start', { step: 4 })
    if (mode === '运行时增量' || mode === '追加上下文') {
      h.emit('user/message', { source: { kind: mode === '运行时增量' ? 'runtime-context' : 'tool' } })
    }
    h.emit('assistant/message', { message: { content: [{ type: 'text', text: secret }] } })
    h.emit('turn/end', { reason: { kind: mode === '取消' ? 'aborted' : 'completed' } })
    const stats = h.kernel.replyTrace.toolTrace.observationSummary()
    assert.equal(stats.candidate, 1)
    assert.equal(stats.incomplete, Number(mode === '取消' || mode === '轮中暂停'))
    assert.equal(stats.input, Number(mode === '回执后输入尚未消费'))
    assert.equal(stats.text, Number(mode === '运行时增量'))
    assert.equal(stats.unknown, Number(mode === '追加上下文' || mode === '取消' || mode === '轮中暂停'))
  })
}

for (const mode of ['仍在门禁', '合批已取消', '被过滤']) {
  test('较早的私聊尚未进入宿主，后到消息照常提交并独立判断是否可观察 · ' + mode, async t => {
    const hold = Promise.withResolvers()
    let earlier
    const h = await start(t, {}, true, false, async kernel => {
      const message = privateEvent({ messageId: 5900 })
      if (mode === '合批已取消') {
        for (const [key, value] of [['enabled', true], ['privateWindowMs', 5000]]) {
          assert.equal((await kernel.handleAdminRpc('set', { key: 'pacing.merge.' + key, value })).ok, true)
        }
        await emitRaw(kernel, message)
        assert.equal(kernel.shared.cancelPendingReplies('private:' + ADMIN_QQ), 1)
        await kernel.handleAdminRpc('set', { key: 'pacing.merge.enabled', value: false })
        return
      }
      const entered = Promise.withResolvers()
      kernel.pipeline.use('pre-gate', async ev => {
        if (ev.messageId !== 5900) return
        entered.resolve()
        if (mode === '被过滤') ev.stopped = true
        else await hold.promise
      }, { order: -100 })
      earlier = emitRaw(kernel, message)
      await entered.promise
      if (mode === '被过滤') await earlier
    })
    assert.equal(h.ctx._prompts.length, 1)
    watchStep(h)
    assert.equal(await sendStep(h, 2, false), 0)
    assert.equal(await sendStep(h, 3, true), 0)
    hold.resolve()
    await earlier
    if (mode === '仍在门禁') {
      assert.equal(h.ctx._prompts[1].mode, 'steer')
      h.emit('step/start', { step: 4 })
      h.read(h.ctx._prompts[1])
    }
    h.emit('turn/end', { reason: { kind: 'completed' } })
    const stats = h.kernel.replyTrace.toolTrace.observationSummary()
    assert.equal(stats.multi, 1)
    assert.equal(stats.candidate, Number(mode !== '仍在门禁'))
  })
}

test('轮中关闭连续收尾时保留已合规的末次发送，后续不请求收尾', async t => {
  const h = await start(t)
  await sendStep(h, 1, false)
  await sendStep(h, 2, false)
  const saved = await h.kernel.handleAdminRpc('set', { key: 'toolPolicy.privateSeries', value: false })
  assert.equal(saved.ok, true)
  assert.equal(await sendStep(h, 3, true), 0)
  h.emit('turn/end', { reason: { kind: 'completed' } }, 330)
  const { privateSeriesStats } = await h.kernel.handleAdminRpc('status')
  assert.equal(privateSeriesStats.sent, 1)
  assert.equal(privateSeriesStats.requested, 0)
  const { seriesEnd } = h.snapshot()
  assert.equal(seriesEnd.step, 2)
  assert.equal(seriesEnd.after, 'tools')
})

for (const [label, choices, policy, expected] of [
  ['省略后答完', [undefined, true], {}, 1],
  ['明确继续再答完', [false, true], {}, 1],
  ['三条只计末次', [false, undefined, true], {}, 1],
  ['明细滚动不影响判断', [...Array(13).fill(false), true], {}, 1],
  ['省略不停轮', [false, undefined], {}, 0],
  ['仍要行动', [false, false], {}, 0],
  ['总开关关闭', [false, true], { privateFinal: false }, 0],
  ['子开关关闭', [undefined, true], { privateSeries: false }, 0],
  ['子开关不影响单发', [true], { privateSeries: false }, 1],
  ['观察关闭保留原收尾', [false, true], { privateObserve: false }, 1],
  ['诊断关闭仍可停轮', [false, true], { diagnostics: false }, 1],
]) test('普通私聊连续发送 · ' + label, async t => {
  const h = await start(t, policy)
  let requested = 0
  for (const [i, final] of choices.entries()) {
    assert.equal(requested, 0)
    requested += await sendStep(h, i + 1, final)
  }
  assert.equal(requested, expected)
  const last = choices.length
  const interim = h.snapshot()
  if (!requested) {
    h.emit('step/start', { step: last + 1 })
    h.emit('assistant/message', { message: { content: [{ type: 'text', text: secret }] } })
  }
  h.emit('turn/end', { reason: { kind: 'completed' } }, 100 * last + 15)
  h.emit('turn/end', { reason: { kind: 'completed' } }, 100 * last + 30)
  const status = await h.kernel.handleAdminRpc('status')
  const { privateEndStats: first, privateSeriesStats: series } = status
  if (Object.values(policy).includes(false)) {
    assert.equal(status.privateObservationStats, undefined)
    assert.equal(h.snapshot()?.privateObservation, undefined)
  } else assert.equal(status.privateObservationStats.multi, Number(last > 1))
  if (policy.diagnostics === false) {
    assert.equal(series, undefined)
    assert.equal(h.snapshot(), undefined)
    return
  }
  assert.equal(first.sent, 1)
  assert.equal(first.requested, Number(last === 1))
  assert.equal(first.confirmed, Number(last === 1))
  assert.equal(first.ended, Number(last === 1))
  assert.equal(series.sent, Number(last > 1 && policy.privateFinal !== false && policy.privateSeries !== false))
  if (last > 1 && policy.privateSeries === false) assert.equal(h.snapshot().seriesEnd.gate, 'series_off')
  if (!series.sent) return
  assert.equal(first.tools, 1)
  assert.equal(first[choices[0] === false ? 'more' : 'missing'], 1)
  assert.equal(interim.seriesEnd.after, undefined)
  const use = h.snapshot()
  assert.deepEqual(series, { sent: 1, done: expected, requested: expected, confirmed: expected, ended: expected, input: 0 })
  assert.equal(use.seriesEnd.step, last)
  assert.equal(use.seriesEnd.after, requested ? 'ended' : 'text')
  assert.equal(use.seriesEnd.ms, 5)
  assert.equal(use.privateEnd.after, 'tools')
  assert.doesNotMatch(JSON.stringify([use, series]), /private-send-|private:|不应回显的内容/)
  if (choices[0] === undefined && requested) {
    assert.match(replyDetails(status), /后续发送收尾.*符合条件 1 轮.*当步结束 1.*私聊首发.*final 未填.*后续发送收尾.*第 2 步.*final=true.*当步结束/)
  }
})

for (const mode of ['错配回执', '宿主失败', '无回执', '未知回执', '多工具', '嵌套', '带表情', '跨聊', '参数类型',
  '网页先输入', '网页后输入', 'QQ待处理', '中间查资料', '首条曾声明完成', '发送失败']) {
  test('异常前序不能靠之后的连续发送重新取得收尾资格 · ' + mode, async t => {
    const h = await start(t, {}, true, mode === '网页先输入')
    const opts = {
      错配回执: { message: { toolCallId: 'other' } }, 宿主失败: { message: { isError: true } },
      无回执: { noReceipt: true }, 未知回执: { message: { isError: undefined } }, 多工具: { parallel: true },
      嵌套: { exec: { parent: {} } }, 带表情: { args: { sticker: '开心' } }, 跨聊: { args: { target: 'group:20001' } },
      参数类型: { args: { final: 'true' } }, 首条曾声明完成: { args: { final: true }, confirm: false },
    }[mode] || {}
    if (mode === '参数类型') {
      await assert.rejects(sendStep(h, 1, false, opts), /final.*boolean/)
      h.emit('tool/result', { step: 1, message: { toolCallId: 'private-send-1', isError: true } })
    } else if (mode === '发送失败') {
      const original = h.kernel.onebot.sendMessage
      h.kernel.onebot.sendMessage = async () => null
      await assert.rejects(sendStep(h, 1, false), /确认|消息ID/)
      h.kernel.onebot.sendMessage = original
    } else assert.equal(await sendStep(h, 1, false, opts), Number(mode === '首条曾声明完成'))
    if (mode === '网页后输入') h.emit('user/message', { source: { kind: 'user' } })
    if (mode === 'QQ待处理') await emitRaw(h.kernel, privateEvent({ messageId: 8022, text: '补充' }))
    let step = 2
    if (mode === '中间查资料') {
      h.emit('step/start', { step })
      h.emit('assistant/message', { step, message: { content: [{ type: 'tool-call', name: watch, id: 'check' }] } })
      h.call(watch, 'check', 180)
      h.result(watch, 'check', 200, { items: [] })
      h.emit('step/end', { step: step++ })
    }
    assert.equal(await sendStep(h, step, false), 0)
    assert.equal(await sendStep(h, step + 1, true), 0)
    h.emit('turn/end', { reason: { kind: 'completed' } })
    assert.equal(h.kernel.replyTrace.toolTrace.seriesSummary().sent, 0)
  })
}

for (const mode of ['确认后插话', '无确认', '异常终止', '宿主拒绝', '仅运行时上下文']) {
  test('连续发送的宿主确认与实际停轮分开记录 · ' + mode, async t => {
    const h = await start(t)
    await sendStep(h, 1, false)
    const refused = mode === '宿主拒绝'
    const confirmed = !refused && mode !== '无确认'
    if (mode === '仅运行时上下文') h.emit('user/message', { source: { kind: 'runtime-context' } })
    await sendStep(h, 2, true, { confirm: confirmed,
      exec: refused ? { concludeTurn() { throw Error('unsupported') } } : {} })
    if (mode === '确认后插话') {
      await emitRaw(h.kernel, privateEvent({ messageId: 7002, text: '下一条' }))
      h.emit('step/start', { step: 3 })
      h.read(h.ctx._prompts.at(-1))
    }
    const error = mode === '异常终止'
    h.emit('turn/end', { reason: { kind: error ? 'error' : 'completed' } }, 300)
    const stats = h.kernel.replyTrace.toolTrace.seriesSummary()
    assert.equal(stats.sent, Number(!error))
    assert.equal(stats.requested, Number(!error && !refused))
    assert.equal(stats.confirmed, Number(!error && confirmed))
    assert.equal(stats.ended, Number(mode === '仅运行时上下文'))
    assert.equal(stats.input, Number(mode === '确认后插话'))
  })
}

test('最近回复按实际步骤和调用 ID 展示并行搜索、视频、失败及插话，不保存参数、内容和敏感标识', async t => {
  const { kernel, ctx, emit, read, call, result, snapshot } = await start(t)
  emit('assistant/message', { message: { source: { provider: 'test', model: 'combo:兜底' } } })
  call('web_search', 'secret-search', 100)
  call(watch, 'secret-watch', 110)
  const interim = snapshot()
  result(watch, 'secret-watch', 120, { items: [{ title: secret }], visualStatus: 'not_requested' })
  result('web_search', 'secret-search', 150, { sources: [] })
  assert.equal(interim.recent[0].calls[0].status, 'running')
  emit('step/end', { step: 1 })
  await emitRaw(kernel, privateEvent({ messageId: 6002, text: '补充一句' }))
  assert.equal(ctx._prompts[1].mode, 'steer')
  assert.equal(snapshot(), undefined)
  emit('step/start', { step: 2 })
  read(ctx._prompts[1])
  emit('llm/retry', { message: secret })
  const alarm = 'mcp__qq__set_alarm'
  emit('request/header', { header: { config: { provider: 'sk-secret', model: 'private:987654' }, tools: [{ name: watch }, { name: alarm }] } })
  call(watch, 'secret-two', 200)
  result(watch, 'secret-two', 222, { visualStatus: 'available' }, { content: [{ type: 'image', data: secret }] })
  call(alarm, 'secret-three', 225)
  result(alarm, 'secret-three', 240, { ok: false, code: 'alarm_scope_disabled', reason: secret })
  call('secret-attempt', 'secret-four', 260)
  emit('tool/result', { message: { toolCallId: 'secret-four', isError: true } }, 290)
  emit('turn/end', { reason: { kind: 'completed' } })
  const { recentReplies, replyDaily } = await kernel.handleAdminRpc('status')
  assert.deepEqual(recentReplies.map(r => r.toolUse.fromStep), [2, 1])
  const use = recentReplies[0].toolUse
  assert.equal(use.calls, 5)
  assert.equal(use.extra, 5)
  assert.equal(use.failed, 2)
  assert.equal(use.retries, 1)
  assert.equal(use.end, 'completed')
  assert.equal(replyDaily[0].tools, 0, '诊断不重复增加既有的 QQ 日计数')
  assert.deepEqual(use.recent.map(s => s.declared), [4, 2])
  assert.equal(use.recent[0].catalog, 3)
  assert.deepEqual(use.recent[0].calls.map(c => [c.status, c.ms]), [['empty', 50], ['ok', 10]])
  assert.equal(use.recent[1].calls[0].images, 1)
  assert.equal(use.recent[1].calls[1].status, 'restricted')
  assert.equal(use.recent[1].calls[2].undeclared, true)
  assert.doesNotMatch(JSON.stringify(use), /secret|987654|不应回显的内容/)
  assert.match(replyDetails({ recentReplies }), /本轮工具使用.*实际渠道未知.*combo:兜底.*声明 4.*目录 3.*web_search.*无匹配结果.*仅请求文字.*返回图片 1 张.*失败/)
})

test('诊断不回显地址、路径或凭据形态的模型与工具名', async t => {
  const { emit, call, snapshot } = await start(t)
  const names = ['private/secret', 'key-secret', 'name:token-secret', 'https://example.invalid/secret']
  emit('request/header', { header: { config: { provider: names[3], model: names[0] }, tools: names.map(name => ({ name })) } })
  for (const name of names) call(name, name, 10)
  assert.doesNotMatch(JSON.stringify(snapshot()), /secret/)
})

test('单步调用超过显示上限时，未展示的失败仍计入总数且回执不会错配', async t => {
  const { call, result, snapshot } = await start(t)
  for (let i = 0; i < 12; i++) call('web_search', 'parallel-' + i, 100)
  for (let i = 11; i >= 0; i--) result('web_search', 'parallel-' + i, 200, { ok: i < 10 })
  const trace = snapshot()
  assert.equal(trace.calls, 12)
  assert.equal(trace.failed, 2)
  assert.equal(trace.recent[0].calls.length, 10)
  assert.ok(trace.recent[0].calls.every(item => item.status === 'ok'))
})

test('旧宿主无投影、缺失回执和超长回合只留下有限明细，不猜声明或结果，不接收其他会话的记录', async t => {
  const { ctx, emit, call, snapshot } = await start(t, {}, false)
  assert.equal(snapshot().recent[0].declared, undefined)
  emit('request/header', { header: { tools: [] } })
  ctx.emit('session/event', { id: 'other' }, { type: 'tool/call', data: { name: send, callId: 'other' } })
  for (let step = 2; step <= 40; step++) {
    emit('step/start', { step })
    call(send, 'id-' + step, 100)
    emit('step/end', { step })
  }
  emit('turn/end', { reason: { kind: 'aborted' } })
  const use = snapshot()
  assert.equal(use.steps, 40)
  assert.equal(use.calls, 39)
  assert.equal(use.extra, 0)
  assert.ok(use.recent.length < use.steps)
  assert.equal(use.recent.at(-1).n, 40)
  assert.equal(use.recent.at(-1).declared, 0)
  assert.equal(use.recent.at(-1).calls[0].status, 'unknown')
  assert.equal(use.end, 'aborted')
})

for (const [mode, privateFinal, diagnostics, confirms] of [
  ['已获宿主确认', true, true, true], ['旧宿主缺确认字段', true, true, false],
  ['关闭提前收尾', false, true, false], ['关闭诊断', true, false, true],
]) test('私聊单次发送 · ' + mode, async t => {
  const { kernel, ctx, emit, call, agent, snapshot } = await start(t, { privateFinal, diagnostics })
  let ended = false
  emit('assistant/message', { message: { content: [{ type: 'tool-call', name: send, id: 'send' }] } })
  call(send, 'send', 1)
  const exec = { agent, callId: 'send', name: send, arguments: { text: '完成', target: 'private:' + ADMIN_QQ, final: true },
    concludeTurn() { ended = true } }
  const reply = await ctx.dispatchTool(send, exec.arguments, exec)
  assert.equal(ended, privateFinal)
  assert.equal(reply.ok, true)
  ctx.emit('tools/result', exec, { isError: false, value: reply, ...(confirms && { concludesTurn: true }) })
  emit('tool/result', { message: { toolCallId: 'send', isError: false } }, 3)
  emit('turn/end', { reason: { kind: 'completed' } }, 5)
  assert.equal(kernel.replyTrace.snapshot()[0].outcome, 'sent')
  const stats = kernel.replyTrace.toolTrace.summary()
  if (!diagnostics) {
    assert.equal(snapshot(), undefined)
    assert.equal(stats, undefined)
  }
  else {
    assert.equal(stats.sent, 1)
    assert.equal(stats.eligible, Number(privateFinal))
    assert.equal(stats.requested, Number(privateFinal))
    assert.equal(stats.confirmed, Number(confirms))
    assert.equal(stats.ended, Number(confirms))
    assert.equal(snapshot().privateEnd.gate, privateFinal ? 'eligible' : 'disabled')
    assert.equal(snapshot().recent[0].calls[0].declaredEnd, true)
    assert.equal(snapshot().recent[0].calls[0].delivery, 'confirmed')
    assert.equal(!!snapshot().requestedEnd, privateFinal)
    assert.equal(snapshot().concludedAt, confirms ? 1 : undefined)
    assert.equal(snapshot().extra, 0)
  }
})

for (const [choice, after] of [
  ['missing', 'text'], ['more', 'tools'], ['done', 'input'], ['more', 'input'], ['done', 'error'], ['done', 'failed'],
]) test('私聊首发按轮累计 · ' + choice + ' → ' + after, async t => {
  const { kernel, ctx, emit, call, result, read, agent, snapshot } = await start(t)
  const args = { target: 'private:' + ADMIN_QQ, text: secret }
  if (choice !== 'missing') args.final = choice === 'done'
  let requested = 0
  const exec = { agent, callId: 'first', name: send, arguments: args, concludeTurn() { requested++ } }
  emit('assistant/message', { message: { content: [{ type: 'tool-call', name: send, id: exec.callId }] } })
  call(send, exec.callId, 100)
  const reply = await ctx.dispatchTool(send, args, exec)
  assert.equal(requested, Number(choice === 'done'))
  ctx.emit('tools/result', exec, { isError: false, value: reply, concludesTurn: !!requested })
  emit('tool/result', { message: { toolCallId: exec.callId, isError: after === 'failed' } }, 110)
  const interim = snapshot()
  assert.equal(kernel.replyTrace.toolTrace.summary().sent, 0)
  emit('step/start', { turn: 1, step: 2 })
  if (after === 'input') {
    if (choice === 'done') {
      await emitRaw(kernel, privateEvent({ messageId: 6099, text: secret }))
      read(ctx._prompts[1])
    } else emit('user/message', { source: { kind: 'user' } })
  }
  if (after === 'text') emit('user/message', { source: { kind: 'runtime-context' } })
  if (after === 'tools') {
    call(send, 'second', 130)
    const next = await ctx.dispatchTool(send, args, { ...exec, callId: 'second' })
    result(send, 'second', 140, next)
  }
  emit('assistant/message', { message: { content: [{ type: 'text', text: secret }] } })
  emit('turn/end', { reason: { kind: after === 'error' ? 'error' : 'completed' } }, 310)
  const { recentReplies, privateEndStats: stats } = await kernel.handleAdminRpc('status')
  assert.equal(interim.privateEnd?.after, undefined)
  if (after === 'error' || after === 'failed') return assert.equal(stats.sent, 0)
  assert.equal(stats.sent, 1)
  assert.equal(stats.eligible, 1)
  assert.equal(stats[choice], 1)
  assert.equal(stats[after], 1)
  assert.equal(stats.ended, 0)
  assert.equal(stats.confirmed, requested)
  assert.equal(stats.textMs, after === 'text' ? 200 : 0)
  assert.equal(stats.timed, Number(after === 'text'))
  assert.deepEqual(snapshot().privateEnd, { step: 1, choice, gate: 'eligible', after, ms: 200 })
  assert.doesNotMatch(JSON.stringify([stats, snapshot()]), /不应回显的内容|private:|first|second/)
  if (after === 'text') {
    const view = renderClientPage({ tab: 'overview', schema: { controls: [] }, status: { recentReplies, privateEndStats: stats } })
    const block = findElement(view.tree, e => e.type === 'details' && textOfNode(e.props.children[0]).includes('最近回复诊断'))
    block.props.onToggle({ currentTarget: { open: true } })
    view.rerender()
    assert.match(textOfNode(view.tree), /符合提前收尾条件 1 轮.*final 未填 1.*仅生成正文 1.*平均 200 ms/)
  }
})
