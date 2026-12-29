/**
 * test/imagegen-draw-command.test.js — /draw 命令（2026-12-01）
 *
 * 覆盖的公开行为：
 *   1. 群聊没 @ 本机 → 静默拦掉（不回复、不进模型、不画图）
 *   2. 群聊 @ 本机 → 文生图，且**不进模型**（没有 prompt 提交、不建会话）
 *   3. 私聊不用 @
 *   4. 命令带附图 / 引用机器人上一张 → 走 /images/edits（图生图）
 *   5. 引用取不到 → 回一句提示，不生成、不降级成文生图
 *   6. /draw 关掉 → 静默失效
 *   7. 权限：drawPermission=master 时群友被拒
 *   8. 冷却：群友第二张被挡；主人连画两次都放行，且不刷新群友冷却
 *   9. 忙碌锁：上一张没画完时第二张直接回"画不过来"
 *
 * 为什么要这些：命令的全部价值就是"不经过模型 + 不误触发"，
 * 所以每个用例都断言 model（ctx._prompts / _sessions）没被碰。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { bootKernel, emitRaw, groupAtEvent, privateEvent, ADMIN_QQ, MEMBER_QQ, GROUP_ID } from './helpers.mjs'
import { createEvent, createTurnContext } from '../contracts.js'
import { turnStore } from '../kernel/state-pipeline.js'
import { DeliveryError } from '../kernel/onebot-adapter.js'
import { collectSchema } from '../admin/schema.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL9WQAAAABJRU5ErkJggg==',
  'base64',
)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 假生图站点：/images/generations 与 /images/edits 都回一张 1x1 PNG；另外提供 /ref.png */
async function fakeStation({ delayMs = 0, fail = false } = {}) {
  const hits = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const raw = Buffer.concat(chunks)
      hits.push({ url: req.url, type: String(req.headers['content-type'] || ''), body: raw.toString('latin1'), text: raw.toString('utf8') })
      if (String(req.url).endsWith('/ref.png')) {
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(PNG)
        return
      }
      if (delayMs) await sleep(delayMs)
      if (fail) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'fixture unavailable' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return {
    hits,
    root: `http://127.0.0.1:${port}`,
    base: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((r) => server.close(r)),
  }
}

async function boot(t, station, { imagegen = {}, config = {} } = {}) {
  const h = await bootKernel({
    config: {
      credentials: { gptImage: { protocol: 'openai-images', baseUrl: station.base, apiKey: 'YOUR_IMAGE_KEY', model: 'test-image' } },
      pluginConfig: {
        'link-parser': { enabled: false },
        imagegen: { cooldownMs: 60, ...imagegen },
      },
      ...config,
    },
  })
  t.after(() => h.dispose())
  return h
}

const gens = (station) => station.hits.filter((x) => String(x.url).endsWith('/images/generations'))
const edits = (station) => station.hits.filter((x) => String(x.url).endsWith('/images/edits'))
const medias = (h) => h.sent.filter((s) => s.kind === 'media')

/** 群消息 + 附图（图在正文之前） */
function groupDrawWithImage(text, url) {
  const ev = groupAtEvent({ text, at: true })
  ev.message.splice(2, 0, { type: 'image', data: { url, file: 'ref.png', sub_type: 0 } })
  return ev
}

test('DRAW-1 群里没 @ 本机：静默拦掉，不回复、不进模型、不画图', async (t) => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station)

  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 一只猫', at: false, userId: MEMBER_QQ }))

  assert.equal(station.hits.length, 0, '不该请求生图接口')
  assert.equal(medias(h).length, 0, '不该发图')
  assert.equal(h.sent.length, 0, '不该有任何回复')
  assert.equal(h.ctx._prompts.length, 0, '不该进模型')
  assert.equal(h.ctx._sessions.size, 0, '不该建会话')
})

test('分群关闭生图时主人也不能用 /draw，未提及仍静默，其他群沿用全局', async t => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station, { config: { groupBehavior: { [GROUP_ID]: { image: 'off' } } } })
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 原样', at: false, messageId: 1 }))
  assert.equal(h.sent.length, 0)
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 原样', messageId: 2 }))
  assert.match(h.sent.at(-1).wire, /本群已关闭生图/)
  assert.equal(station.hits.length, 0)
  await emitRaw(h.kernel, { ...groupAtEvent({ text: '/draw 原样', messageId: 3 }), group_id: GROUP_ID + 1 })
  assert.equal(gens(station).length, 1)
  assert.equal(medias(h)[0].target, `group:${GROUP_ID + 1}`)
})

