/**
 * test/audit-qzone-desk.test.js — 「空间工作区」当日回顾（2026-10-28 重写后的主路径）
 *
 * 覆盖四件事：
 *   · 素材装配：仅群聊能进入公开素材，私聊原文不得进入模型或落地材料
 *   · 回顾流程：到点推一条回顾 → 它调 post_qzone(target='desk') → 发出去、状态落盘
 *   · 不写也行：调 skip_qzone(target='desk') → 一个字都不发，但记下理由
 *   · 工作区会话只放行空间三件套（别的工具在入口就被拒）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { bootKernel, tmpDir, GROUP_ID, ADMIN_QQ, waitFor } from './helpers.mjs'
import { buildDailyMaterial, dayRange, localDateOf } from '../plugins/qzone/material.js'

const DAY = localDateOf(Date.now())

function writeArchive(dataDir, chatKey, rows) {
  const dir = path.join(dataDir, 'logs', 'qq_chat')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, chatKey.replace(':', '_') + '.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
}

const msg = (qq, name, text, dir = 'in') => ({ dir, ts: Date.now(), sender: { qq, name, card: name }, text })

function seedDay(dataDir) {
  writeArchive(dataDir, 'group:573100001', [
    msg(1001, '小司', '今天龙放出来了'),
    msg(1002, '镜华', '晚上八点打'),
    msg(0, '', '我也是这么想的', 'out'),
  ])
  writeArchive(dataDir, 'group:573100002', [msg(1003, '枳缘', '明天上班了')])
  writeArchive(dataDir, 'private:' + ADMIN_QQ, [msg(ADMIN_QQ, '主人', '早点睡')])
}

const qzoneCfg = (extra = {}) => ({
  archive: { enabled: true, dir: 'logs/qq_chat' },
  pluginConfig: { qzone: { enabled: true, dailyLimit: 1, nudgeHour: 0, ...extra } },
})

test('素材装配：保留跨群素材，私聊原文和标识不得进入公开素材及落地文件', () => {
  const dataDir = tmpDir('qzone-mat')
  seedDay(dataDir)
  const r = buildDailyMaterial({
    archiveDir: path.join(dataDir, 'logs', 'qq_chat'),
    memoryFile: path.join(dataDir, 'long-memory', 'memories.jsonl'),
    workspaceDir: path.join(dataDir, 'workspace'),
    date: DAY,
  })
  assert.equal(r.stats.chats, 2, '只有两个群')
  assert.equal(r.stats.messages, 4)
  assert.match(r.text, /群 573100001/)
  assert.match(r.text, /今天龙放出来了/)
  assert.doesNotMatch(r.text, /私聊 |早点睡|private:/)
  assert.match(r.text, /→\[\d{2}:\d{2}\] 你：/, '机器人自己说的话要能区分')
  assert.ok(fs.existsSync(r.file), '素材要落地成文件，人能直接看')
  assert.doesNotMatch(fs.readFileSync(r.file, 'utf8'), /私聊 |早点睡|private:/)
  for (const onlyChatKey of ['', 'private:' + ADMIN_QQ]) {
    const forced = buildDailyMaterial({ archiveDir: path.join(dataDir, 'logs', 'qq_chat'), workspaceDir: path.join(dataDir, 'workspace'), date: DAY, includePrivate: true, onlyChatKey })
    assert.doesNotMatch(forced.text, /早点睡|private:/, '旧includePrivate或指定私聊不能放宽公开素材边界')
  }
})

test('素材装配：只取当天，前一天的不进素材', () => {
  const dataDir = tmpDir('qzone-mat2')
  const { start } = dayRange(DAY)
  const dir = path.join(dataDir, 'logs', 'qq_chat')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'group_573100001.jsonl'), [
    JSON.stringify({ dir: 'in', ts: start - 3600 * 1000, sender: { qq: 1, name: '昨天的人' }, text: '昨天的话' }),
    JSON.stringify({ dir: 'in', ts: start + 60000, sender: { qq: 2, name: '今天的人' }, text: '今天的话' }),
  ].join('\n'))
  const r = buildDailyMaterial({ archiveDir: dir, memoryFile: path.join(dataDir, 'long-memory', 'memories.jsonl'), workspaceDir: path.join(dataDir, 'workspace'), date: DAY })
  assert.match(r.text, /今天的话/)
  assert.doesNotMatch(r.text, /昨天的话/)
})

test('公开回顾使用新会话，保留旧映射且不继承旧私聊上下文或内部跳过原因', async () => {
  const dataDir = tmpDir('qzone-public-isolation')
  seedDay(dataDir)
  fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'state', 'sessions.json'), JSON.stringify({ 'desk:qzone': 'legacy-private-context' }))
  const yesterday = localDateOf(dayRange(DAY).start - 1000)
  fs.writeFileSync(path.join(dataDir, 'qzone-state.json'), JSON.stringify({ days: { [yesterday]: { skipped: true, skipReason: 'PRIVATE-OLD-REASON' } } }))
  const env = await bootKernel({ dataDir, config: qzoneCfg({ feedDays: 0 }) })
  let promptText = ''
  env.ctx.setPromptHandler(async req => {
    promptText = req.content[0].text
    await env.ctx._registeredTools.get('mcp__qq__skip_qzone').execute({ target: 'desk', reason: '合成测试跳过' })
    env.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/end', reason: 'done' })
  })
  try {
    await env.kernel.shared.qzoneDesk.runNow('来源隔离测试')
    assert.equal(env.kernel.dsh.sessionOf('desk:qzone'), 'legacy-private-context', '不删除或重置旧会话')
    assert.ok(env.kernel.dsh.sessionOf('desk:qzone-public-v2'))
    assert.notEqual(env.kernel.dsh.sessionOf('desk:qzone-public-v2'), 'legacy-private-context')
    assert.doesNotMatch(promptText, /PRIVATE-OLD-REASON|早点睡|私聊 10001/)
  } finally { env.dispose() }
})

test('空间回顾只附上允许自动召回的群记忆，手动或关闭的群仍按原规则保留公开聊天素材', async t => {
  const dataDir = tmpDir('qzone-groups')
  seedDay(dataDir)
  writeArchive(dataDir, `group:${GROUP_ID}`, [msg(1001, '小司', '群内公开聊天')])
  const config = qzoneCfg({ feedDays: 0 })
  config.pluginConfig['long-memory'] = { groupsMode: 'all', autoOrganize: false }
  config.groupBehavior = { 573100001: { memory: 'manual' }, 573100002: { memory: 'off' } }
  const env = await bootKernel({ dataDir, config })
  t.after(() => env.dispose())
  const store = env.kernel.shared.longMemory.store
  const scope = `group:${GROUP_ID}`
  for (const item of [{ text: '有效群记忆' }, { text: '过期群记忆', memoryType: 'plan', dueAt: Date.now() - 100 },
    { text: '主人喜欢咖啡' }, { text: '主人不喜欢咖啡' }, { text: '手动群记忆', scope: 'group:573100001' },
    { text: '关闭群记忆', scope: 'group:573100002' }, { text: '私有记忆', scope: 'private:10001' }]) {
    assert.ok(store.add({ scope, ...item }).ok)
  }
  let prompt = ''
  env.ctx.setPromptHandler(async req => {
    prompt = req.content[0].text
    await env.ctx._registeredTools.get('mcp__qq__skip_qzone').execute({ target: 'desk', reason: '模拟跳过' })
    env.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/end', reason: 'done' })
  })
  await env.kernel.shared.qzoneDesk.runNow('群记忆范围测试')
  assert.match(prompt, /有效群记忆/)
  assert.match(prompt, /明天上班了/)
  assert.doesNotMatch(prompt, /手动群记忆|关闭群记忆|过期群记忆|私有记忆|喜欢咖啡/)
})

test('当日回顾：读取素材与配置额度，提醒公开边界，然后写一条', async () => {
  const dataDir = tmpDir('qzone-run')
  seedDay(dataDir)
  const env = await bootKernel({ dataDir, config: qzoneCfg({ dailyLimit: 3 }) })
  const calls = []
  env.kernel.onebot.sendQzoneMsg = async (p) => { calls.push(p); return { ok: true } }
  const tool = (n) => env.ctx._registeredTools.get(`mcp__qq__${n}`)
  let promptText = ''
  let deskSessionId = ''
  env.ctx.setPromptHandler(async (req) => {
    promptText = req.content[0].text
    deskSessionId = req.sessionId
    await tool('post_qzone').execute({ target: 'desk', content: '今天龙放出来了，大家都挺高兴。' })
    env.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/end', reason: 'done' })
  })
  try {
    env.kernel.archive(`group:${GROUP_ID}`, msg(1004, '群友', '刚刚加入的回顾素材'))
    env.kernel.archive(`private:${ADMIN_QQ}`, msg(ADMIN_QQ, '主人', '本次私聊内容'))
    const r = await env.kernel.shared.qzoneDesk.runNow('测试')
    assert.equal(r.ok, true)
    assert.match(promptText, /刚刚加入的回顾素材/)
    assert.doesNotMatch(promptText, /本次私聊内容/)
    assert.match(promptText, /【(今天|最近 \d+ 天)的经历】/)
    assert.match(promptText, /今天龙放出来了/)
    assert.doesNotMatch(promptText, /早点睡|私聊 10001/, '真实回顾入口不得将私聊原文送进发表会话')
    assert.match(promptText, /今天上班了|明天上班了/)
    assert.match(promptText, /skip_qzone/, '要告诉它不写也是一条路')
    assert.match(promptText, /今天已写 0 条，上限 3 条/)
    assert.match(promptText, /可能对外可见/)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].content, '今天龙放出来了，大家都挺高兴。')

    const st = JSON.parse(fs.readFileSync(path.join(dataDir, 'qzone-state.json'), 'utf8'))
    assert.equal(st.days[DAY].posted, 1)
    assert.match(st.days[DAY].text, /龙放出来了/)
    assert.equal(st.days[DAY].sessionId, deskSessionId, '要记下是哪次回顾')
    assert.ok(env.ctx._sessions.get(deskSessionId), '工作区会话应存在')
    assert.equal(env.ctx._sessions.get(deskSessionId).title, '空间工作区')
  } finally {
    env.dispose()
  }
})

test('当日回顾：今天不写的时候一个字都不发，但理由要记下来', async () => {
  const dataDir = tmpDir('qzone-skip')
  seedDay(dataDir)
  const env = await bootKernel({ dataDir, config: qzoneCfg() })
  const calls = []
  env.kernel.onebot.sendQzoneMsg = async (p) => { calls.push(p); return { ok: true } }
  const tool = (n) => env.ctx._registeredTools.get(`mcp__qq__${n}`)
  env.ctx.setPromptHandler(async (req) => {
    await tool('skip_qzone').execute({ target: 'desk', reason: '今天都是些琐事，没什么想记的' })
    env.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/end', reason: 'done' })
  })
  try {
    await env.kernel.shared.qzoneDesk.runNow('测试')
    assert.equal(calls.length, 0, '不写就绝不该调用协议端')
    const st = JSON.parse(fs.readFileSync(path.join(dataDir, 'qzone-state.json'), 'utf8'))
    assert.equal(st.days[DAY].skipped, true)
    assert.match(st.days[DAY].skipReason, /琐事/)
  } finally {
    env.dispose()
  }
})

test('当日回顾：今天没人说话就不浪费模型调用，直接记「没写」', async () => {
  const dataDir = tmpDir('qzone-empty')
  const env = await bootKernel({ dataDir, config: qzoneCfg() })
  let prompted = 0
  env.ctx.setPromptHandler(async () => { prompted += 1 })
  try {
    const r = await env.kernel.shared.qzoneDesk.runNow('测试')
    assert.equal(r.skipped, 'empty')
    assert.equal(prompted, 0, '没素材就别起模型')
    const st = JSON.parse(fs.readFileSync(path.join(dataDir, 'qzone-state.json'), 'utf8'))
    assert.equal(st.days[DAY].skipped, true)
    assert.match(st.days[DAY].skipReason, /没有任何人说话/)
  } finally {
    env.dispose()
  }
})

test('素材装配：days=2 会把昨天也带上，并标日期', () => {
  const dataDir = tmpDir('qzone-2d')
  const dir = path.join(dataDir, 'logs', 'qq_chat')
  fs.mkdirSync(dir, { recursive: true })
  const { start } = dayRange(DAY)
  fs.writeFileSync(path.join(dir, 'group_573100001.jsonl'), [
    JSON.stringify({ dir: 'in', ts: start - 3 * 3600 * 1000, sender: { qq: 1, name: '昨天的' }, text: '昨天夜里的话' }),
    JSON.stringify({ dir: 'in', ts: start - 5 * 24 * 3600 * 1000, sender: { qq: 2, name: '五天前的' }, text: '五天前的话' }),
    JSON.stringify({ dir: 'in', ts: start + 60000, sender: { qq: 3, name: '今天的' }, text: '今天的话' }),
  ].join('\n'))
  const r = buildDailyMaterial({
    archiveDir: dir, memoryFile: path.join(dataDir, 'long-memory', 'memories.jsonl'), workspaceDir: path.join(dataDir, 'workspace'),
    date: DAY, days: 2,
  })
  assert.match(r.text, /最近 2 天的经历/)
  assert.match(r.text, /昨天夜里的话/)
  assert.match(r.text, /今天的话/)
  assert.doesNotMatch(r.text, /五天前的话/, '天数以外的旧消息不能进来')
  assert.match(r.text, /\[\d{2}-\d{2} \d{2}:\d{2}\]/, '跨天要给每条带日期，否则分不清是哪天')
})

test('素材装配：太旧的群记忆不会被当成本次经历（long-memory 事件流口径）', () => {
  const dataDir = tmpDir('qzone-oldmem')
  seedDay(dataDir)
  const memDir = path.join(dataDir, 'long-memory')
  fs.mkdirSync(memDir, { recursive: true })
  const memFile = path.join(memDir, 'memories.jsonl')
  const oldTs = Date.now() - 10 * 24 * 3600 * 1000
  const rows = [
    // 十天前的旧事 + 一条昨天的（应该只出现后者）
    { op: 'add', at: oldTs, memory: { id: 'm_old', scope: 'group:573100001', text: '十天前的旧事', importance: 0.6, createdAt: oldTs } },
    { op: 'add', at: Date.now(), memory: { id: 'm_new', scope: 'group:573100001', text: '昨天说好的事', importance: 0.7, createdAt: Date.now() - 2 * 3600 * 1000 } },
    // 私聊记忆绝不能进空间素材
    { op: 'add', at: Date.now(), memory: { id: 'm_pm', scope: 'private:10001', text: '私聊里的秘密', importance: 0.9, createdAt: Date.now() } },
  ]
  fs.writeFileSync(memFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const r = buildDailyMaterial({
    archiveDir: path.join(dataDir, 'logs', 'qq_chat'), memoryFile: memFile,
    workspaceDir: path.join(dataDir, 'workspace'), date: DAY, days: 2,
  })
  assert.doesNotMatch(r.text, /十天前的旧事/, '旧记忆不能冒充今天的经历')
  assert.match(r.text, /昨天说好的事/, '窗口内的记忆要能进素材')
  assert.doesNotMatch(r.text, /私聊里的秘密/, '私聊记忆一个字都不许进空间')
})

test('素材装配：onlyChatKey 只取一个群（/空间 群聊 用）', () => {
  const dataDir = tmpDir('qzone-scope')
  seedDay(dataDir)
  const r = buildDailyMaterial({
    archiveDir: path.join(dataDir, 'logs', 'qq_chat'),
    memoryFile: path.join(dataDir, 'long-memory', 'memories.jsonl'),
    workspaceDir: path.join(dataDir, 'workspace'),
    date: DAY,
    onlyChatKey: 'group:573100001',
  })
  assert.equal(r.stats.chats, 1)
  assert.match(r.text, /今天龙放出来了/)
  assert.doesNotMatch(r.text, /明天上班了/, '别的群不该进素材')
  assert.doesNotMatch(r.text, /私聊 /, '私聊也不该进')
  assert.match(r.text, /只看 group:573100001/)
})

test('素材装配：群记忆按天取窗，编辑与硬删立即生效，强化可更新新近程度', () => {
  const dataDir = tmpDir('qzone-memory-events')
  seedDay(dataDir)
  const memDir = path.join(dataDir, 'long-memory')
  fs.mkdirSync(memDir, { recursive: true })
  const memoryFile = path.join(memDir, 'memories.jsonl')
  const ago = Date.now() - 36 * 3600000
  const add = (id, text, createdAt = ago) => ({ op: 'add', memory: { id, scope: 'group:573100001', text, createdAt } })
  const events = [add('edit', '旧正文'), { op: 'edit', id: 'edit', changes: { text: '已修正的正文' } },
    add('gone', '已硬删的内容'), { op: 'purge', id: 'gone' },
    add('keep', '窗口内三十六小时前的事'), add('old', '很早但刚被强化的事', ago - 20 * 86400000),
    { op: 'reinforce', id: 'old', at: Date.now() }]
  fs.writeFileSync(memoryFile, events.map(e => JSON.stringify(e)).join('\n') + '\n')
  const result = buildDailyMaterial({ archiveDir: path.join(dataDir, 'logs', 'qq_chat'), memoryFile,
    workspaceDir: path.join(dataDir, 'workspace'), date: DAY, memoryMaxAgeDays: 2 })
  assert.match(result.text, /已修正的正文/)
  assert.doesNotMatch(result.text, /旧正文|已硬删的内容/)
  assert.match(result.text, /窗口内三十六小时前的事/)
  assert.match(result.text, /很早但刚被强化的事/)
})

test('命令：/空间 群聊 只按本群的事回顾', async () => {
  const dataDir = tmpDir('qzone-cmd')
  seedDay(dataDir)
  const env = await bootKernel({ dataDir, config: qzoneCfg() })
  env.kernel.onebot.sendQzoneMsg = async () => ({ ok: true })
  let promptText = ''
  env.ctx.setPromptHandler(async (req) => {
    promptText = req.content[0].text
    const skip = env.ctx._registeredTools.get('mcp__qq__skip_qzone')
    await skip.execute({ target: 'desk', reason: '测试' })
    env.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/end', reason: 'done' })
  })
  try {
    const cmd = env.kernel.commands.get('空间')
    assert.ok(cmd, '应注册 /空间 命令')
    await cmd.handler(
      { chatKey: 'group:573100002', sender: { isMaster: true }, messageId: 1, isGroup: true },
      ['群聊'],
    )
    await waitFor(() => promptText, { label: '当前群的空间素材已送达工作区' })
    assert.match(promptText, /只看 group:573100002/)
    assert.match(promptText, /明天上班了/)
    assert.doesNotMatch(promptText, /今天龙放出来了/, '没点名的群不该进素材')
  } finally {
    env.dispose()
  }
})

test('命令：私聊里发 /空间 群聊 会被挡下', async () => {
  const dataDir = tmpDir('qzone-cmd2')
  const env = await bootKernel({ dataDir, config: qzoneCfg() })
  let prompted = 0
  env.ctx.setPromptHandler(async () => { prompted += 1 })
  try {
    const cmd = env.kernel.commands.get('空间')
    await cmd.handler({ chatKey: 'private:' + ADMIN_QQ, sender: { isMaster: true }, messageId: 2 }, ['群聊'])
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(prompted, 0, '私聊里不该起回顾')
  } finally {
    env.dispose()
  }
})

test('QZ-READ 读自己空间的说说：私聊里也能调（只读，不发东西）', async () => {
  const dataDir = tmpDir('qzone-read')
  const env = await bootKernel({ dataDir, config: qzoneCfg({ feedDays: 30 }) })
  const tool = (n) => env.ctx._registeredTools.get(`mcp__qq__${n}`)
  assert.ok(tool('qzone_read'), '应注册 qzone_read')

  // 协议端：给 cookie，说说接口回两条（一条 2 天前、一条 40 天前）
  const feishu = { code: 0, msglist: [
    { created_time: Math.floor(Date.now() / 1000) - 2 * 86400, content: '今天龙放出来了<br>大家都挺高兴', pic: [1, 2], tid: 'a1' },
    { created_time: Math.floor(Date.now() / 1000) - 40 * 86400, content: '很早以前的一条', tid: 'a0' },
  ] }
  env.kernel.onebot.callApi = async (act) => {
    if (act === 'get_cookies') return { data: { cookies: 'uin=o123456789; p_skey=abc; skey=x' } }
    return { data: {} }
  }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, text: async () => '_Callback(' + JSON.stringify(feishu) + ');' })
  const sentBefore = env.sent.length
  try {
    const r = await tool('qzone_read').execute({})
    assert.equal(r.ok, true)
    assert.equal(r.count, 1, '30 天内只留一条')
    assert.match(r.items[0].text, /今天龙放出来了/)
    assert.equal(r.items[0].pics, 2, '图片张数要带上')
    assert.equal(env.sent.length, sentBefore, '只读工具不许往任何地方发东西')
  } finally {
    globalThis.fetch = realFetch
    env.dispose()
  }
})

test('QZ-READ 读不到时如实报原因，不假装读过', async () => {
  const dataDir = tmpDir('qzone-read-fail')
  const env = await bootKernel({ dataDir, config: qzoneCfg({ feedDays: 30 }) })
  const tool = (n) => env.ctx._registeredTools.get(`mcp__qq__${n}`)
  env.kernel.onebot.callApi = async () => ({ data: { cookies: '' } })
  try {
    const r = await tool('qzone_read').execute({})
    assert.equal(r.ok, false)
    assert.match(String(r.reason), /cookie/, '原因要说清（协议端未登录 / 没拿到 cookie）')
    assert.deepEqual(r.items, [])
  } finally {
    env.dispose()
  }
})

test('控制台重置：清掉今天的已发/已跳过，额度回到 0', async () => {
  const dataDir = tmpDir('qzone-reset')
  const env = await bootKernel({ dataDir, config: qzoneCfg() })
  const calls = []
  env.kernel.onebot.sendQzoneMsg = async (p) => { calls.push(p); return { ok: true } }
  const tool = (n) => env.ctx._registeredTools.get(`mcp__qq__${n}`)
  try {
    assert.equal((await tool('post_qzone').execute({ target: 'desk', content: '测试用的一条' })).ok, true)
    assert.equal((await tool('qzone_status').execute({})).remaining, 0)

    // 预演：只报影响面，不动状态
    const preview = env.kernel.shared.qzoneResetToday({ preview: true })
    assert.equal(preview.ok, true)
    assert.ok(preview.previewLines.some((l) => /已发：1/.test(l)))
    assert.equal((await tool('qzone_status').execute({})).used, 1, '预演不该改状态')

    const r = env.kernel.shared.qzoneResetToday({})
    assert.equal(r.ok, true)
    const st = await tool('qzone_status').execute({})
    assert.equal(st.used, 0)
    assert.equal(st.decided, false)
    assert.equal(st.skippedToday, false)
    // 重置之后还能再发一条
    assert.equal((await tool('post_qzone').execute({ target: 'desk', content: '重置后的新一条' })).ok, true)
    assert.equal(calls.length, 2)
  } finally {
    env.dispose()
  }
})

test('控制台「立刻回顾」：异步起一轮，不阻塞', async () => {
  const dataDir = tmpDir('qzone-now')
  seedDay(dataDir)
  const env = await bootKernel({ dataDir, config: qzoneCfg() })
  env.kernel.onebot.sendQzoneMsg = async () => ({ ok: true })
  const tool = (n) => env.ctx._registeredTools.get(`mcp__qq__${n}`)
  env.ctx.setPromptHandler(async (req) => {
    await tool('skip_qzone').execute({ target: 'desk', reason: '手动触发测试' })
    env.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/end', reason: 'done' })
  })
  try {
    const r = env.kernel.shared.qzoneRunNow('测试')
    assert.equal(r.ok, true, '应该立刻返回')
    await new Promise((resolve) => setTimeout(resolve, 300))
    const st = await tool('qzone_status').execute({})
    assert.equal(st.skippedToday, true, '异步跑完应该已经记下不写')
  } finally {
    env.dispose()
  }
})

test('工作区会话里调别的工具会被入口拒掉', async () => {
  const dataDir = tmpDir('qzone-gate')
  seedDay(dataDir)
  const env = await bootKernel({ dataDir, config: qzoneCfg() })
  env.kernel.onebot.sendQzoneMsg = async () => ({ ok: true })
  const tool = (n) => env.ctx._registeredTools.get(`mcp__qq__${n}`)
  let deskSessionId = ''
  env.ctx.setPromptHandler(async (req) => {
    deskSessionId = req.sessionId
    await tool('skip_qzone').execute({ target: 'desk', reason: '测试' })
    env.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/end', reason: 'done' })
  })
  try {
    await env.kernel.shared.qzoneDesk.runNow('测试')
    // 通用受限会话：qzone 用 core.markScope 登记（2026-10-29 合并掉原来的 deskSessionIds 专用槽）
    assert.ok(env.kernel.scopedSessions.has(deskSessionId), '工作区会话应已登记为受限会话')
    const sc = env.kernel.scopedSessions.get(deskSessionId)
    assert.equal(sc.label, '空间工作区')
    assert.deepEqual([...sc.tools].sort(), ['post_qzone', 'qzone_status', 'skip_qzone'])
    const send = tool('send_message')
    assert.ok(send, '内核应有 send_message 工具')
    await assert.rejects(
      () => send.execute({ target: 'group:' + GROUP_ID, text: '不该发出去' }, { agent: { session: { id: deskSessionId } } }),
      /「空间工作区」只允许调用/,
    )
    // 空间三件套仍然放行
    const status = await tool('qzone_status').execute({}, { agent: { session: { id: deskSessionId } } })
    assert.equal(status.ok, true)
    await assert.rejects(
      () => tool('get_current_time').execute({}, { agent: { session: { id: deskSessionId } } }),
      /「空间工作区」只允许调用/,
    )
  } finally {
    env.dispose()
  }
})
