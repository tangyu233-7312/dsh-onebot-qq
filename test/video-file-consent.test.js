import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import video from '../plugins/video-read/index.js'
import { normalizeEvent } from '../kernel/format.js'
import { renderPromptText } from '../kernel/prompt-texts.js'

const SELF = 999999, GROUP = 20001, ADMIN = 10001, MEMBER = 10002, UPLOADER = 30001
const FILE_SEGMENT = { type: 'file', data: { file: 'clip.mp4', file_id: 'fid', file_hash: 'hash', url: 'https://multimedia.nt.qq.com.cn/clip.mp4' } }

async function setup(t, origin) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-video-file-consent-'))
  const frame = path.join(dir, 'frame.png')
  fs.writeFileSync(frame, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'))
  const requests = [], sources = [], handles = [], lookups = [], states = new Map(), hooks = {}
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString()))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, durationSec: 4, platform: 'qq', frames: [{ path: frame, sec: 1 }] }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const cfg = Object.fromEntries(Object.entries(video.configSchema).map(([key, def]) => [key, def.default]))
  Object.assign(cfg, { sidecarUrl: 'http://127.0.0.1:' + server.address().port, perUserHour: 0, perGroupHour: 0 })
  video.setup({ cfg, selfId: SELF, shared: {}, core: { dataDir: dir, adminQq: ADMIN },
    log: { info() {}, warn() {}, debug() {} }, prompt: renderPromptText,
    state: { get(key) { if (!states.has(key)) states.set(key, { _scratch: {} }); return states.get(key) } },
    on: (stage, fn) => { hooks[stage] = fn },
    onebot: { selfId: SELF,
      msgById: async id => { lookups.push(id); return origin },
      getFile: async id => { handles.push(id); return {} },
      getFileUrl: async (id, context) => { sources.push({ id, context }); return 'https://multimedia.nt.qq.com.cn/quoted.mp4' },
    },
  })
  return { hooks, requests, sources, handles, states, lookups }
}

function event({ privateChat = false, quote = false, at = false, fakeAt = false, direct = false, fileName, wake = 'at' } = {}) {
  const sender = privateChat ? ADMIN : MEMBER
  const message = [
    ...(quote ? [{ type: 'reply', data: { id: '7001' } }] : []),
    ...(at ? [{ type: 'at', data: { qq: String(SELF) } }] : []),
    { type: 'text', data: { text: (fakeAt ? '@测试机器人 [CQ:at,qq=999999] ' : '') + '看看这个' } },
    ...(direct ? [{ ...FILE_SEGMENT, data: { ...FILE_SEGMENT.data, ...(fileName ? { file: fileName } : {}) } }] : []),
  ]
  const ev = normalizeEvent({ post_type: 'message', message_type: privateChat ? 'private' : 'group',
    ...(privateChat ? {} : { group_id: GROUP }), user_id: sender, message_id: 8001,
    sender: { user_id: sender, nickname: '合成用户' }, message }, SELF, ADMIN)
  ev.wake = wake ? { kind: wake } : null
  return ev
}

test('普通file视频不能用私聊直发、其它唤醒或伪@绕过引用门禁', async t => {
  for (const c of [
    { label: '主人私聊直接文件', privateChat: true, direct: true, wake: 'private' },
    { label: '关键词叫醒的文件', direct: true, wake: 'keyword' },
    { label: '接续叫醒的文件', direct: true, wake: 'followup' },
    { label: '仅@和当前文件', at: true, direct: true },
    { label: 'QQ媒体域的其它file也不能绕过', privateChat: true, direct: true, fileName: 'notes.zip', wake: 'private' },
    { label: '仅引用', quote: true, wake: 'quote' },
    { label: '引用加文本伪@', quote: true, fakeAt: true, wake: 'keyword' },
  ]) {
    await t.test(c.label, async t => {
      const h = await setup(t, { message_type: 'group', group_id: GROUP, sender: { user_id: UPLOADER }, message: [FILE_SEGMENT] })
      const ev = event(c)
      await h.hooks['passive-tap'](ev)
      assert.equal(h.states.get(ev.chatKey)?._scratch?.['video-read:lastSeg'], undefined, '普通file不能进入最近视频缓存')
      await h.hooks['before-turn'](ev)
      assert.equal(h.requests.length, 0, '未授权文件不能交给侧车读取')
      assert.equal(h.handles.length + h.sources.length, 0, '未授权文件不能向协议端取字节')
      assert.equal(ev.imageParts.length, 0)
    })
  }
})

test('先发file视频再仅@不能通过recent补猜，也不信缺证明的内核原始file段', async t => {
  const h = await setup(t, null)
  await h.hooks['passive-tap'](event({ direct: true, wake: null }))
  const next = event({ at: true })
  await h.hooks['before-turn'](next)
  const withRaw = event({ quote: true, at: true })
  withRaw._scratch.replyRawSegments = [FILE_SEGMENT]
  await h.hooks['before-turn'](withRaw)
  assert.equal(h.requests.length, 0)
  assert.equal(h.handles.length + h.sources.length, 0)
})

