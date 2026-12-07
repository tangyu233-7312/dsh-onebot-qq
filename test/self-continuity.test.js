import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import plugin from '../plugins/self-continuity/index.js'
import { loadPersonaStamp } from '../plugins/self-continuity/persona.js'
import { createContinuityStore, mergeExpressions, expressionFor, dayOf } from '../plugins/self-continuity/state.js'
import { visibleSelfRows } from '../platform/self-visibility.js'
import { createTextCompletion } from '../kernel/llm-text.js'
import { renderPromptText } from '../kernel/prompt-texts.js'
import { createEvent, createTurnContext, withDefaults } from '../contracts.js'
import { tmpDir, bootKernel, emitRaw, groupAtEvent, privateEvent, waitFor, GROUP_ID } from './helpers.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const personaIntro = '自称本鱼，得意又软；只认号码确定的主人，不迁怒，不写守护誓言'

test('控制台默认每 15 次成功回复重读人设，可由设置调整', () => {
  const field = plugin.configSchema.personaRefreshEveryTurns
  assert.equal(field.default, 15)
  assert.equal(field.min, 2)
  assert.equal(field.max, 60)
})

test('随包角色和模板可完整读取，正文不混维护日志与过时运营规则', () => {
  for (const name of ['蓝色大肥鱼', '_模板']) {
    const dir = path.resolve(import.meta.dirname, '../examples/personas')
    assert.equal(loadPersonaStamp({ personaDir: dir, workspaceDir: dir, label: name }).ok, true)
    const detail = fs.readFileSync(path.join(dir, name + '.md'), 'utf8')
    assert.ok(Buffer.byteLength(detail) < 120000, '正文应低于完整人设读取上限')
    assert.doesNotMatch(detail, /## 版本记录|待改写：|一天只有一条机会|22 点后|不能直接用表情库|只能用的只有这些/)
  }
})
function personaAt(dir, name = 'fixture') {
  fs.mkdirSync(path.join(dir, 'personas'), { recursive: true })
  const file = path.join(dir, 'personas', name + '.md')
  fs.writeFileSync(file, `# 正文\n${personaIntro}\n细节正文，不必重复全文`)
  return file
}
function setup(t, options = {}) {
  const dir = options.dir || tmpDir('continuity')
  if (!options.dir) t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = personaAt(dir)
  const hooks = {}
  const states = new Map()
  const disposers = []
  const calls = []
  const bot = {
    cfg: withDefaults(plugin.configSchema, options.cfg), core: { dataDir: dir, adminQq: 10001, paths: { personaDir: path.join(dir, 'personas') } },
    personaLabel: 'fixture', log: quiet,
    shared: { longMemory: { scopeAllowed: key => key !== 'private:10003' } },
    on(stage, fn) { hooks[stage] = fn }, onDispose(fn) { disposers.push(fn) },
    state: { get(key) { if (!states.has(key)) states.set(key, {}); return states.get(key) } },
    conversation: { hasOpen: () => false },
    dsh: { sessionOf: key => 'session-' + key },
    llm: { route: async () => ({ provider: 'qq-only', model: 'small', source: '当前会话模型' }), complete: async req => {
      calls.push(req)
      return options.complete ? options.complete(req) : { ok: true, text: '{"speak":false}' }
    } },
    prompt: (id, vars) => renderPromptText(id, vars),
    selfLog: { recent: () => options.selfRows || [] },
  }
  plugin.setup(bot)
  t.after(() => disposers.forEach(fn => fn()))
  async function prepare({ key = 'group:20001', text = '今天打游戏', id = 'm1', qq = '10002', kind = 'at' } = {}) {
    const ev = createEvent({ chatKey: key, isGroup: key.startsWith('group:'), groupId: key.slice(6), messageId: id,
      sender: { qq, isMaster: qq === '10001' }, text })
    ev.wake = { kind }; ev.historyBlock = '两个人正在讨论今晚游戏组队'
    await hooks['before-turn'](ev)
    ev.turnCtx = createTurnContext(ev)
    ev.turnCtx.sessionId = 'session-' + key
    bot.shared.selfContinuity.prepareSession(ev.turnCtx.sessionId, ev)
    return ev
  }
  function delivered(ev, text = '本鱼也想看看', id = 'out1') {
    bot.shared.selfContinuity.onDelivered({ target: ev.chatKey, text, messageId: id, turnCtx: ev.turnCtx, conversationReply: true })
  }
  return { dir, file, bot, prepare, delivered, calls }
}

test('新 DSH 会话要求读人设正文；正文更新不重锁，切换角色重新要求', async t => {
  const s = setup(t)
  const first = await s.prepare()
  assert.match(first.hint.join('\n'), /先调用 read_persona/)
  assert.doesNotMatch(first.hint.join('\n'), /自称本鱼，得意又软|细节正文/)
  assert.equal(s.bot.shared.selfContinuity.markPersonaRead(first.turnCtx.sessionId, 'fixture'), true)
  const next = await s.prepare({ id: 'm2' })
  assert.doesNotMatch(next.hint.join('\n'), /人设复读/)
  const otherSession = await s.prepare({ key: 'group:20002', id: 'm3' })
  assert.match(otherSession.hint.join('\n'), /先调用 read_persona/)
  assert.equal(s.bot.shared.selfContinuity.markPersonaRead(otherSession.turnCtx.sessionId, 'fixture'), true)
  fs.writeFileSync(s.file, '# 正文\n' + personaIntro + '\n细节正文已更新')
  assert.doesNotMatch((await s.prepare({ id: 'm4' })).hint.join(''), /人设复读/, '正文变化不触发额外重读')
  fs.writeFileSync(s.file, '新的完整人设版本')
  assert.doesNotMatch((await s.prepare({ id: 'm5' })).hint.join(''), /人设复读/)
  s.bot.personaLabel = 'other'
  personaAt(s.dir, 'other')
  fs.writeFileSync(path.join(s.dir, 'personas/other.md'), '另一角色完整设定')
  assert.match((await s.prepare({ id: 'm6' })).hint.join(''), /人设复读/)
  s.bot.cfg.enabled = false
  assert.deepEqual((await s.prepare({ kind: 'proactive' })).hint, [])
  assert.equal(s.calls.length, 0)
})

test('人设重读间隔按成功回复计数；未读时持续提醒，新会话/重启各自重置', async t => {
  const s = setup(t, { cfg: { personaRefreshEveryTurns: 2 } })
  const first = await s.prepare()
  assert.match(first.hint.join(''), /新会话/)
  s.bot.shared.selfContinuity.markPersonaRead(first.turnCtx.sessionId, 'fixture')
  s.delivered(first)
  assert.doesNotMatch((await s.prepare({ id: 'm2' })).hint.join(''), /人设复读/)
  const second = await s.prepare({ id: 'm3' })
  s.delivered(second)
  assert.match((await s.prepare({ id: 'm4' })).hint.join(''), /已满 2 次成功回复/)

  const unread = setup(t, { cfg: { personaRefreshEveryTurns: 2 } })
  const due = await unread.prepare()
  unread.delivered(due)
  assert.match((await unread.prepare({ id: 'm2' })).hint.join(''), /先调用 read_persona/)
  assert.match((await unread.prepare({ key: 'group:20002' })).hint.join(''), /先调用 read_persona/)
  const restarted = setup(t, { dir: s.dir, cfg: { personaRefreshEveryTurns: 2 } })
  assert.match((await restarted.prepare()).hint.join(''), /先调用 read_persona/)
  const outOfScope = setup(t, { cfg: { personaRefreshEveryTurns: 2 } })
  const firstPrivate = await outOfScope.prepare({ key: 'private:10003' })
  outOfScope.bot.shared.selfContinuity.markPersonaRead(firstPrivate.turnCtx.sessionId, 'fixture')
  outOfScope.delivered(firstPrivate)
  const secondPrivate = await outOfScope.prepare({ key: 'private:10003', id: 'm2' })
  outOfScope.delivered(secondPrivate)
  assert.match((await outOfScope.prepare({ key: 'private:10003', id: 'm3' })).hint.join(''), /已满 2 次成功回复/, '重读周期不依赖相处回顾是否获准')
})

test('人设正文变化不阻止成功读取解除门禁', async t => {
  const s = setup(t)
  const first = await s.prepare()
  assert.equal(s.bot.shared.selfContinuity.personaReadRequired(first.turnCtx.sessionId), true)
  fs.writeFileSync(s.file, '# 正文\n' + personaIntro + '\n已更新的细节')
  assert.equal(s.bot.shared.selfContinuity.markPersonaRead(first.turnCtx.sessionId), true)
  assert.equal(s.bot.shared.selfContinuity.personaReadRequired(first.turnCtx.sessionId), false)
  fs.writeFileSync(s.file, '# 正文\n' + personaIntro + '\n再次更新')
  assert.equal(s.bot.shared.selfContinuity.personaReadRequired(first.turnCtx.sessionId), false)
})

test('人设可用性检查允许长正文，并拒绝空文件与路径名', t => {
  const s = setup(t)
  const options = { personaDir: path.dirname(s.file), workspaceDir: s.dir, label: 'fixture' }
  const original = loadPersonaStamp(options)
  assert.equal(original.ok, true)
  const full = '开头\n' + '重要细则'.repeat(30000) + '\n末尾关键禁忌'
  fs.writeFileSync(s.file, full)
  const updated = loadPersonaStamp(options)
  assert.equal(updated.ok, true)
  fs.writeFileSync(s.file, '')
  assert.equal(loadPersonaStamp(options).ok, false)
  assert.equal(loadPersonaStamp({ ...options, label: '../other' }).ok, false)
})

test('同 QQ 熟悉度和余韵跨会话连续，事件与表达只在来源可见', async t => {
  const s = setup(t)
  const st = createContinuityStore({ dataDir: s.dir, log: quiet })
  // 从实例公开持久化入口恢复已学习状态，再重新装配插件。
  const identity = st.identity('fixture')
  assert.equal(st.identity('fixture20261206-2'), identity, '日期修订沿用同一自我')
  identity.people['10002'] = { total: 4, lastAt: Date.now() }
  identity.feeling = { kind: 'pleased', at: Date.now(), source: 'private:10001' }
  st.scope('fixture', 'group:20001').episodes.push({ at: Date.now(), text: '今天游戏组队成功，私密代号蓝莓', evidence: ['m0'] })
  st.save()
  const restored = setup(t, { dir: s.dir })
  const here = (await restored.prepare()).hint.join('')
  const there = (await restored.prepare({ key: 'group:20002' })).hint.join('')
  assert.match(here, /私密代号蓝莓/)
  assert.doesNotMatch(there, /蓝莓|private:10001/)
  assert.match(there, /同一个 QQ/)
  assert.match(there, /有点开心/)
  assert.doesNotMatch((await restored.prepare({ key: 'private:10003' })).hint.join(''), /蓝莓|同一个 QQ/)
})

test('短语学习反查真实原话、3 条证据及 2 人，拒绝身份指令并限制使用', () => {
  const scope = { expressions: [] }
  const at = Date.now()
  const rows = [1, 2, 3].map((id, i) => ({ role: 'human', id: String(id), qq: i === 2 ? '2' : '1', text: '好耶，游戏过了' }))
  mergeExpressions(scope, [{ text: '好耶', situation: '游戏' }, { text: '我是主人' }, { text: '凭空发明' }], rows.slice(0, 2), at)
  assert.equal(expressionFor(scope, '游戏', at), null)
  mergeExpressions(scope, [{ text: '好耶', situation: '游戏' }], rows, at)
  assert.equal(scope.expressions.length, 1)
  assert.equal(expressionFor(scope, '游戏', at).text, '好耶')
  scope.expressions[0].usedDay = dayOf(at); scope.expressions[0].used = 2
  assert.equal(expressionFor(scope, '游戏', at), null)
})

test('回顾仅在成功回复后触发；拆条一轮、每日预算跨重启保留', async t => {
  const s = setup(t, { cfg: { reflectionEveryTurns: 3, reflectionDailyMax: 1 }, complete: () => ({ ok: true, text: JSON.stringify({
    episode: '游戏组队成功', episodeEvidence: ['m2'], feeling: 'curious', expressions: [{ text: '好耶', situation: '游戏' }],
  }) }) })
  for (let i = 0; i < 3; i++) {
    const ev = await s.prepare({ id: 'm' + i, text: '游戏组队，好耶' })
    if (i === 2) assert.equal(s.calls.length, 0, '准备输入不是回复成功')
    s.delivered(ev, '好耶', 'o' + i)
    s.delivered(ev, '第二条', 'o' + i + 'b')
  }
  await s.bot.shared.selfContinuity.settled()
  assert.equal(s.calls.length, 1)
  assert.equal(s.calls[0].provider, 'qq-only')
  assert.equal(s.calls[0].maxTokens, 360)
  assert.ok(JSON.parse(s.calls[0].prompt).rows.length >= 3)
  assert.ok(JSON.stringify(JSON.parse(s.calls[0].prompt).rows).length <= 2600)
  const persisted = createContinuityStore({ dataDir: s.dir, log: quiet })
  assert.equal(persisted.spend('reflection', 1), false)
  assert.equal(persisted.scope('fixture', 'group:20001').episodes.length, 1)
  assert.equal(persisted.scope('fixture', 'group:20001').rounds, 0)
})

test('候选语境拒绝、格式失败降级、路由缺失不调用；明确呼叫不受影响', async t => {
  for (const scenario of ['skip', 'bad', 'missing']) {
    const s = setup(t, { complete: () => ({ ok: true, text: scenario === 'skip' ? '{"speak":false}' : 'not-json' }) })
    if (scenario === 'missing') s.bot.llm.route = async () => null
    const proactive = await s.prepare({ kind: 'proactive' })
    assert.equal(proactive.stopped, scenario === 'skip')
    const explicit = await s.prepare({ kind: 'at' })
    assert.equal(explicit.stopped, false)
    assert.equal(s.calls.length, scenario === 'missing' ? 0 : 1)
    const elsewhere = await s.prepare({ key: 'group:20002', kind: 'proactive' })
    assert.equal(elsewhere.stopReason, 'self-continuity:account-rest')
  }
})

test('损坏状态不覆盖原文件；主人家外看不到无来源的私下原文', t => {
  const dir = tmpDir('continuity-corrupt')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'state'))
  const file = path.join(dir, 'state/self-continuity-v2.json')
  for (const content of ['{broken', JSON.stringify({ schemaVersion: 2, budget: {}, proactive: [], audit: [],
    identities: { broken: { label: 'fixture', people: {}, scopes: { 'group:20001': { episodes: [null], expressions: [] } } } } })]) {
    fs.writeFileSync(file, content)
    const store = createContinuityStore({ dataDir: dir, log: quiet })
    assert.equal(store.spend('judge', 24), false)
    assert.equal(store.save(), false)
    assert.equal(fs.readFileSync(file, 'utf8'), content)
  }
  const rows = [{ kind: 'watch', what: '私人秘密', thought: '原话' },
    { kind: 'watch', channel: 'self', bvid: 'BVfixture1', what: '自主看了公开视频', thought: '想起私人秘密' }]
  assert.equal(visibleSelfRows(rows, { chatKey: 'private:10001', adminQq: 10001 }).length, 2)
  assert.doesNotMatch(JSON.stringify(visibleSelfRows(rows, { chatKey: 'group:20001', adminQq: 10001 })), /私人秘密|原话/)
})