test('DRAW-2 群里 @ 本机：文生图，提示词原样发出去，不进模型', async (t) => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station)

  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 一只猫', at: true, userId: ADMIN_QQ }))

  assert.equal(gens(station).length, 1, '应该打一次 /images/generations')
  assert.equal(edits(station).length, 0, '不该走 edits')
  const body = JSON.parse(gens(station)[0].text)
  assert.equal(body.prompt, '一只猫', '提示词应原样（不经过模型改写）')
  assert.equal(body.size, '1024x1024', '没参考图时用 drawSize 默认值')
  assert.equal(medias(h).length, 1, '应该发出一张图')
  assert.equal(h.ctx._prompts.length, 0, '不该把消息交给模型')
  assert.equal(h.ctx._sessions.size, 0, '不该建会话')
})

test('生图确认投递后只有同一人能用“你刚才画的那张图”追问，不会重画', async t => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station, { config: { pacing: { merge: { enabled: false } } } })
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 一只猫', messageId: 75 }))
  let reads = 0
  h.kernel.onebot.msgById = async message_id => {
    reads++
    return { message_id, group_id: GROUP_ID, sender: { user_id: h.kernel.onebot.selfId },
      message: [{ type: 'image', data: { url: station.root + '/ref.png' } }] }
  }
  for (const [i, userId] of [MEMBER_QQ, ADMIN_QQ].entries()) {
    await emitRaw(h.kernel, groupAtEvent({ text: '你刚才画的那张图里有什么', messageId: 76 + i, userId }))
    assert.equal(reads, i)
    assert.equal(h.ctx._prompts[i].content.filter(p => p.type === 'image').length, i)
  }
  assert.match(h.ctx._prompts[1].content[0].text, /机器人成品图消息\d+第1张已加载/)
  assert.equal(gens(station).length, 1)
})

for (const [outcome, receipt] of [['sent', '已发送'], ['missing', '投递未确认'], ['rejected', '投递被拒绝']]) {
  test('生成失败只尝试一次代答，工具和任务均按失败通知回执标明' + receipt, async t => {
    const station = await fakeStation({ fail: true })
    t.after(() => station.close())
    const h = await boot(t, station)
    let attempts = 0
    h.kernel.onebot.sendMessage = async () => {
      attempts++
      if (attempts % 2 === 1) return 400 + attempts // 开始提示成功，不得用它代替末条通知回执
      if (outcome === 'rejected') throw new DeliveryError('模拟拒绝', { outcome })
      return outcome === 'sent' ? -400 - attempts : 0
    }
    const target = 'group:' + GROUP_ID
    const tool = h.kernel.toolDefs.get('generate_image')
    await assert.rejects(() => turnStore.run({ chatKey: target, isMaster: true },
      () => tool.execute({ prompt: '一只猫', target })), error => {
      assert.ok(error.message.includes('失败提示：' + receipt))
      if (outcome !== 'sent') assert.doesNotMatch(error.message, /已把原因发到对话里/)
      return true
    })
    await emitRaw(h.kernel, groupAtEvent({ text: '/draw 一只猫', messageId: 88 }))
    assert.equal(h.kernel.shared.drawJobs()[0].state, outcome === 'sent' ? '生图失败，提示已发送' : receipt)
    assert.equal(attempts, 4)
    assert.equal(gens(station).length, 2)
    assert.equal(medias(h).length, 0)
  })
}

test('DRAW-3 私聊不需要 @', async (t) => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station)
  h.kernel.onebot.friendList = async () => [{ user_id: MEMBER_QQ }]

  await emitRaw(h.kernel, privateEvent({ text: '/draw 猫', userId: MEMBER_QQ }))

  assert.equal(gens(station).length, 1)
  assert.equal(medias(h).length, 1)
  assert.equal(h.ctx._prompts.length, 0)
})

