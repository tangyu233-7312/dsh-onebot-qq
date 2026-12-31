import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { getSharp } from '../kernel/image-resize.js'
import { fromOneBotFileRef } from '../platform/cq-file.js'
import { bootKernel, createMockCtx, emitRaw, groupAtEvent, privateEvent, waitFor, ADMIN_QQ, MEMBER_QQ, GROUP_ID } from './helpers.mjs'

const sharp = getSharp()
const tool = 'mcp__qq__send_image'
const sample = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL9WQAAAABJRU5ErkJggg==', 'base64')
async function draw() {
  if (!sharp) return sample
  const create = { width: 900, height: 600, channels: 3, background: 'white' }
  const blue = await sharp({ create: { ...create, width: 300, height: 200, background: 'blue' } }).png().toBuffer()
  return sharp({ create }).composite([{ input: blue, top: 400, left: 600 }]).png().toBuffer()
}
async function fixture(t, { group = false, config = {}, fallback = false, bytes, save } = {}) {
  const ctx = createMockCtx()
  const saved = [], sent = []
  const get = ctx.get.bind(ctx)
  ctx.get = name => name === 'llm' ? { async resolveModelInfo() { return { inputModalities: ['text', 'image'] } } }
    : name === 'attachments' ? { async saveImages([image]) {
      saved.push(image)
      if (save) return save()
      const { width, height } = await sharp(image.data).metadata()
      return [{ attachmentId: 'saved-crop', mediaType: image.mediaType, bytes: image.data.length, width, height }]
    } } : get(name)
  ctx.sessionController.projections = async () => ({ kind: 'sequenced',
    values: { modelSelection: { next: { provider: 'mock', model: 'mock' } } } })
  const h = await bootKernel({ ctx, config: { pacing: { merge: { enabled: false } }, ...config } })
  t.after(() => h.dispose())
  const src = path.join(h.dataDir, 'input.png')
  fs.writeFileSync(src, bytes ?? await draw())
  const target = group ? 'group:' + GROUP_ID : 'private:' + ADMIN_QQ
  const message = group ? groupAtEvent({ userId: MEMBER_QQ, messageId: 310 }) : privateEvent({ messageId: 310 })
  message.message.push({ type: 'image', data: { file: src } })
  h.kernel.onebot.sendMedia = async (target, wire) => {
    const file = fromOneBotFileRef(/\[CQ:image,file=([^\]]+)/.exec(wire)[1])
    sent.push({ target, wire, file, bytes: fs.readFileSync(file) })
    return 9001
  }
  if (fallback) ctx.setPromptHandler(req => {
    if (req.content.some(part => part.type === 'image')) throw new Error('MODEL_DOES_NOT_SUPPORT_IMAGES')
  })
  await emitRaw(h.kernel, message)
  const req = ctx._prompts.at(-1)
  const file = /\[图: ([^\]]+)\]/.exec(req.content[0].text)[1]
  const session = { id: req.sessionId }
  ctx.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  const consume = () => ctx.emit('session/event', session, { type: 'user/message', data: { source: { rpcId: ctx._prompts.at(-1).requestId } } })
  consume()
  const call = (args, extra = {}) => ctx.dispatchTool(tool, { file, target, ...args }, { agent: { session }, ...extra })
  return { ...h, file, src, target, sent, saved, call, consume }
}

