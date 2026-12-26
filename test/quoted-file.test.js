import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bootKernel, emitRaw, groupAtEvent, privateEvent, ADMIN_QQ, GROUP_ID, MEMBER_QQ } from './helpers.mjs'

test('文件群聊须引用加原生@，私聊仅须引用，协议须证明同会话', async t => {
  for (const c of [
    { label: '同群引用和原生 @', group: true, ok: true },
    { label: '主人私聊仅引用即可', at: false, ok: true },
    { label: '普通用户私聊仅引用即可', at: false, userId: MEMBER_QQ, ok: true },
    { label: 'all 策略仍须引用和原生 @', group: true, policy: 'all', ok: true },
    { label: '仅处理被引文件而非当前附件', group: true, direct: true, ok: true },
    { label: '群仅引用不 @', group: true, at: false },
    { label: '只有 @ 无引用', group: true, quote: false, direct: true },
    { label: '私聊直接附件拒绝', quote: false, direct: true },
    { label: '文本伪 @ 拒绝', group: true, at: false, fakeAt: true },
    { label: '@ 其他人拒绝', group: true, at: false, otherAt: true },
    { label: 'all 策略不豁免主人无引用附件', policy: 'all', quote: false, direct: true },
    { label: '跨群引用拒绝', group: true, origin: { message_type: 'group', group_id: GROUP_ID + 1 } },
    { label: '跨私聊引用拒绝', origin: { message_type: 'private', user_id: ADMIN_QQ + 1 } },
    { label: '无归属文件拒绝', group: true, origin: {} },
    { label: '冒充群归属的私聊元数据拒绝', group: true, origin: { message_type: 'private', group_id: GROUP_ID } },
  ]) {
    await t.test(c.label, async t => {
      const h = await bootKernel({ config: { pacing: { merge: { enabled: false } },
        pluginConfig: { 'file-transfer': { downloadPolicy: c.policy || 'woken' }, 'link-parser': { enabled: false } } } })
      t.after(() => h.dispose())
      const source = path.join(h.dataDir, 'input.txt')
      fs.writeFileSync(source, '合成文件：蓝鱼与白云，23+41=64')
      const privateActor = c.userId ?? ADMIN_QQ
      if (!c.group) h.kernel.onebot.friendList = async () => [{ user_id: ADMIN_QQ }, { user_id: privateActor }]
      const origin = c.origin ?? (c.group ? { message_type: 'group', group_id: GROUP_ID } : { message_type: 'private', user_id: privateActor })
      h.kernel.onebot.msgById = async () => ({ ...origin, sender: { user_id: c.group ? ADMIN_QQ : privateActor }, raw_message: '[文件消息]',
        message: [{ type: 'file', data: { name: 'quoted.txt', path: source, size: fs.statSync(source).size } }] })
      const raw = c.group
        ? groupAtEvent({ text: (c.fakeAt ? '@测试机器人 ' : '') + '读取引用文件', replyTo: c.quote === false ? null : 7001, userId: MEMBER_QQ, at: c.at !== false })
        : privateEvent({ text: '读取引用文件', userId: privateActor })
      if (!c.group) {
        if (c.quote !== false) raw.message.unshift({ type: 'reply', data: { id: '7001' } })
      }
      if (c.otherAt) raw.message.push({ type: 'at', data: { qq: '888888' } })
      if (c.direct) raw.message.push({ type: 'file', data: { name: 'current.txt', path: source } })
      await emitRaw(h.kernel, raw)
      const inbox = path.join(h.dataDir, 'qq_uploads')
      const saved = fs.existsSync(inbox) ? fs.readdirSync(inbox) : []
      assert.equal(saved.length, c.ok ? 1 : 0)
      if (!c.ok) return
      assert.match(saved[0], /quoted\.txt$/)
      const req = h.ctx._prompts[0]
      assert.ok(req, '合法请求必须进入模型')
      assert.match(JSON.stringify(req.content), /read_file/)
      h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/start' })
      h.ctx.emit('session/event', { id: req.sessionId }, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
      const read = h.ctx._registeredTools.get('mcp__qq__read_file')
      const exec = { agent: { session: { id: req.sessionId } } }
      const readPersona = h.ctx._registeredTools.get('mcp__qq__read_persona')
      assert.equal((await readPersona.execute({ which: 'md' }, exec)).ok, true)
      const file = path.join(inbox, saved[0])
      assert.match((await read.execute({ path: file }, exec)).content, /蓝鱼与白云/)
      const legacy = path.join(inbox, 'legacy.txt')
      fs.writeFileSync(legacy, '旧文件')
      await assert.rejects(read.execute({ path: legacy }, exec), /来源权限|读取许可/)
      h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/end' })
      await assert.rejects(read.execute({ path: file }, exec), /来源权限|读取许可/)
      await emitRaw(h.kernel, c.group ? groupAtEvent({ text: '继续读旧文件', messageId: 5002 }) : privateEvent({ text: '继续读旧文件', userId: privateActor, messageId: 6002 }))
      assert.equal(h.ctx._prompts.length, 2, '合法后续会话应进入新一轮，不能拿上一轮冒充新输入')
      const next = h.ctx._prompts.at(-1)
      h.ctx.emit('session/event', { id: next.sessionId }, { type: 'turn/start' })
      h.ctx.emit('session/event', { id: next.sessionId }, { type: 'user/message', data: { source: { rpcId: next.requestId } } })
      const nextExec = { agent: { session: { id: next.sessionId } } }
      assert.equal((await readPersona.execute({ which: 'md' }, nextExec)).ok, true)
      await assert.rejects(read.execute({ path: file }, nextExec), /读取许可/)
    })
  }
})

test('跨群及不明引用不能带入正文、图片或转发，缺群号只采信同群历史的原消息', async () => {
  const { appendQuotedMessage } = await import('../kernel/quoted-message.js')
  for (const mode of ['cross', 'unknown', 'same', 'fallback', 'idMismatch', 'privateSelf', 'foreignPeer']) {
    const isGroup = !['privateSelf', 'foreignPeer'].includes(mode)
    const ev = { isGroup, groupId: isGroup ? GROUP_ID : null, replyToId: -47, sender: { qq: MEMBER_QQ }, images: [], _scratch: {} }
    const onebot = { selfId: 999999,
      msgById: async () => ({ message_id: mode === 'idMismatch' ? 55 : -47,
        message_type: isGroup ? 'group' : 'private',
        group_id: mode === 'cross' ? GROUP_ID + 1 : ['same', 'idMismatch'].includes(mode) ? GROUP_ID : undefined,
        sender: { user_id: 999999 }, target_id: mode === 'foreignPeer' ? ADMIN_QQ : MEMBER_QQ,
        message: [{ type: 'text', data: { text: '反查正文' } }, { type: 'image', data: { file: 'fixture.png' } },
          { type: 'forward', data: { id: 'fixture' } }] }),
      groupHistory: async () => mode === 'unknown' ? [] : [{ message_id: -47, message: '本群已核实' }],
    }
    await appendQuotedMessage(ev, { onebot })
    const allowed = ['same', 'privateSelf'].includes(mode)
    assert.equal(ev.images.length, Number(allowed))
    assert.equal(ev._scratch.replyForwards?.length || 0, Number(allowed))
    assert.equal(Boolean(ev._scratch.quoteText?.includes('反查正文')), allowed)
    assert.equal(Boolean(ev._scratch.quoteText?.includes('本群已核实')), mode === 'fallback')
  }
})

test('私聊引用本机消息缺收件人时，只能由近期已确认回执补足归属，不能覆盖协议明确给出的目标', async () => {
  const { OneBotAdapter } = await import('../kernel/onebot-adapter.js')
  const { loadQuotedMessage } = await import('../kernel/quoted-message.js')
  const bot = new OneBotAdapter({ selfId: 999999, httpUrl: 'http://localhost' })
  const msg = { message_type: 'private', message_id: -32, sender: { user_id: bot.selfId }, message: '本机消息' }
  bot._post = async action => ({ status: 200, data: { status: 'ok', retcode: 0,
    data: action === 'get_msg' ? msg : { message_id: -32 } } })
  const lookup = qq => loadQuotedMessage({ sender: { qq }, isGroup: false, replyToId: -32 }, bot)
  assert.equal(await lookup(MEMBER_QQ), null)
  await bot.sendMessage('private:' + MEMBER_QQ, msg.message)
  assert.equal((await lookup(MEMBER_QQ)).message, msg.message)
  assert.equal(await lookup(ADMIN_QQ), null)
  msg.target_id = ADMIN_QQ
  assert.equal(await lookup(MEMBER_QQ), null)
})