test('私聊门禁在生成期间确认不是好友，成品和失败提示均不再发出', async t => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station)
  await emitRaw(h.kernel, privateEvent({ text: '/draw 花', userId: MEMBER_QQ }))
  assert.equal(gens(station).length, 1)
  assert.equal(medias(h).length, 0)
  assert.equal(h.sent.length, 1, '只有生成开始前的回执')
})

test('DRAW-4 附图 → 图生图（/images/edits，multipart 里一张图）', async (t) => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station)

  await emitRaw(h.kernel, groupDrawWithImage('/draw 手放在胸前', `${station.root}/ref.png`))

  assert.equal(gens(station).length, 0, '不该走文生图')
  assert.equal(edits(station).length, 1, '应该走 edits')
  const hit = edits(station)[0]
  assert.match(hit.type, /multipart\/form-data/i)
  assert.match(hit.body, /name="image"/, 'multipart 里应有 image 字段')
  assert.match(hit.text, /手放在胸前/)
  assert.equal(medias(h).length, 1)
})

test('DRAW-5 引用机器人上一张 → 用本地文件当参考图（二次图生图）', async (t) => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station)
  // 固定发送回执的消息 id，便于"引用它"
  h.kernel.onebot.sendMedia = async (target, wire) => {
    h.sent.push({ kind: 'media', target, wire })
    return 900123
  }

  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 一只猫', at: true }))
  assert.equal(gens(station).length, 1)

  const quoted = groupAtEvent({ text: '/draw 手放在胸前', at: true, messageId: 7001 })
  quoted.message.splice(0, 0, { type: 'reply', data: { id: '900123' } })
  await emitRaw(h.kernel, quoted)

  assert.equal(edits(station).length, 1, '引用的那张应作为参考图')
  assert.equal(gens(station).length, 1, '不该退回文生图')
  assert.match(edits(station)[0].text, /手放在胸前/)
})

test('DRAW-6 引用取不到图 → 回提示，不生成也不降级', async (t) => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station)
  h.kernel.onebot.msgById = async () => null

  const quoted = groupAtEvent({ text: '/draw 手放在胸前', at: true })
  quoted.message.splice(0, 0, { type: 'reply', data: { id: '888888' } })
  await emitRaw(h.kernel, quoted)

  assert.equal(station.hits.length, 0, '拿不到参考图就不该开画')
  const said = h.sent.map((s) => (s.kind === 'msg' ? s.wire : '')).join(' ')
  assert.match(said, /取不到被引用的图/)
})

test('DRAW-7 drawCommand=false：命令静默失效（不回话、不画图、不进模型）', async (t) => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station, { imagegen: { drawCommand: false } })

  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 一只猫', at: true }))

  assert.equal(station.hits.length, 0)
  assert.equal(h.sent.length, 0)
  assert.equal(h.ctx._prompts.length, 0)
})

test('DRAW-8 权限：drawPermission=master 时群友被拒', async (t) => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station, { imagegen: { drawPermission: 'master' } })

  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 一只猫', at: true, userId: MEMBER_QQ }))

  assert.equal(station.hits.length, 0)
  const said = h.sent.map((s) => (s.kind === 'msg' ? s.wire : '')).join(' ')
  assert.match(said, /只有主人能用/)
})

test('DRAW-9 冷却：群友第二张被挡；主人连画两次都放行且不刷新冷却', async (t) => {
  const station = await fakeStation()
  t.after(() => station.close())
  // 冷却压到 2 秒，才能在同一用例里观察到"窗口过期"与"没被主人刷新"两件事
  const h = await boot(t, station, { imagegen: { cooldownMs: 2 } })

  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 猫', at: true, userId: MEMBER_QQ, messageId: 1 }))
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 狗', at: true, userId: MEMBER_QQ, messageId: 2 }))
  assert.equal(gens(station).length, 1, '群友第二次应被冷却挡住')
  const said = h.sent.map((s) => (s.kind === 'msg' ? s.wire : '')).join(' ')
  assert.match(said, /画不过来/)

  await sleep(2100) // 群友自己的冷却窗口过期
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 主人一', at: true, userId: ADMIN_QQ, messageId: 3 }))
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 主人二', at: true, userId: ADMIN_QQ, messageId: 4 }))
  assert.equal(gens(station).length, 3, '主人两次都应放行')

  // 关键：主人没写 lastGenAt，所以群友现在就能画（若主人刷新了冷却，这里会被挡到 t≈4s）
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 群友三', at: true, userId: MEMBER_QQ, messageId: 5 }))
  assert.equal(gens(station).length, 4, '主人没刷新冷却，群友应能直接画')
})