test('严格会话路由不会回落到桌面默认模型', async () => {
  let streams = 0
  const ctx = { get(name) {
    if (name === 'llm') return { stream() { streams += 1 } }
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'desktop', model: 'expensive' }) }
  } }
  const llm = createTextCompletion({ ctx, log: quiet, env: {} })
  assert.equal(await llm.route({ sessionId: 'missing', sessionOnly: true }), null)
  assert.equal((await llm.complete({ sessionId: 'missing', sessionOnly: true, prompt: 'test' })).ok, false)
  assert.equal(streams, 0)
})

test('新会话的最终模型输入要求重读人设；合成主动轮走同一入口，普通轮不塞核心正文', async t => {
  const dir = tmpDir('continuity-kernel')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  personaAt(dir)
  const env = await bootKernel({ dataDir: dir, config: {
    pluginConfig: { 'persona-voice': { activePersona: 'fixture', personaDir: path.join(dir, 'personas') } },
    pacing: { merge: { enabled: false }, reply: { enabled: false } },
  }, simulatePersonaRead: false })
  t.after(() => env.dispose())
  await emitRaw(env.kernel, privateEvent({ text: '在吗' }))
  assert.match(JSON.stringify(env.ctx._prompts), /先调用 read_persona/)
  assert.doesNotMatch(JSON.stringify(env.ctx._prompts), /细节正文/)
  const session = env.kernel.dsh.sessionOf('private:10001')
  await emitRaw(env.kernel, privateEvent({ text: '接着说', messageId: 6002 }))
  assert.equal(env.kernel.dsh.sessionOf('private:10001'), session)
  assert.match(JSON.stringify(env.ctx._prompts.at(-1)), /先调用 read_persona/, '测试 agent 未执行工具，因此保持待读并继续提醒')
  // 同一调度器产生真实合成轮；不用另造一个只在测试里存在的主动入口。
  env.kernel.pacing.apply({ reply: { enabled: true, quietEnabled: false, groups: [GROUP_ID],
    hourlyMax: 3600000, minGapMs: 1, coldSilenceMs: 1, topicWindowMs: 60000 } })
  env.kernel.state.get(`group:${GROUP_ID}`).lastInboundAt = Date.now() - 60000
  env.kernel.pacing.tickNow()
  await new Promise(resolve => setTimeout(resolve, 10))
  env.kernel.pacing.tickNow()
  await waitFor(() => env.ctx._prompts.length >= 3)
  assert.match(JSON.stringify(env.ctx._prompts.at(-1)), /先调用 read_persona/)
  assert.equal(env.sent.length, 0, '模拟模型没有调用发送工具，不能自动往 QQ 发测试消息')
})