test('九宫格局部只走 DSH 图片块，圈图保留原画面并且只发一次', async t => {
  const h = await fixture(t)
  const result = await h.call({ zoom: '9' })
  assert.equal(h.sent.length, 0)
  if (!sharp) {
    assert.equal(result.ok, false)
    assert.equal((await h.call({ mark: '1' })).ok, false)
    assert.equal(h.sent.length, 0)
    return
  }
  assert.equal(result.ok, true)
  assert.equal(result.sent, false)
  const [text, picture] = h.ctx._registeredTools.get(tool).output.render({}, result)
  assert.doesNotMatch(text.text, /saved-crop|jpeg|incoming/)
  assert.equal(picture.type, 'image')
  assert.equal(picture.attachment.attachmentId, 'saved-crop')
  assert.deepEqual([picture.attachment.width, picture.attachment.height], [600, 400])
  const stats = await sharp(h.saved[0].data).stats()
  assert.ok(stats.channels[0].mean < 3 && stats.channels[2].mean > 252)
  assert.equal((await h.call({ zoom: '0,0,500,500' })).ok, true)
  assert.equal((await h.call({ zoom: '2' })).ok, false)
  const mark = await h.call({ mark: '1;500,500,200,200', text: '看这里' })
  assert.match(mark.qqDelivery, /媒体已确认/)
  assert.equal(mark.messageId, 9001)
  assert.equal((await h.call({ mark: '1' })).ok, false)
  assert.equal(h.sent.length, 1)
  const [{ file, bytes, target, wire }] = h.sent
  assert.equal(target, h.target)
  assert.match(wire, /^看这里 \[CQ:image/)
  assert.equal(fs.existsSync(file), false)
  const { info, data } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual([info.width, info.height], [900, 600])
  const pixel = (x, y) => [...data.subarray((y * 900 + x) * 3, (y * 900 + x) * 3 + 3)]
  for (const [x, y] of [[299, 100], [630, 360]]) {
    const [red, green] = pixel(x, y)
    assert.ok(red > 185 && green < 100, '两处标注都应为红圈')
  }
  assert.ok(pixel(700, 500)[2] > 250 && pixel(700, 500)[0] < 3)
  assert.deepEqual(fs.readFileSync(h.file), fs.readFileSync(h.src))
})

test('越界、错误来源、混群、重选发起人、撤回和取消均不能借本轮素材发图', async t => {
  const h = await fixture(t, { group: true })
  for (const mark of ['6,7,998,9', '0', '', '1,2,0,3', '-1', '<script>']) {
    await assert.rejects(h.call({ mark }), /九宫格/)
  }
  for (const args of [{ mark: '1', zoom: '1' }, { mark: '5', file: h.src }, { mark: '3', target: 'private:10001' }])
    assert.equal((await h.call(args)).ok, false)
  assert.equal((await h.call({ mark: '1' }, { signal: AbortSignal.abort() })).ok, false)
  await emitRaw(h.kernel, groupAtEvent({ messageId: 311, userId: ADMIN_QQ, text: '插一句' }))
  h.consume()
  await assert.rejects(h.call({ zoom: '1' }), /request_id/)
  assert.equal((await h.call({ mark: '3', request_id: '311' })).ok, false)
  if (sharp) assert.equal((await h.call({ zoom: '2', request_id: '310' })).ok, true)
  await emitRaw(h.kernel, { post_type: 'notice', notice_type: 'group_recall',
    group_id: GROUP_ID, user_id: MEMBER_QQ, message_id: 310 })
  assert.equal((await h.call({ mark: '2', request_id: '310' })).ok, false)
  assert.equal(h.sent.length, 0)
})

test('附件降级和换图不放行，纯文字会话也不能靠提示里的路径派生图片', async t => {
  const h = await fixture(t, { fallback: true })
  assert.equal(h.ctx._prompts.at(-1).content.some(p => p.type === 'image'), false)
  assert.equal((await h.call({ mark: '9' })).ok, false)
  assert.equal((await h.call({ zoom: '9' })).ok, false)
  const changed = await fixture(t)
  fs.writeFileSync(changed.file, sample)
  assert.equal((await changed.call({ mark: '9' })).ok, false)
  assert.equal(changed.sent.length + h.sent.length, 0)
})

test('局部附件超时或被拒收只降级，不把文件路径冒充图片，也不向 QQ 发送', async t => {
  if (!sharp) return t.skip('需要宿主 sharp')
  let calls = 0
  const h = await fixture(t, { group: true, config: { groupBehavior: { [GROUP_ID]: { image: 'off' } } },
    save: async () => {
      if (++calls === 1) throw new Error('宿主拒绝，错误不转发')
      return new Promise(() => {})
    } })
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  const timeLimit = new AbortController()
  t.mock.method(AbortSignal, 'timeout', ms => ms === 8000 ? timeLimit.signal : timeout(ms))
  for (let i = 0; i < 2; i++) {
    const pending = h.call({ zoom: '9' })
    if (i) {
      await waitFor(() => calls === 2)
      timeLimit.abort(new DOMException('超时', 'TimeoutError'))
    }
    const result = await pending
    assert.equal(result.ok, false)
    assert.doesNotMatch(JSON.stringify(result), /错误不转发|incoming|attachmentId/)
  }
  assert.equal(calls, 2)
  t.mock.restoreAll()
  assert.equal((await h.call({ mark: '5' })).ok, false)
  assert.equal(h.sent.length, 0)
})

test('长图局部取足分辨率，超像素预算的输入不得原图回退', async t => {
  if (!sharp) return t.skip('需要宿主 sharp')
  const make = height => sharp({ create: { width: 200, height, channels: 3, background: 'white' } }).png().toBuffer()
  const h = await fixture(t, { bytes: await make(12000), config: { pluginConfig: { 'file-transfer': { zoomSide: 512 } } } })
  const result = await h.call({ zoom: '0,900,1000,100' })
  assert.equal(result.preview.height, 512)
  assert.equal((await h.call({ zoom: '0,995,1000,5' })).preview.height, 120)
  const tall = await fixture(t, { bytes: await make(24001) })
  assert.equal((await tall.call({ mark: '5' })).ok, false)
  assert.equal(tall.sent.length, 0)
})

test('圈图未确认时不重试，延迟核验期间关闭权限则不送协议端', async t => {
  if (!sharp) return t.skip('需要宿主 sharp')
  const h = await fixture(t)
  let attempts = 0
  h.kernel.onebot.sendMedia = async () => { attempts++; return null }
  await assert.rejects(h.call({ mark: '5' }), /未确认/)
  assert.equal((await h.call({ mark: '5' })).ok, false)
  assert.equal(attempts, 1)
  const stopped = await fixture(t)
  const task = stopped.call({ mark: '5' })
  stopped.kernel.plugins.find(p => p.id === 'file-transfer').cfg.markEnabled = false
  assert.equal((await task).ok, false)
  assert.equal(stopped.sent.length, 0)
})
