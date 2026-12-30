import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bootKernel, emitRaw, privateEvent, ADMIN_QQ } from './helpers.mjs'
import { renderClientPage, findElement, textOfNode } from './client-fixture.mjs'

const send = 'mcp__qq__send_message'
const watch = 'mcp__qq__watch_read'
const names = [send, watch, 'web_search', 'mcp__qq__report_watched']
const secret = '不应回显的内容'

async function start(t, toolPolicy = {}, hasProjection = true) {
  const { kernel, ctx, dispose } = await bootKernel({ config: { toolPolicy, pacing: { merge: { enabled: false }, reply: { enabled: false } } } })
  t.after(dispose)
  await emitRaw(kernel, privateEvent({ text: secret }))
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
  const hook = ctx._listeners.get('system-prompt/assemble')[0]
  await hook({}, { agent, scope: agent, toolStep: { agent, declarations: header.tools } }, async () => ({ sections: [] }))
  emit('step/start', { turn: 1, step: 1 })
  read(request)
  return { kernel, ctx, emit, read, call, result, agent, session, snapshot: () => kernel.replyTrace.snapshot()[0].toolUse }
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
  const view = renderClientPage({ tab: 'overview', schema: { controls: [] }, status: { recentReplies } })
  for (const label of ['最近回复诊断', '#' + recentReplies[0].id]) {
    const block = findElement(view.tree, e => e.type === 'details' && textOfNode(e.props.children[0]).includes(label))
    block.props.onToggle({ currentTarget: { open: true } })
    view.rerender()
  }
  assert.match(textOfNode(view.tree), /本轮工具使用.*实际渠道未知.*combo:兜底.*声明 4.*目录 3.*web_search.*无匹配结果.*仅请求文字.*返回图片 1 张.*失败/)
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
