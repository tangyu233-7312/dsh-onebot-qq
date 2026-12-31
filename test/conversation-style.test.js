import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { ADMIN_QQ, GROUP_ID, MEMBER_QQ, bootKernel, emitRaw, groupAtEvent, privateEvent } from './helpers.mjs'
import { renderClientPage, bootSchema, findElement, textOfNode } from './client-fixture.mjs'

async function boot(t) {
  const h = await bootKernel({ config: {
    pacing: { merge: { enabled: false } },
    pluginConfig: {
      'gate-wake': { callAckMs: 0, pokeCooldownMs: 0 },
      'persona-voice': { activePersona: '测试角色' },
      'link-parser': { enabled: false },
    },
  } })
  t.after(h.dispose)
  return h
}

test('轮换窗口可热改和关闭，群间独立，不调用模型', async t => {
  const h = await boot(t)
  t.mock.method(Math, 'random', () => 0)
  const key = 'gate-wake.lineHistorySize'
  const change = async value => assert.ok((await h.kernel.handleAdminRpc('set', { key, value })).ok)
  let messageId = 140
  const call = async (group_id = GROUP_ID) => {
    await emitRaw(h.kernel, { ...groupAtEvent({ text: '', messageId: ++messageId }), group_id })
    return h.sent.at(-1).wire.replace(/^\[CQ:reply,[^\]]+\]\s*/, '')
  }
  const first = await call()
  assert.equal(await call(GROUP_ID + 1), first)
  assert.notEqual(await call(), first)
  await change(1)
  assert.equal(await call(), first)
  await change(0)
  assert.equal(await call(), first)
  await change(12)
  assert.equal(await call(), first)
  assert.notEqual(await call(), first)
  assert.equal(h.ctx._prompts.length, 0)
})

test('戳一戳和纯呼名各自轮换，只有一句可复用，切换句池后不发送旧句', async t => {
  const h = await boot(t)
  const dir = path.join(h.dataDir, 'personas')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, '测试角色.lines.txt')
  fs.writeFileSync(file, '## callAck\n甲\n乙\n丙\n## poke\n丁\n戊\n')
  const replies = [], pokes = []
  for (let i = 0; i < 5; ++i) {
    await emitRaw(h.kernel, groupAtEvent({ text: '', messageId: 100 + i }))
    replies.push(h.sent.at(-1).wire.replace(/^\[CQ:reply,[^\]]+\]\s*/, ''))
    await emitRaw(h.kernel, { post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
      target_id: h.kernel.onebot.selfId, user_id: ADMIN_QQ, group_id: GROUP_ID })
    pokes.push(h.sent.at(-1).wire)
  }
  assert.deepEqual(replies.slice(0, 3).sort(), ['甲', '乙', '丙'].sort())
  assert.deepEqual(replies.slice(3), replies.slice(0, 2))
  assert.deepEqual(new Set(pokes), new Set(['丁', '戊']))
  assert.ok(pokes.every((item, i) => !i || item !== pokes[i - 1]))
  fs.writeFileSync(file, '## callAck\n只有一句\n')
  for (const messageId of [211, 212]) {
    await emitRaw(h.kernel, groupAtEvent({ text: '', messageId }))
    assert.match(h.sent.at(-1).wire, /只有一句/)
  }
  assert.equal(h.ctx._prompts.length, 0)
})

test('控制台添加、修改、撤销称呼，同人跨群和同群不同人均隔离，错误输入保留旧值', async t => {
  const h = await boot(t)
  const key = 'persona-voice.addresses'
  const save = (value, previous) => h.kernel.handleAdminRpc('set', { key, value, previous })
  const initial = `private ${ADMIN_QQ} 小圆\ngroup:${GROUP_ID} ${ADMIN_QQ} 圆同学`
  assert.equal((await save(initial, '')).ok, true)
  let id = 350
  async function ask(event) {
    await emitRaw(h.kernel, { ...event, message_id: ++id })
    return h.ctx._prompts.at(-1).content[0].text
  }
  assert.match(await ask(privateEvent()), /可称对方为"小圆"/)
  const answer = await ask(groupAtEvent())
  assert.match(answer, /圆同学/)
  assert.doesNotMatch(answer, /小圆/)
  for (const event of [groupAtEvent({ userId: MEMBER_QQ }), { ...groupAtEvent(), group_id: GROUP_ID + 1 }]) {
    assert.doesNotMatch(await ask(event), /圆同学|小圆/)
  }
  for (const invalid of ['private 0 甲', initial + '\n' + initial, 'private 10001 [AT:甲]', 'private 10001 ' + '甲'.repeat(25)]) {
    const result = await save(invalid).catch(error => ({ ok: false, error }))
    assert.equal(result.ok, false)
  }
  const changed = initial.replace('小圆', '圆圆')
  assert.equal((await save(changed, initial)).ok, true)
  assert.equal((await save('', initial).catch(() => ({ ok: false }))).ok, false)
  assert.match(await ask(privateEvent()), /可称对方为"圆圆"/)
  assert.equal((await save('', changed)).ok, true)
  assert.doesNotMatch(await ask(privateEvent()), /可称对方/)
})

test('称呼表单选择群和成员后再保存，表情包统计分列两类会话', async t => {
  const schema = await bootSchema(t)
  const view = renderClientPage({ tab: 'group:人设与语气', schema, click: /称呼/ })
  const find = label => findElement(view.tree, e => e.props?.['aria-label'] === label)
  for (const [label, value] of [['称呼范围', 'group'], ['称呼所在群号', '20001'], ['对方 QQ 号', '10002'], ['常用称呼', '圆同学']]) {
    find(label).props.onChange({ target: { value } })
    view.rerender()
  }
  await findElement(view.tree, e => e.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(view.requests[0].slice(1), ['set', { key: 'persona-voice.addresses', previous: '', value: 'group:20001 10002 圆同学' }])
  const stats = renderClientPage({ tab: 'group:表情包', schema, status: {
    stickerUsage: { private: { opportunities: 51, offered: 24, selected: 17, sent: 16 }, group: { sent: 9 } },
  } })
  const usage = findElement(stats.tree, e => e.props?.['aria-label'] === '表情包使用情况')
  assert.match(textOfNode(usage), /私聊.*51.*24.*17.*16.*群聊.*9/)
})
