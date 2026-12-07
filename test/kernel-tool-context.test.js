import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bootKernel, ADMIN_QQ, GROUP_ID } from './helpers.mjs'

test('消息工具只能从宿主已绑定且未结束的会话发信，target不能提供身份', async t => {
  const h = await bootKernel({ config: { pluginConfig: { 'persona-voice': { splitReplyEnabled: false } } } })
  t.after(() => h.dispose())
  const masterKey = 'private:' + ADMIN_QQ, groupKey = 'group:' + GROUP_ID
  const master = { chatKey: masterKey, isMaster: true }
  h.kernel.activeTurns.set(masterKey, master)
  h.kernel.turnBySession.set('master', master)
  h.kernel.turnBySession.set('group', { chatKey: groupKey, isMaster: false })
  h.kernel.turnBySession.set('finished', { ...master, _finished: true })
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  const execution = id => ({ agent: { session: { id } } })
  for (const exec of [undefined, execution('unknown'), execution('finished')]) {
    await assert.rejects(send.execute({ target: masterKey, text: '不能借身份发出' }, exec), /可信当前会话/)
  }
  assert.equal(h.sent.length, 0)
  const sameGroup = await send.execute({ target: masterKey, text: '仍在真实当前群' }, execution('group'))
  assert.equal(sameGroup.target, groupKey)
  const visit = await send.execute({ target: groupKey, text: '主人私聊正常串门' }, execution('master'))
  assert.equal(visit.target, groupKey)
  assert.equal(h.sent.length, 2)
})
