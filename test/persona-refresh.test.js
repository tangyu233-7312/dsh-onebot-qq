import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createPersonaRefresh } from '../plugins/persona-version/refresh.js'
import { bootKernel, emitRaw, privateEvent, tmpDir, waitFor } from './helpers.mjs'

test('人设重读：按会话独立计真实送达轮次，读取正文解除门禁', () => {
  let name = '鱼20261207'
  const refresh = createPersonaRefresh({ currentName: () => name, interval: () => 2,
    prompt: (_id, { turns }) => 'read:' + turns })
  const ev = () => ({ stopped: false, _scratch: {}, hint: [] })
  refresh.prepareSession('session-a', ev())
  refresh.prepareSession('session-b', ev())
  assert.equal(refresh.required('session-a'), true, '新会话第一次回复前要求读正文')
  refresh.markRead('session-a', name)
  assert.equal(refresh.required('session-a'), false)
  assert.equal(refresh.required('session-b'), true, '另一个会话的门禁独立')

  const deliver = sessionId => refresh.onDelivered({
    target: 'private:10001', conversationReply: true,
    turnCtx: { sessionId, chatKey: 'private:10001' },
  })
  deliver('session-a')
  assert.equal(refresh.required('session-a'), false, '第一轮已成功送达')
  const splitTurn = { sessionId: 'session-a', chatKey: 'private:10001' }
  refresh.onDelivered({ target: 'private:10001', conversationReply: true, turnCtx: splitTurn })
  refresh.onDelivered({ target: 'private:10001', conversationReply: true, turnCtx: splitTurn })
  assert.equal(refresh.required('session-a'), true, '拆条是同一 turn，只计一轮；达到两轮后要求重读')
  const next = ev()
  refresh.prepareSession('session-a', next)
  assert.deepEqual(next.hint, ['read:2'])
  refresh.markRead('session-a', name)
  assert.equal(refresh.required('session-a'), false)

  name = '鱼20261208'
  assert.equal(refresh.required('session-a'), true, '切换到新人格版本后要求重读')
})

test('内核：周期人设读取提醒只门控工具，成功读取后普通工具可继续', async t => {
  const dir = tmpDir('persona-refresh')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const personas = path.join(dir, 'personas')
  fs.mkdirSync(personas, { recursive: true })
  fs.writeFileSync(path.join(personas, 'fixture.md'), '# Fixture\n完整的合成角色正文')
  const env = await bootKernel({ dataDir: dir, simulatePersonaRead: false, config: {
    pluginConfig: {
      'persona-voice': { activePersona: 'fixture', personaDir: personas },
      'persona-version': { personaRefreshEveryTurns: 15 },
    },
    pacing: { merge: { enabled: false }, reply: { enabled: false } },
  } })
  t.after(() => env.dispose())

  await emitRaw(env.kernel, privateEvent({ text: '测试新会话', messageId: 91001 }))
  const prompt = await waitFor(() => env.ctx._prompts[0], { label: '人设重读提示' })
  assert.match(JSON.stringify(prompt), /read_persona/)
  const sessionId = env.kernel.dsh.sessionOf('private:10001')
  env.ctx.emit('session/event', { id: sessionId }, {
    type: 'user/message', data: { source: { rpcId: prompt.requestId } },
  })
  const exec = { agent: { session: { id: sessionId } } }
  await assert.rejects(env.ctx.dispatchTool('mcp__qq__get_current_time', {}, exec), /先调用 read_persona/)
  const read = await env.ctx.dispatchTool('mcp__qq__read_persona', { which: 'md' }, exec)
  assert.match(read.text, /完整的合成角色正文/)
  assert.equal((await env.ctx.dispatchTool('mcp__qq__get_current_time', {}, exec)).ok, true)
  assert.equal(env.sent.length, 0, '回归测试不向 QQ 发送消息')
  const schema = env.kernel.adminSchema()
  const control = schema.controls.find(c => c.key === 'persona-version.personaRefreshEveryTurns')
  assert.equal(control.group, '人设与语气')
  assert.equal(control.section, '人设版本')
  assert.equal(control.value, 15)
  assert.ok(!schema.groups.some(g => g.name === '统一自我'))
})

test('私聊主动轮：旧全账号额度状态不会挡住冷场唤醒或产生辅助判断', async t => {
  const dir = tmpDir('private-proactive-independent')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true })
  const oldFile = path.join(dir, 'state/self-continuity-v2.json')
  const oldState = JSON.stringify({ proactive: Array(4).fill(Date.now()) })
  fs.writeFileSync(oldFile, oldState)
  const env = await bootKernel({ dataDir: dir, config: {
    pacing: { reply: { enabled: false } },
  } })
  t.after(() => env.dispose())
  const key = 'private:10001'
  env.kernel.state.get(key).lastInboundAt = Date.now() - 41 * 60000
  env.kernel.pacing.apply({ reply: { enabled: true, quietEnabled: false, silenceEnabled: false,
    privateEnabled: true, privateQqs: ['10001'], privateFriendsOnly: true, privateColdSilenceMs: 40 * 60000 } })
  env.kernel.pacing.tickNow()
  await waitFor(() => env.ctx._prompts.length === 1, { label: '私聊主动模型输入' })
  assert.match(JSON.stringify(env.ctx._prompts[0]), /主动开口轮/)
  assert.doesNotMatch(JSON.stringify(env.ctx._prompts[0]), /相处资料|localEpisodes|当前人格核心/)
  assert.equal(fs.readFileSync(oldFile, 'utf8'), oldState, '旧统一自我状态不再读取或续写')
  assert.ok(!env.kernel.plugins.some(p => p.id === 'self-continuity'))
  assert.equal(env.sent.length, 0)
})
