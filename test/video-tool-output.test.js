import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bootKernel, ADMIN_QQ } from './helpers.mjs'

test('观看及查历史的原生工具回执带图片，关闭画面与附件失败如实降级', async t => {
  const h = await bootKernel({ config: { pluginConfig: { 'video-wander': { enabled: true, autoEnabled: false, sidecarUrl: 'http://127.0.0.1:3972' } } } })
  t.after(() => h.dispose())
  const frame = path.join(h.dataDir, 'frame.jpg')
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
  fs.writeFileSync(frame, bytes)
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async () => ({ ok: true, async json() {
    return { ok: true, title: '测试视频', durationSec: 90, frames: [{ path: frame, sec: 1 }, { path: frame, sec: 2 }],
      subtitleStatus: 'available', subtitle: { text: '测试字幕', chars: 4, lines: 1 } }
  } })
  const saved = []
  let refuse = false
  const get = h.ctx.get.bind(h.ctx)
  h.ctx.get = name => name === 'attachments' ? {
    async saveImages(inputs) {
      if (refuse === 'partial') return inputs.map((_, i) => i ? null : { attachmentId: 'incomplete' })
      if (refuse) throw new Error('测试图片限额')
      saved.push(...inputs)
      return inputs.map((im, i) => ({ attachmentId: 'fixture-image-' + i, mediaType: im.mediaType,
        bytes: im.data.byteLength, width: 1, height: 1, name: im.name }))
    },
  } : get(name)
  const sid = 'video-output-session'
  h.kernel.turnBySession.set(sid, { chatKey: 'private:' + ADMIN_QQ, isMaster: true })
  const exec = { agent: { session: { id: sid } } }
  const now = h.ctx._registeredTools.get('mcp__qq__watch_now')
  const read = h.ctx._registeredTools.get('mcp__qq__watch_read')
  const args = { url: 'BV1xx411c7mD' }
  const watched = await now.execute(args, exec)
  const content = now.output.render(args, watched)
  assert.equal(content.filter(p => p.type === 'image').length, 2, '同一个工具结果必须含真图片，不能等下一轮prompt')
  assert.deepEqual(saved.map(im => im.name), ['frame@1s', 'frame@2s'])
  assert.ok(saved.every(im => Buffer.from(im.data).equals(bytes)))
  assert.match(content[0].text, /测试字幕/)
  assert.equal(content[0].text.includes(bytes.toString('base64')), false)
  assert.equal(h.ctx._prompts.length, 0, '工具调用不伪造用户消息或另外唤醒模型')

  const recalled = await read.execute({ bvid: args.url }, exec)
  const historyContent = read.output.render({}, recalled)
  assert.equal(historyContent.filter(p => p.type === 'image').length, 2, '历史图片同样必须经过原生渲染')
  assert.match(historyContent[0].text, /测试字幕/)
  assert.doesNotMatch(historyContent[0].text, /fixture-image-|framesDir|video-wander|video-output-session/)
  assert.equal(JSON.parse(historyContent[0].text).visualStatus, 'available')
  const textOnly = await read.execute({ bvid: args.url, frames: '0' }, exec)
  assert.equal(read.output.render({}, textOnly).some(p => p.type === 'image'), false)
  assert.equal(textOnly.visualStatus, 'not_requested')
  assert.equal(textOnly.items[0].recordedFrames, 2)
  assert.match(textOnly.note, /未.*核验.*省略 frames/)

  refuse = true
  const failed = await now.execute(args, exec)
  const failure = now.output.render(args, failed)
  assert.equal(failure.some(p => p.type === 'image'), false)
  assert.match(failure[0].text, /画面未送达/)
  assert.equal(JSON.parse(failure[0].text).visualStatus, 'unavailable')
  assert.doesNotMatch(failure[0].text, /测试图片限额/)
  assert.doesNotMatch(failure[0].text, /画面已经给你了/)
  assert.match(failure[0].text, /测试字幕/)
  assert.equal(failure[0].text.includes(bytes.toString('base64')), false)

  refuse = 'partial'
  const partial = await read.execute({ bvid: args.url }, exec)
  assert.equal(partial.visualStatus, 'unavailable', '附件数量相同但引用缺失，不能宣称画面已返回')
  assert.equal(read.output.render({}, partial).some(p => p.type === 'image'), false)
  refuse = false
  const latest = await read.execute({ bvid: args.url }, exec)
  for (const file of latest.items[0].frames) fs.truncateSync(file.path)
  const unreadable = await read.execute({ bvid: args.url }, exec)
  assert.equal(unreadable.visualStatus, 'unavailable')
  assert.match(unreadable.items[0].frameNote, /读取失败/)
  for (const file of latest.items[0].frames) fs.unlinkSync(file.path)
  const unchecked = await read.execute({ bvid: args.url, frames: 'false' }, exec)
  assert.equal(unchecked.visualStatus, 'not_requested')
  assert.equal(unchecked.items[0].recordedFrames, 2, '文字查询只报告档案留存数，文件是否仍可读要看实际图片回执')
  const missing = await read.execute({ bvid: args.url }, exec)
  assert.equal(missing.visualStatus, 'unavailable')
  assert.equal(read.output.render({}, missing).some(p => p.type === 'image'), false)
  assert.match(JSON.stringify(missing), /未找到当次保存画面/)
})
