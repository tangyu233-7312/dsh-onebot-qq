import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bootKernel, emitRaw, groupAtEvent, privateEvent, MEMBER_QQ } from './helpers.mjs'

test('/voice 经真实入站管线返回状态或权限拒绝，均不进入模型', async (t) => {
  const h = await bootKernel({ config: {
    pacing: { merge: { enabled: false } },
    outbound: { longForwardThreshold: 10000 },
    pluginConfig: {
      'voice': { enabled: true, ttsEnabled: false, singEnabled: false },
      'link-parser': { enabled: false },
      'persona-voice': { splitReplyEnabled: false },
    },
  } })
  t.after(() => h.dispose())
  const cases = [
    { label: '主人群聊', raw: groupAtEvent({ text: '/voice', at: false }), expected: /语音输出：关｜唱歌：关/ },
    { label: '主人私聊', raw: privateEvent({ text: '/voice', messageId: 6002 }), expected: /语音输出：关｜唱歌：关/ },
    { label: '普通群员', raw: groupAtEvent({ text: '/voice', userId: MEMBER_QQ, at: false, messageId: 5003 }), expected: /只有主人/ },
  ]
  for (const c of cases) {
    await t.test(c.label, async () => {
      h.sent.length = 0
      h.ctx._prompts.length = 0
      await emitRaw(h.kernel, c.raw)
      assert.equal(h.sent.length, 1, '必须投递且只投递一条回执')
      assert.match(String(h.sent[0].wire), c.expected)
      assert.equal(h.ctx._prompts.length, 0, '状态命令及权限拒绝不能漏入模型')
    })
  }
})