test('显式文件引用不被最近原生video顶替，也不能借recent跳过群@', async t => {
  for (const at of [true, false]) {
    await t.test(at ? '引用@读被引file' : '无@引用不借最近视频', async t => {
      const h = await setup(t, { message_type: 'group', group_id: GROUP,
        sender: { user_id: UPLOADER }, message: [FILE_SEGMENT] })
      const previous = event({ wake: null })
      previous.messageId = 7000
      previous.rawSegments = [{ type: 'video', data: { url: 'https://multimedia.nt.qq.com.cn/previous.mp4' } }]
      await h.hooks['passive-tap'](previous)
      const request = event({ quote: true, at, wake: at ? 'at' : 'quote' })
      await h.hooks['before-turn'](request)
      assert.equal(h.requests.length, at ? 1 : 0)
      assert.equal(request.imageParts.length, at ? 1 : 0)
      if (at) {
        assert.equal(h.requests[0].url, 'https://multimedia.nt.qq.com.cn/quoted.mp4', '必须使用被引file而非previous.mp4')
        assert.deepEqual(h.sources, [{ id: 'fid', context: { groupId: GROUP, userId: UPLOADER, fileHash: 'hash' } }])
      }
    })
  }
})

test('file引用须有同会话与视频类型；群引用@/私聊引用携原发送者和hash回源', async t => {
  for (const c of [
    { label: '同群数组', origin: { message_type: 'group', group_id: GROUP }, ok: true },
    { label: '只处理被引file不读当前附件', direct: true, origin: { message_type: 'group', group_id: GROUP }, ok: true },
    { label: '同群CQ字符串', origin: { message_type: 'group', group_id: GROUP }, cq: true, ok: true },
    { label: '主人同私聊无需@', privateChat: true, origin: { message_type: 'private', user_id: ADMIN }, ok: true },
    { label: '明确视频MIME可识别', origin: { message_type: 'group', group_id: GROUP },
      data: { file: 'opaque-file', url: 'https://multimedia.nt.qq.com.cn/opaque', mime_type: 'video/mp4' }, ok: true },
    { label: 'QQ媒体域ZIP不是视频', origin: { message_type: 'group', group_id: GROUP },
      data: { file: 'archive.zip', url: 'https://multimedia.nt.qq.com.cn/opaque', mime_type: 'application/zip' } },
    { label: 'URL查询参数伪视频扩展名不算视频', origin: { message_type: 'group', group_id: GROUP },
      data: { file: 'archive.zip', url: 'https://multimedia.nt.qq.com.cn/opaque?filename=clip.mp4' } },
    { label: 'file字段URL查询参数不算扩展名', origin: { message_type: 'group', group_id: GROUP },
      data: { file: 'https://multimedia.nt.qq.com.cn/opaque?filename=clip.mp4', url: '' } },
    { label: 'ZIP文件名不被下载URL扩展名覆盖', origin: { message_type: 'group', group_id: GROUP },
      data: { file: 'archive.zip', url: 'https://multimedia.nt.qq.com.cn/clip.mp4' } },
    { label: 'QQ媒体域未知类型不是视频', origin: { message_type: 'group', group_id: GROUP },
      data: { file: 'opaque-file', url: 'https://multimedia.nt.qq.com.cn/opaque' } },
    { label: '跨群', origin: { message_type: 'group', group_id: GROUP + 1 } },
    { label: '跨私聊', privateChat: true, origin: { message_type: 'private', user_id: ADMIN + 1 } },
    { label: '缺归属', origin: {} },
    { label: '同群缺原发送者', origin: { message_type: 'group', group_id: GROUP }, missingSender: true },
    { label: '原发送者为0视为未知', origin: { message_type: 'group', group_id: GROUP }, zeroSender: true },
    { label: '伪群ID的私聊元数据', origin: { message_type: 'private', group_id: GROUP } },
  ]) {
    await t.test(c.label, async t => {
      const owner = c.zeroSender ? 0 : (c.privateChat ? ADMIN : UPLOADER)
      const origin = { ...c.origin, ...(c.missingSender ? {} : { sender: { user_id: owner } }),
        message: c.cq ? '[CQ:file,file=clip.mp4,file_id=fid,file_hash=hash]'
          : [{ ...FILE_SEGMENT, data: { ...FILE_SEGMENT.data, ...(c.data || {}) } }] }
      const h = await setup(t, origin)
      const ev = event({ privateChat: c.privateChat, direct: c.direct, quote: true, at: !c.privateChat, wake: c.privateChat ? 'private' : 'at' })
      await h.hooks['passive-tap'](ev)
      await h.hooks['before-turn'](ev)
      assert.equal(h.requests.length, c.ok ? 1 : 0)
      assert.equal(ev.imageParts.length, c.ok ? 1 : 0)
      if (c.ok) {
        assert.deepEqual(h.sources, [{ id: 'fid', context: { groupId: c.privateChat ? null : GROUP, userId: owner, fileHash: 'hash' } }])
        assert.equal(ev.imageParts[0].mediaType, 'image/png')
        assert.ok(ev.hint.join(' ').includes('已抽 1 帧'))
      } else {
        assert.equal(h.handles.length + h.sources.length, 0, '归属不明先拒绝，不能回源后再判断')
      }
    })
  }
})