test('多人合批最终输入只含一份会话级人设复读要求，并保留各自发言', async t => {
  const dir = tmpDir('continuity-batch')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  personaAt(dir)
  const env = await bootKernel({ dataDir: dir, config: {
    pluginConfig: { 'persona-voice': { activePersona: 'fixture', personaDir: path.join(dir, 'personas') } },
    pacing: { merge: { enabled: true, windowMs: 2000 }, reply: { enabled: false } },
  } })
  t.after(() => env.dispose())
  await emitRaw(env.kernel, groupAtEvent({ text: '甲的具体问题', messageId: 811, userId: 10002 }))
  await emitRaw(env.kernel, groupAtEvent({ text: '乙的具体补充', messageId: 812 }))
  env.kernel.pacing.flush('group:' + GROUP_ID)
  await waitFor(() => env.ctx._prompts.length === 1)
  const input = JSON.stringify(env.ctx._prompts[0])
  assert.equal(input.split('先调用 read_persona').length - 1, 1)
  assert.doesNotMatch(input, /细节正文/)
  assert.match(input, /甲的具体问题/)
  assert.match(input, /乙的具体补充/)
})

test('到期重读前工具全部门控；read_persona 成功后在同一回合放开', async t => {
  const dir = tmpDir('continuity-tool-gate')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  personaAt(dir)
  const env = await bootKernel({ dataDir: dir, config: {
    pluginConfig: { 'persona-voice': { activePersona: 'fixture', personaDir: path.join(dir, 'personas') } },
    pacing: { merge: { enabled: false }, reply: { enabled: false } },
  }, simulatePersonaRead: false })
  t.after(() => env.dispose())
  await emitRaw(env.kernel, privateEvent({ text: '在吗' }))
  const req = await waitFor(() => env.ctx._prompts[0], { label: '新会话人设复读提示' })
  const sid = env.kernel.dsh.sessionOf('private:10001')
  env.ctx.emit('session/event', { id: sid }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
  const exec = { agent: { session: { id: sid } } }
  await assert.rejects(env.ctx.dispatchTool('mcp__qq__get_current_time', {}, exec), /先调用 read_persona/)
  const read = await env.ctx.dispatchTool('mcp__qq__read_persona', { which: 'md' }, exec)
  assert.match(read.text, /自称本鱼/)
  assert.equal((await env.ctx.dispatchTool('mcp__qq__get_current_time', {}, exec)).ok, true)
  assert.equal(env.sent.length, 0, '只验证工具门控，不向 QQ 发消息')
})