test('DRAW-10 忙碌锁：上一张没画完时第二张直接回"画不过来"', async (t) => {
  const station = await fakeStation({ delayMs: 300 })
  t.after(() => station.close())
  const h = await boot(t, station)

  const first = emitRaw(h.kernel, groupAtEvent({ text: '/draw 猫', at: true, userId: ADMIN_QQ, messageId: 11 }))
  await sleep(50)
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 狗', at: true, userId: ADMIN_QQ, messageId: 12 }))
  await first

  assert.equal(gens(station).length, 1, '第二张不该真的生成')
  const said = h.sent.map((s) => (s.kind === 'msg' ? s.wire : '')).join(' ')
  assert.match(said, /画不过来|仍在生成/)
  assert.equal(medias(h).length, 1)
})

test('DRAW-11 只有图没有文字：提示补需求，不下载参考图、不生成', async (t) => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station)

  await emitRaw(h.kernel, groupDrawWithImage('/draw', `${station.root}/ref.png`))

  assert.equal(station.hits.length, 0, '不该先下载参考图，更不该开画')
  const said = h.sent.map((s) => (s.kind === 'msg' ? s.wire : '')).join(' ')
  assert.match(said, /写上想改成什么样/)
})

test('DRAW-12 文字在前、图在后（正文变成 `/draw …[图片]`）也要认', async (t) => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station)

  const ev = groupAtEvent({ text: '/draw 手放在胸前', at: true })
  ev.message.push({ type: 'image', data: { url: `${station.root}/ref.png`, file: 'ref.png', sub_type: 0 } })
  await emitRaw(h.kernel, ev)

  assert.equal(edits(station).length, 1, '应走图生图')
  assert.match(edits(station)[0].text, /手放在胸前/)
  assert.doesNotMatch(edits(station)[0].text, /\[图片\]/, '提示词里不该混进 [图片] 标记')
})

test('DRAW-13 控制台：/draw 的 9 个开关在「生图」页的独立折叠块里', async (t) => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station)
  const schema = collectSchema(h.kernel, h.raw)
  const keys = [
    'imagegen.drawCommand', 'imagegen.drawRequireAt', 'imagegen.drawPermission',
    'imagegen.drawMasterNoCooldown', 'imagegen.drawImageRefs', 'imagegen.drawRefTtlMin',
    'imagegen.drawMaxPromptChars', 'imagegen.drawSize', 'imagegen.drawPromptSuffix',
  ]
  for (const key of keys) {
    const hit = schema.controls.filter((c) => c.key === key)
    assert.equal(hit.length, 1, `${key} 应唯一`)
    assert.equal(hit[0].group, '生图', key)
    assert.equal(hit[0].section, '命令 /draw', `${key} 应在独立折叠块里`)
    assert.ok(String(hit[0].hint || '').trim(), `${key} 要有说明`)
  }
  // 主块里要有一句"开关在下面折叠块"的提示，否则用户翻不到
  const info = schema.controls.find((c) => c.key === 'imagegen.drawEntryInfo')
  assert.ok(info, '缺少入口提示')
  assert.match(String(info.text || ''), /命令 \/draw/)
})

test('工具路径共用冷却，主人在群友冷却期间仍可生图', async (t) => {
  const station = await fakeStation()
  t.after(() => station.close())
  const h = await boot(t, station)
  const tool = h.kernel.toolDefs.get('generate_image')
  const draw = (isMaster) => {
    const ev = createEvent({ chatKey: 'group:123', sender: { qq: isMaster ? ADMIN_QQ : MEMBER_QQ, isMaster } })
    return turnStore.run(createTurnContext(ev), () => tool.execute({ prompt: '猫', target: ev.chatKey }))
  }
  assert.equal((await draw(false)).ok, true)
  assert.equal((await draw(false)).blocked, true)
  assert.equal((await draw(true)).ok, true)
  assert.equal((await draw(false)).blocked, true)
  assert.equal(gens(station).length, 2)
})
