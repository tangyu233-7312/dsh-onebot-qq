/**
 * test/audit-voice-spontaneous.test.js — 出站钩子链 / 拆条 / 句池 / 主动接话轮。
 *
 * 迁移自旧 `audit-voice-spontaneous.test.js`：保留行为级断言；删除旧实现顺序快照、站点自检对照。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { splitBubbles } from '../kernel/format.js'
import { bootKernel, emitRaw, waitFor, ADMIN_QQ, GROUP_ID, MEMBER_QQ, groupAtEvent, privateEvent, tapInbound } from './helpers.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function boot(t, { config = {}, pacing = null } = {}) {
  const h = await bootKernel({
    config: {
      pacing: pacing || { merge: { enabled: false } },
      ...config,
      pluginConfig: {
        'link-parser': { enabled: false },
        'persona-voice': { splitReplyEnabled: false },
        'gate-wake': { adminQq: ADMIN_QQ },
        ...(config.pluginConfig || {}),
      },
    },
  })
  t.after(() => h.dispose())
  return h
}
function sendTool(h) {
  return { execute: (args, exec) => h.ctx.dispatchTool('mcp__qq__send_message', args, exec) }
}

test('quoteEnforce：模型引用「刚触发本轮」的消息且插话未达门槛 → 抹掉；引用更早的消息保留', async (t) => {
  const h = await boot(t)
  const send = sendTool(h)
  h.ctx.setPromptHandler(async (req) => {
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
    await send.execute({ target: `group:${GROUP_ID}`, text: '回复刚来的那条', reply_to: 88 }, { agent: { session: { id: req.sessionId } } })
  })
  // 手工把本轮 triggerMsgId 设为 88（真实链路由入站消息决定）
  h.kernel.activeTurns.set(`group:${GROUP_ID}`, null)

  await emitRaw(h.kernel, groupAtEvent({ text: '触发', messageId: 88 }))
  await waitFor(() => h.sent.length >= 1, { label: '第一次出站' })
  assert.equal(h.sent.at(-1).wire.includes('[CQ:reply'), false, '引用刚触发消息（零信息量）被抹掉')

  h.ctx.setPromptHandler(async (req) => {
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
    await send.execute({ target: `group:${GROUP_ID}`, text: '回复更早那条', reply_to: 77 }, { agent: { session: { id: req.sessionId } } })
  })
  // 新一轮：消息 89，turnCtx.triggerMsgId=89，显式引用 77 ≠ 触发消息 → 保留
  await emitRaw(h.kernel, groupAtEvent({ text: '触发2', messageId: 89 }))
  await waitFor(() => h.sent.length >= 2, { label: '第二次出站' })
  assert.ok(h.sent.at(-1).wire.includes('[CQ:reply,id=77]'), '引用更早的旧消息应保留')
})

test('拆条：长回复拆成两条、都走唯一出站口；短回复/带 CQ 不拆', async (t) => {
  const h = await boot(t, {
    pacing: { merge: { enabled: false }, reply: { style: { splitEnabled: true, splitProbability: 1, splitMinLen: 6, splitDelayMs: 0 } } },
  })
  const send = sendTool(h)
  h.ctx.setPromptHandler(async (req) => {
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
    await send.execute({ target: `group:${GROUP_ID}`, text: '好呀，这个我知道。今天天气不错，适合出去玩，要不要一起？' }, { agent: { session: { id: req.sessionId } } })
  })
  await emitRaw(h.kernel, groupAtEvent({ text: '在吗', messageId: 101 }))
  await waitFor(() => h.sent.length >= 2, { label: '拆成两条' })
  await sleep(80)
  assert.equal(h.sent.length, 2, '拆条 = 两条出站（后面每条走 bot.deliver）')
  assert.ok(h.sent[0].wire && h.sent[1].wire, '两条都有实际内容')

  // 多句 → 按「最多拆几条」发 3 条。
  // ⚠️ 这里**显式写死 splitMaxParts: 3**，不依赖默认值：
  //    2026-10-30 默认值从 3 改成 2（对齐 NAS 上"主动接话一轮最多 2 条"），
  //    若继续依赖默认值，这条测试会因为"拆不到三条"而假红。
  const h3 = await boot(t, {
    pacing: { merge: { enabled: false }, reply: { style: { splitEnabled: true, splitProbability: 1, splitMinLen: 6, splitDelayMs: 0, splitMaxParts: 3 } } },
  })
  const send3 = sendTool(h3)
  h3.ctx.setPromptHandler(async (req) => {
    h3.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
    h3.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
    await send3.execute({ target: `group:${GROUP_ID}`, text: '行。东西都留在本机。哪天想接着调再喊咱' }, { agent: { session: { id: req.sessionId } } })
  })
  await emitRaw(h3.kernel, groupAtEvent({ text: '在吗', messageId: 111 }))
  await waitFor(() => h3.sent.length >= 3, { label: '拆成三条' })
  await sleep(80)
  assert.equal(h3.sent.length, 3, '三句应拆成三条（不是固定两条）')

  // 上限 2：同样三句只拆两条
  const h4 = await boot(t, {
    pacing: { merge: { enabled: false }, reply: { style: { splitEnabled: true, splitProbability: 1, splitMinLen: 6, splitDelayMs: 0, splitMaxParts: 2 } } },
  })
  const send4 = sendTool(h4)
  h4.ctx.setPromptHandler(async (req) => {
    h4.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
    h4.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
    await send4.execute({ target: `group:${GROUP_ID}`, text: '行。东西都留在本机。哪天想接着调再喊咱' }, { agent: { session: { id: req.sessionId } } })
  })
  await emitRaw(h4.kernel, groupAtEvent({ text: '在吗', messageId: 112 }))
  await waitFor(() => h4.sent.length >= 2, { label: '上限两条' })
  await sleep(80)
  assert.equal(h4.sent.length, 2, 'splitMaxParts=2 → 只拆两条')

  // 短回复不拆
  const h2 = await boot(t, {
    pacing: { merge: { enabled: false }, reply: { style: { splitEnabled: true, splitProbability: 1, splitMinLen: 50, splitDelayMs: 0 } } },
  })
  const send2 = sendTool(h2)
  h2.ctx.setPromptHandler(async (req) => {
    h2.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
    h2.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
    await send2.execute({ target: `group:${GROUP_ID}`, text: '好呀' }, { agent: { session: { id: req.sessionId } } })
  })
  await emitRaw(h2.kernel, groupAtEvent({ text: '在吗', messageId: 102 }))
  await waitFor(() => h2.sent.length >= 1, { label: '短回复' })
  await sleep(80)
  assert.equal(h2.sent.length, 1, '短于 minLen 不拆')
})

test('主动接话轮硬约束：不 @、不引用、不套长文卡片（代码强制，不靠提示词）', async (t) => {
  const h = await boot(t)
  const turnCtx = { wakeKind: 'proactive', chatKey: `group:${GROUP_ID}`, triggerMsgId: null }
  const r = await h.kernel.deliver(`group:${GROUP_ID}`, '[AT:qq=555555] 随口插一句', { replyTo: 50, turnCtx })
  assert.equal(r.ats.length, 0, '主动接话剥掉 @')
  assert.equal(r.replyTo, null, '主动接话剥掉引用')
  assert.equal(h.sent.at(-1).wire.includes('[CQ:at'), false)
  assert.equal(h.sent.at(-1).wire.includes('[CQ:reply'), false)
})

test('句池三级回落：人设 .lines.txt → _默认.lines.txt → 内置兜底；改文件立刻生效（热读）', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-voice-'))
  const personaDir = path.join(dataDir, 'personas')
  fs.mkdirSync(personaDir, { recursive: true })
  fs.writeFileSync(path.join(personaDir, 'tester.lines.txt'), '## poke\n专属戳一戳\n')
  fs.writeFileSync(path.join(personaDir, '_默认.lines.txt'), '## poke\n底池戳\n')

  const h = await bootKernel({
    dataDir,
    config: {
      pacing: { merge: { enabled: false } },
      pluginConfig: {
        'link-parser': { enabled: false },
        'persona-voice': { personaDir: 'personas', activePersona: 'tester', splitReplyEnabled: false },
        'gate-wake': { adminQq: ADMIN_QQ },
      },
    },
  })
  t.after(() => h.dispose())
  h.kernel.onebot.poke = async () => false // 回戳不可用 → 用句池回一句

  const poke = (qq, id) => ({
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    group_id: GROUP_ID,
    user_id: qq,
    target_id: 999999,
  })
  await emitRaw(h.kernel, poke(50001, 1))
  await waitFor(() => h.sent.length === 1, { label: '人设句池' })
  assert.ok(h.sent[0].wire.includes('专属戳一戳'), `应走人设句池：${h.sent[0].wire}`)

  // 热读：改文件后下一条立刻生效（mtime/size 变化）
  await sleep(20)
  fs.writeFileSync(path.join(personaDir, 'tester.lines.txt'), '## poke\n改过的戳一戳\n')
  await emitRaw(h.kernel, poke(50002, 2))
  await waitFor(() => h.sent.length === 2, { label: '热读后' })
  assert.ok(h.sent[1].wire.includes('改过的戳一戳'), `句池应热读：${h.sent[1].wire}`)

  // 去掉人设句池 → 回落共享底池
  fs.unlinkSync(path.join(personaDir, 'tester.lines.txt'))
  await emitRaw(h.kernel, poke(50003, 3))
  await waitFor(() => h.sent.length === 3, { label: '底池回落' })
  assert.ok(h.sent[2].wire.includes('底池戳'), `人设缺节应回落底池：${h.sent[2].wire}`)
})

test('两条线并发：工具按 DSH 会话 id 认线，目标不是本轮会话时按会话纠正（不串线）', async (t) => {
  const h = await boot(t)
  const send = sendTool(h)
  h.ctx.setPromptHandler(async (req) => {
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
    // 主人私聊里把 target 写成**别人的私聊**：串门默认只放行群，私聊目标仍按会话纠正
    await send.execute({ target: `private:${MEMBER_QQ}`, text: '我是私聊回复' }, { agent: { session: { id: req.sessionId } } })
  })
  await emitRaw(h.kernel, privateEvent({ text: '私聊一句', messageId: 110 }))
  await waitFor(() => h.sent.length >= 1, { label: '私聊出站' })
  assert.equal(h.sent.at(-1).target, `private:${ADMIN_QQ}`, '私聊目标按会话纠正，不私信别人')
})

test('主人私聊串门：target=别的群 → 真的发到那个群，且不挂原会话的引用', async (t) => {
  // quoteAfterMsgs=1：只要"插话数"达标，没守卫时一定会挂上原会话的 triggerMsgId
  const h = await boot(t, { config: { outbound: { quoteAfterMsgs: 1 } } })
  const send = sendTool(h)
  h.ctx.setPromptHandler(async (req) => {
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
    const turn = [...h.kernel.turnBySession.values()][0]
    if (turn) turn.arrivedDuringTurn = 1
    await send.execute({ target: `group:${GROUP_ID}`, text: '本鱼去群里插一句' }, { agent: { session: { id: req.sessionId } } })
  })
  await emitRaw(h.kernel, privateEvent({ text: '去群里说一句', messageId: 120 }))
  await waitFor(() => h.sent.length >= 1, { label: '串门出站' })
  assert.equal(h.sent.at(-1).target, `group:${GROUP_ID}`, '串门的话应落到群里')
  assert.equal(h.sent.at(-1).wire.includes('[CQ:reply'), false, '跨会话不挂原私聊的引用（消息 ID 不属于那个群）')
})

test('串门到别的私聊：默认关（纠正回本人），打开 outbound.visitPrivateAllowed 后放行', async (t) => {
  const run = async (visitPrivateAllowed) => {
    const h = await boot(t, { config: { outbound: { visitPrivateAllowed } } })
    const send = sendTool(h)
    h.ctx.setPromptHandler(async (req) => {
      h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
      h.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
      await send.execute({ target: `private:${MEMBER_QQ}`, text: '替我跟他说一句' }, { agent: { session: { id: req.sessionId } } })
    })
    await emitRaw(h.kernel, privateEvent({ text: '去跟他说', messageId: 130 }))
    await waitFor(() => h.sent.length >= 1, { label: `出站（visitPrivateAllowed=${visitPrivateAllowed}）` })
    return h.sent.at(-1).target
  }
  assert.equal(await run(false), `private:${ADMIN_QQ}`, '开关关着 → 私聊目标仍纠正回主人')
  assert.equal(await run(true), `private:${MEMBER_QQ}`, '开关打开 → 真的发到那个私聊')
})

test('串门口径提示：只在主人私聊的入站里注入，群聊/别人的私聊一个字都不加', async (t) => {
  const hintOf = async (raw) => {
    const h = await boot(t)
    const tap = tapInbound(h.kernel)
    h.ctx.setPromptHandler(async () => {})
    await emitRaw(h.kernel, raw)
    await waitFor(() => tap.events.length >= 1, { label: '入站' })
    return (tap.last().hint || []).join(' ')
  }

  const masterPrivate = await hintOf(privateEvent({ text: '在吗', messageId: 140 }))
  assert.match(masterPrivate, /串门特权/, '主人私聊要看到串门口径')
  assert.match(masterPrivate, /发到别的私聊不行/, '默认关着时说明私聊目标不放行')

  const group = await hintOf(groupAtEvent({ text: '在吗', messageId: 141 }))
  assert.equal(group.includes('串门'), false, '群里不加串门提示（省 token）')

  const otherPrivate = await hintOf(privateEvent({ text: '在吗', messageId: 142, userId: MEMBER_QQ }))
  assert.equal(otherPrivate.includes('串门'), false, '别人的私聊没有这个特权')
})

test('splitBubbles：按自然句拆 2~N 条；无断点/带 CQ → null；超上限合并最短相邻', () => {
  assert.deepEqual(splitBubbles('行。东西都留在本机。哪天想接着调再喊咱'), ['行。', '东西都留在本机。', '哪天想接着调再喊咱'])
  assert.deepEqual(splitBubbles('行。东西都留在本机。哪天想接着调再喊咱', { maxParts: 2 }).length, 2, 'maxParts=2 只拆两条')
  assert.equal(splitBubbles('这一整句没有句末标点所以拆不了'), null, '无自然断点不拆')
  assert.equal(splitBubbles('[CQ:image,file=a.png] 看图'), null, '带 CQ 码不拆')
  assert.equal(splitBubbles('嗯'), null, '单句不拆')
  const p = splitBubbles('好。行。那就这样。明天见。', { maxParts: 3 })
  assert.equal(p.length, 3, '四句按上限收到三条')
  assert.equal(p.join(''), '好。行。那就这样。明天见。', '拆完拼回去不能丢字')
})

test('拆条保留网址、代码缩进和命令，链接外的语气句照常分开', async t => {
  for (const url of ['https://example.com/search?q=abc&v=2', 'http://example.org/~user/a!b?x=1#top', 'www.example.org/?v=1', 'example.org/find?v=2']) {
    assert.equal(splitBubbles(url), null)
    assert.equal(splitBubbles('地址如下。\n' + url + '\n试一下。'), null)
    assert.deepEqual(splitBubbles('看这里 ' + url + '。能打开吗？'), ['看这里 ' + url + '。', '能打开吗？'])
  }
  const code = '试试这个。\n```js\nif (ok) {\n  run("hi!");\n}\n```'
  for (const text of [code, '输入 `a ? b : c`。检查结果。', '先看状态：\ngit status\ngit diff',
    'PS C:\\work> Get-ChildItem *.js\n下一步。', 'curl https://example.org/a?x=1\n检查响应。', '/quiet 30\n先停半小时']) {
    assert.equal(splitBubbles(text), null, text)
  }
  const h = await boot(t, { pacing: { merge: { enabled: false }, reply: { style: {
    splitEnabled: true, splitProbability: 1, splitMinLen: 1, splitDelayMs: 0, splitMaxParts: 4,
  } } } })
  const sid = 'copyable'
  const target = 'private:' + ADMIN_QQ
  h.kernel.turnBySession.set(sid, { chatKey: target, sessionId: sid, wakeKind: 'private' })
  const url = 'https://example.com/a?q=ok'
  for (const text of [code, url + '。再试试！']) {
    await sendTool(h).execute({ target, text }, { agent: { session: { id: sid } } })
  }
  assert.deepEqual(h.sent.map(row => row.wire), [code, url + '。', '再试试！'])
})

test('splitBubbles：数字范围的波浪号不切断，语气词波浪号仍可拆', async (t) => {
  for (const range of ['0.2~1.8', '0.2～1.8', '0.2 ~ 1.8', '-1.5~+2.5', '.5~.8', '10%~20%', '10 % ～ -20.5 %', '10％ ～ 20％', '０．２ ～ １．８', '−2~−1', '2~3~4']) {
    await t.test(range, () => {
      const sentence = '区间约' + range + '，请整体阅读'
      assert.equal(splitBubbles(sentence), null, '数字范围不是自然句末')
      assert.deepEqual(splitBubbles(sentence + '。下一句话。'), [sentence + '。', '下一句话。'], '相邻自然句仍可拆，范围内容与空白须保留')
    })
  }
  for (const wave of ['~', '～']) {
    assert.deepEqual(splitBubbles('好呀' + wave + '明天见'), ['好呀' + wave, '明天见'])
  }
})

test('拆条实际出站保留小数区间，仍按自然句发送两条', async (t) => {
  // 迁移期旧reply.style会覆盖插件字段；沿用本套件显式pacing入口，固定100%及3条上限。
  const h = await boot(t, { pacing: { merge: { enabled: false }, reply: { style: {
    splitEnabled: true, splitProbability: 1, splitMinLen: 1, splitDelayMs: 0, splitMaxParts: 3,
  } } } })
  const send = sendTool(h)
  h.ctx.setPromptHandler(async (req) => {
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
    await send.execute({ target: 'group:' + GROUP_ID, text: '前段（约0.2~1.8秒）纯红底白字「RED1」。后半段蓝底白字「BLUE2」。' }, { agent: { session: { id: req.sessionId } } })
  })
  await emitRaw(h.kernel, groupAtEvent({ text: '描述片段', messageId: 151 }))
  await waitFor(() => h.sent.length >= 2, { label: '按自然句拆条' })
  await sleep(80)
  assert.equal(h.sent.length, 2, '区间内部不能成为第三个气泡')
  assert.deepEqual(h.sent.map(row => row.wire), ['前段（约0.2~1.8秒）纯红底白字「RED1」。', '后半段蓝底白字「BLUE2」。'])
})

test('插件热关：persona-voice.enabled=false → pick() 返回空，调用方回落各自内置兜底句', async (t) => {
  const h = await boot(t, {
    config: {
      pluginConfig: {
        'persona-voice': { enabled: false, splitReplyEnabled: false },
        'gate-wake': { adminQq: ADMIN_QQ },
      },
    },
  })
  h.kernel.onebot.poke = async () => false
  const persona = h.kernel.plugins.find((p) => p.id === 'persona-voice')
  assert.equal(persona.cfg.enabled, false)
  const pick = h.kernel.shared.linesPool?.pick
  assert.equal(typeof pick, 'function', '共享槽仍在（访问器），只是内部禁用')
  assert.equal(pick('poke'), '', '热关后句池不返回内容（插件的裁决）')
  // gate-wake 的入口照旧能回一句：回落到它自己的内置兜底句
  await emitRaw(h.kernel, {
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    group_id: GROUP_ID,
    user_id: MEMBER_QQ,
    target_id: 999999,
  })
  await waitFor(() => h.sent.length >= 1, { label: 'poke 兜底句' })
  assert.ok(String(h.sent[0].wire).trim().length > 0, '句池关闭不哑火（gate-wake 内置兜底）')
})

test('拆条必须等上一段确认，拒绝、未知及取消均停止，部分成功不整段重发', async t => {
  const h = await boot(t, { pacing: { merge: { enabled: false }, reply: { style: {
    splitEnabled: true, splitProbability: 1, splitMinLen: 6, splitDelayMs: 0, splitMaxParts: 3 } } } })
  for (const mode of ['ok', 'reject', 'unknown', 'cancel', 'partial']) {
    const gate = Promise.withResolvers()
    const controller = new AbortController()
    const sent = []
    h.kernel.onebot.sendMessage = async (to, wire) => {
      sent.push(wire)
      if (sent.length === 1) {
        await gate.promise
        if (mode === 'reject') throw Object.assign(Error('拒绝'), { code: 'delivery_rejected', deliveryOutcome: 'rejected' })
        if (mode === 'unknown') return null
        if (mode === 'cancel') controller.abort()
      }
      if (mode === 'partial' && sent.length === 2) return null
      return sent.length
    }
    const result = h.kernel.deliver('private:' + ADMIN_QQ, '先发第一条。接着第二条。最后第三条。',
      { fromTool: true, signal: controller.signal })
    await waitFor(() => sent.length > 0)
    await sleep(20)
    assert.equal(sent.length, 1)
    gate.resolve()
    if (mode === 'ok') assert.deepEqual((await result).messageIds, [1, 2, 3])
    else await assert.rejects(result, err => ['cancel', 'partial'].includes(mode)
      ? err.deliveryOutcome === 'partial' && err.confirmedMessageIds.length === 1 : true)
    assert.equal(sent.length, mode === 'ok' ? 3 : mode === 'partial' ? 2 : 1)
  }
})
