import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bootKernel, emitRaw, groupAtEvent, GROUP_ID, MEMBER_QQ } from './helpers.mjs'

async function receive(t, write, config = {}) {
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false } }, pluginConfig: config } })
  t.after(() => h.dispose())
  const source = path.join(h.dataDir, 'input.log')
  write(source)
  h.kernel.onebot.msgById = async () => ({ message_type: 'group', group_id: GROUP_ID, sender: { user_id: MEMBER_QQ },
    message: [{ type: 'file', data: { name: 'test.log', path: source, file_size: '1' } }] })
  await emitRaw(h.kernel, groupAtEvent({ replyTo: 401, messageId: 402, userId: MEMBER_QQ, text: '看下文件末尾' }))
  const req = h.ctx._prompts[0]
  const session = { id: req.sessionId }
  h.ctx.emit('session/event', session, { type: 'turn/start' })
  h.ctx.emit('session/event', session, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
  const inbox = path.join(h.dataDir, 'qq_uploads')
  const files = fs.readdirSync(inbox).map(name => path.join(inbox, name))
  const read = (args, opts = {}) => h.ctx.dispatchTool('mcp__qq__read_file', { path: files[0], ...args }, { agent: { session }, ...opts })
  return { ...h, read, files, session }
}

test('超过 16 MiB 的日志按行、按尾部和最近命中取段，不把未扫描范围当成查无结果', async t => {
  const h = await receive(t, file => {
    fs.writeFileSync(file, '第一行\n早期命中\n')
    const part = '很长'.repeat(32768)
    for (let i = 0; i < 90; i++) fs.appendFileSync(file, part)
    fs.appendFileSync(file, '\n报错前\r\n失败一\r\n失败二\r\n报错后\n')
  }, { 'file-read': { scanMB: 1 } })
  assert.ok(fs.statSync(h.files[0]).size > 16 * 1048576)
  assert.match((await h.read({ offset: 2, limit: 1 })).content, /2\| 早期命中/)
  const end = await h.read({ tail: 2 })
  assert.ok(end.scannedBytes <= 65536)
  assert.match(end.content, /尾2\| 失败二\n\s*尾1\| 报错后$/)
  const found = await h.read({ find: '失败', limit: 2, context: 1 })
  assert.equal(found.matches, 2)
  assert.deepEqual(found.content.split('\n').map(line => line.slice(-3).trim()), ['报错前', '失败一', '失败二', '报错后'])
  const missing = await h.read({ find: '早期命中' })
  assert.equal(missing.matches, 0)
  assert.equal(missing.partial, true)
  assert.equal(missing.scannedBytes, 1048576)
  assert.match(missing.message, /扫描上限/)
  await assert.rejects(h.read({ find: '失败', offset: 2 }), /offset/)
  await assert.rejects(h.read({ tail: 1 }, { signal: AbortSignal.abort() }), /abort/i)
  await emitRaw(h.kernel, { post_type: 'notice', notice_type: 'group_recall',
    group_id: GROUP_ID, user_id: MEMBER_QQ, message_id: 401 })
  await assert.rejects(h.read({ tail: 1 }), /许可/)
})

test('整行远超输出预算时仍能查跨块文字，UTF-8 边界、普通凭据和尾部换行安全处理', async t => {
  const h = await receive(t, file => {
    // 倒数第 64 KiB 边界在“错”的第二个字节。
    const tail = '\npassword=mock-value\n结束\n'
    fs.writeFileSync(file, '前言\n' + '🧪'.repeat(20000) + '找到错误' + 'z'.repeat(65536 - 5 - Buffer.byteLength(tail)) + tail)
  }, { 'file-read': { maxChars: 1000 } })
  const hit = await h.read({ find: '找到错误', context: 1 })
  assert.match(hit.content, /前言.*\n.*找到错误.*\n.*已隐去/s)
  assert.doesNotMatch(hit.content, /mock-value|\uFFFD/)
  assert.equal(hit.content.isWellFormed(), true)
  assert.ok(hit.truncated && hit.content.length <= 1000)
  const body = await h.read({ offset: 2 })
  assert.ok(body.truncated && body.content.length <= 1000 && body.content.isWellFormed())
  fs.appendFileSync(h.files[0], '来源已更改')
  await assert.rejects(h.read({ find: '错误' }), /权限|许可/)
})

test('收件流按实际大小停止，不留下未获授权的半个文件', async t => {
  const h = await receive(t, file => fs.writeFileSync(file, Buffer.alloc(1048577)), { 'file-transfer': { maxFileMB: 1 } })
  assert.deepEqual(h.files, [])
  assert.match(JSON.stringify(h.ctx._prompts[0].content), /超过上限/)
})

test('凭据先按整行遮蔽，再取命中片段、上下文和尾部，跨块字段或未扫描的行首都不能漏值', async t => {
  const h = await receive(t, file => {
    const ending = '; sid=DEMO; 失败\n'
    const split = 'Cookie: note=' + 'x'.repeat(65536 - Buffer.byteLength('kie: note=' + ending)) + ending
    fs.writeFileSync(file, 'Cookie: note=' + 'x'.repeat(1100000) + '; sid=DEMO; 长行\n'
      + 'Cookie: note=' + 'x'.repeat(240) + ending + split)
  }, { 'file-read': { maxChars: 1000, scanMB: 1 } })
  for (const args of [{ find: '失败', context: 1 }, { find: '长行' }, { tail: 1 }]) {
    const result = await h.read(args)
    assert.match(result.content, /已隐去/)
    assert.doesNotMatch(result.content, /DEMO/)
  }
})

test('群里插话加入另一位发言人，只有实际引用消息的请求号能继续读取原文件', async t => {
  const h = await receive(t, file => fs.writeFileSync(file, 'test error'))
  await emitRaw(h.kernel, groupAtEvent({ messageId: 403, text: '下一件事' }))
  h.ctx.emit('session/event', h.session, { type: 'user/message', data: { source: { rpcId: h.ctx._prompts.at(-1).requestId } } })
  await assert.rejects(h.read({ tail: 1 }), /request_id/)
  await assert.rejects(h.read({ find: 'error', request_id: '403' }), /读取许可/)
  assert.equal((await h.read({ find: 'error', request_id: '402' })).matches, 1)
})
