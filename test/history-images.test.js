import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { loadIncomingImages } from '../kernel/incoming-images.js'
import { normalizeEvent } from '../kernel/format.js'
import { appendQuotedMessage } from '../kernel/quoted-message.js'
import { bootKernel, emitRaw, groupAtEvent, privateEvent, GROUP_ID, ADMIN_QQ, MEMBER_QQ } from './helpers.mjs'

const STILL = Buffer.from('47494638396101000100800000000000ffffff21f904000a0000002c00000000010001000002024401003b', 'hex')
const GIF = Buffer.concat([STILL.subarray(0, -1), STILL.subarray(19)])
const OTHER_GIF = Buffer.from(GIF); OTHER_GIF[15] = 55
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4l8AAAAASUVORK5CYII=', 'base64')

async function fixture(t, token = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-history-image-'))
  const frames = [0, 1, 2, 3, 4, 5].map((i) => {
    const file = path.join(dir, 'frame' + i + '.jpg')
    fs.writeFileSync(file, Buffer.from([255, 216, 255, i])); return file
  })
  const calls = []
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') { res.end(req.url.includes('other') ? OTHER_GIF : req.url.includes('still') ? PNG : GIF); return }
    let text = ''
    req.on('data', (chunk) => { text += chunk })
    req.on('end', () => {
      if (token && req.headers['x-token'] !== token) {
        res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, code: 'unauthorized' })); return
      }
      const body = JSON.parse(text); calls.push(body)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, frames: frames.slice(0, body.frames).map((file, i) => ({ path: file, sec: i / 10 })) }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }) })
  return { url: 'http://127.0.0.1:' + server.address().port, calls }
}

test('混合图片保留本条和引用的原始序号，缺地址、下载失败和错误格式都说明且不泄露链接', async t => {
  const h = await bootKernel()
  t.after(() => h.dispose())
  const img = url => ({ type: 'image', data: { url } })
  const message = groupAtEvent({ messageId: 701, replyTo: -702, text: '比较这几张' })
  message.message.push(img('https://test.invalid/a'), img(''), img('https://test.invalid/gone?secret=never'), img('https://test.invalid/b'))
  h.kernel.onebot.msgById = async () => ({ group_id: GROUP_ID, sender: { user_id: MEMBER_QQ },
    message: [img('https://test.invalid/error')] })
  const ev = normalizeEvent(message, h.kernel.onebot.selfId)
  await appendQuotedMessage(ev, { onebot: h.kernel.onebot })
  await loadIncomingImages(ev, { tmp: h.kernel.tmp, log: { warn() {} },
    fetchImpl: async url => url.includes('gone') ? new Response('', { status: 404 }) : new Response(url.endsWith('/error') ? 'not an image' : PNG) })
  assert.equal(ev.imageParts.length, 2)
  const text = ev.hint.join('')
  assert.match(text, /本条第2张缺少地址/)
  assert.match(text, /本条第3张未读，图片下载失败/)
  assert.match(text, /本条第4张已加载，路径序号2/)
  assert.match(text, /引用消息-702第1张未读，下载内容不是有效图片/)
  assert.doesNotMatch(text, /secret|never|\.invalid|不支持图片/)
})

async function sendPair(h, message) {
  for (const [name, body] of [['one', PNG], ['two', STILL]]) {
    const file = path.join(h.dataDir, name)
    fs.writeFileSync(file, body)
    message.message.push({ type: 'image', data: { file } })
  }
  await emitRaw(h.kernel, message)
  const first = h.ctx._prompts[0]
  return () => {
    h.ctx.emit('session/event', { id: first.sessionId }, { type: 'turn/start' })
    h.ctx.emit('session/event', { id: first.sessionId }, { type: 'user/message', data: { source: { rpcId: first.requestId } } })
    h.ctx.emit('session/event', { id: first.sessionId }, { type: 'turn/end' })
  }
}

test('追问同一人已读的图片组，区分原序号、群和作者，热改关闭后不再关联', async t => {
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false } } } })
  t.after(() => h.dispose())
  const group = GROUP_ID
  const message = groupAtEvent({ messageId: -708, text: '看两张' })
  let requests = 0
  h.kernel.onebot.msgById = async () => { requests++; return message }
  const ask = async (messageId, userId = ADMIN_QQ, group_id = group, text = '第二张呢？') => {
    await emitRaw(h.kernel, { ...groupAtEvent({ messageId, text, userId }), group_id })
    return h.ctx._prompts.at(-1).content
  }
  const consume = await sendPair(h, message)
  await ask(709)
  assert.equal(requests, 0, '尚未消费的输入不能关联')
  consume()
  await ask(710, MEMBER_QQ)
  await ask(711, ADMIN_QQ, group + 1)
  await ask(712, ADMIN_QQ, group, '那张图呢？')
  assert.equal(requests, 0, '其他人、其他群和多图未选序号不拿原图')
  const parts = await ask(713)
  assert.equal(requests, 1)
  assert.match(parts[0].text, /本人发图消息-708第2张已加载/)
  assert.deepEqual(parts.filter(p => p.type === 'image').map(p => p.mediaType), ['image/gif'])
  h.kernel.onebot.msgById = async () => { requests++; return { ...message, sender: { user_id: MEMBER_QQ } } }
  assert.match((await ask(714))[0].text, /未能重新核实/)
  assert.equal((await h.kernel.handleAdminRpc('set', { key: 'media-context.groupEnabled', value: false })).ok, true)
  await ask(715)
  assert.equal(requests, 2, '全局关闭普通群聊历史图时不追溯图片')
  assert.equal((await h.kernel.handleAdminRpc('set', { key: 'media-context.groupEnabled', value: true })).ok, true)
  assert.equal((await h.kernel.handleAdminRpc('set', { key: 'media-context.imageFollowUpMin', value: 0 })).ok, true)
  await ask(716, ADMIN_QQ, group, '我发的第二张呢')
  assert.equal(requests, 2)
})

test('编辑刚才那个角色时明确关联同人单图，材料不唯一则不擅自选择', async t => {
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false } } } })
  t.after(() => h.dispose())
  const file = path.join(h.dataDir, 'character.png')
  fs.writeFileSync(file, PNG)
  const add = async messageId => {
    const original = privateEvent({ text: '这个角色' + messageId, messageId })
    original.message.push({ type: 'image', data: { file } })
    h.kernel.onebot.msgById = async () => original
    await emitRaw(h.kernel, original)
    const req = h.ctx._prompts.at(-1)
    const session = { id: req.sessionId }
    h.ctx.emit('session/event', session, { type: 'turn/start' })
    h.ctx.emit('session/event', session, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
    h.ctx.emit('session/event', session, { type: 'turn/end' })
  }
  await add(721)
  await emitRaw(h.kernel, privateEvent({ text: '把刚才那个角色换成红色衣服', messageId: 722 }))
  const prompt = h.ctx._prompts.at(-1).content
  assert.match(prompt[0].text, /本人发图消息721第1张已加载/)
  assert.equal(prompt.filter(p => p.type === 'image').length, 1)
  await add(723)
  await emitRaw(h.kernel, privateEvent({ text: '把刚才那个角色换成蓝色', messageId: 724 }))
  const ambiguous = h.ctx._prompts.at(-1).content
  assert.match(ambiguous[0].text, /多份候选素材/)
  assert.equal(ambiguous.filter(p => p.type === 'image').length, 0)
})

test('私聊追问按指定顺序复用同一消息的图片，不猜他人的图，到自定分钟边界即失效', async t => {
  let now = Date.now(), reads = 0
  t.mock.method(Date, 'now', () => now)
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false } },
    pluginConfig: { 'media-context': { imageFollowUpMin: 2 } } } })
  t.after(() => h.dispose())
  const message = privateEvent({ messageId: 731 })
  h.kernel.onebot.msgById = async () => { reads++; return message }
  const consume = await sendPair(h, message)
  consume()
  const ask = async (messageId, text) => {
    await emitRaw(h.kernel, privateEvent({ messageId, text }))
    return h.ctx._prompts.at(-1).content.filter(p => p.type === 'image').map(p => p.mediaType)
  }
  now += 119999
  assert.deepEqual(await ask(732, '他发的第二张图呢'), [])
  assert.deepEqual(await ask(733, '第二张跟第一张比呢'), ['image/gif', 'image/png'])
  now++
  assert.deepEqual(await ask(734, '我刚才发的第二张图'), [])
  assert.equal(reads, 1)
})

test('群聊与主动接话均读取历史GIF并保留发送者，同图多发送者去重，受2媒体/4画面预算约束', async (t) => {
  const token = 'EXAMPLE_HISTORY_GIF_TOKEN'
  const f = await fixture(t, token)
  for (const proactive of [false, true]) {
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const h = await bootKernel({ config: {
      pacing: { merge: { enabled: false }, reply: { enabled: proactive, silenceEnabled: true,
        quietEnabled: false, groups: [GROUP_ID],
        minGapMs: 60000, coldSilenceMs: 60000 } },
      pluginConfig: {
        'gif-read': { sidecarUrl: f.url, frames: 6 },
        'sidecar-control': { sidecarUrl: f.url, token, autoStart: false, prepareConfig: false },
      },
    } })
    const requests = f.calls.length
    const msg = (id, who, qq, url) => ({ message_id: id, time: Math.floor(now / 1000) - 90 + id - 600,
      sender: { user_id: qq, nickname: who }, message: [{ type: 'image', data: { url } }] })
    h.kernel.onebot.groupHistory = async () => [
      msg(601, '甲', 10002, f.url + '/still'), msg(602, '乙', 10003, f.url + '/same'),
      msg(603, '丙', 10004, f.url + '/same-again'), msg(604, '丁', 10005, f.url + '/other'),
    ]
    try {
      if (proactive) {
        h.kernel.state.get('group:' + GROUP_ID).lastInboundAt = now - 120000
        h.kernel.pacing.tickNow(); now += 11 * 60000
        h.kernel.pacing.tickNow()
      } else await emitRaw(h.kernel, groupAtEvent({ text: '看看大家在发什么', messageId: 700 }))
      await new Promise((resolve, reject) => {
        const poll = setInterval(() => {
          if (h.ctx._prompts.length === 1) { clearInterval(poll); clearTimeout(timer); resolve() }
        }, 10)
        const timer = setTimeout(() => { clearInterval(poll); reject(Error('等候模型输入超时')) }, 4000)
      })
      const content = h.ctx._prompts[0].content, text = content.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
      assert.equal(content.filter((p) => p.type === 'image').length, 4)
      assert.equal(h.kernel.replyTrace.snapshot()[0].context.historyImages, 4)
      for (const who of ['乙', '丙', '丁']) assert.ok(text.includes(who), '发送者应保留：' + who)
      assert.match(text, /消息60[234]/); assert.match(text, /同一文件/)
      if (proactive) assert.match(text, /群里已经安静了一段时间/)
      assert.match(text, /已附 2 个不同媒体\/4 张画面/)
      assert.ok(f.calls.slice(requests).every((call) => call.frames === 2), '历史使用2帧，不继承当前图6帧')
      if (!proactive) {
        await emitRaw(h.kernel, groupAtEvent({ text: '再看看这几个表情', messageId: 701 }))
        assert.equal(h.ctx._prompts[1].content.filter((p) => p.type === 'image').length, 4, '文字水位推进后历史图仍重新附上')
        assert.equal(f.calls.length - requests, 2, '跨轮复用两个GIF的抽帧')
        assert.equal((await h.kernel.handleAdminRpc('set', { key: 'media-context.historyMaxAgeMin', value: 1 })).ok, true)
        await emitRaw(h.kernel, groupAtEvent({ text: '再看最近发了哪些', messageId: 702 }))
        assert.equal(h.ctx._prompts[2].content.filter(p => p.type === 'image').length, 0, '一分钟窗口排除九十秒前的历史画面')
      }
    } finally { h.dispose(); t.mock.restoreAll() }
  }
})

test('历史取图共用截止时间，慢缓存或慢回源不拖住当前图，也不会迟到追加', async t => {
  for (const mode of ['缓存预取', '协议回源']) await t.test(mode, async st => {
    st.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    const gate = Promise.withResolvers(), started = Promise.withResolvers()
    const ev = { isGroup: true, chatKey: 'group:20001', groupId: 20001,
      imageParts: [{ data: '当前图' }], imagePaths: ['当前图'], hint: [], _scratch: {} }
    let reads = 0, late = 0
    const work = loadIncomingImages(ev, { images: [{ file: 'fixture-id' }, { file: 'fixture-other' }],
      cache: mode === '缓存预取' ? { load: async () => { reads++; started.resolve(); await gate.promise; return { bytes: PNG } } } : null,
      onebot: { getFile: async () => { reads++; started.resolve(); await gate.promise; return null }, getFileUrl: async () => { late++ } },
      log: { warn() {} }, history: { maxMedia: 2, maxFrames: 4 }, limits: { totalMs: 10000 } })
    await started.promise
    st.mock.timers.tick(10000)
    const result = await work
    assert.equal(result.skipped, 2)
    assert.equal(result.frames, 0)
    assert.match(ev.hint.join(''), /超时/)
    gate.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(reads, 1)
    assert.equal(late, 0)
    assert.deepEqual(ev.imageParts, [{ data: '当前图' }])
    assert.deepEqual(ev.imagePaths, ['当前图'])
  })
})

test('当前图片优先，关闭历史开关不附图；未唤醒群图后台缓存，群聊和私聊重发仍送模型', async (t) => {
  const f = await fixture(t)
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false } }, pluginConfig: {
    'gif-read': { sidecarUrl: f.url, frames: 6 }, 'media-context': { turnMaxFrames: 6 },
  } } })
  t.after(() => h.dispose())
  const image = { type: 'image', data: { url: f.url + '/same', summary: '[动画表情]' } }
  const background = groupAtEvent({ text: '', at: false, messageId: 800 }); background.message.push(image)
  await emitRaw(h.kernel, background)
  await h.kernel.shared.mediaCache.idle()
  assert.equal(h.ctx._prompts.length, 0, '缓存不调用模型')
  h.kernel.onebot.groupHistory = async () => [{ message_id: 800, time: Math.floor(Date.now() / 1000),
    sender: { user_id: 10001, nickname: '原发送者' }, message: [image] }]
  const current = groupAtEvent({ text: '看我现在发的动图', messageId: 801 }); current.message.push(image)
  await emitRaw(h.kernel, current)
  assert.equal(h.ctx._prompts[0].content.filter((p) => p.type === 'image').length, 6, '当前GIF6帧优先，历史不能挤占')
  assert.match(h.ctx._prompts[0].content[0].text, /未附历史原图/)
  const next = structuredClone(h.kernel.runtime)
  next.pluginConfig['media-context'] = { ...next.pluginConfig['media-context'], groupEnabled: false }
  await h.kernel.applyRuntimeConfig(next)
  await emitRaw(h.kernel, groupAtEvent({ text: '这次不看历史', messageId: 802 }))
  assert.equal(h.ctx._prompts[1].content.filter((p) => p.type === 'image').length, 0)
  for (const id of [803, 804]) {
    const raw = privateEvent({ text: '再发一遍', messageId: id }); raw.message.push(image)
    await emitRaw(h.kernel, raw)
    assert.equal(h.ctx._prompts.at(-1).content.filter((p) => p.type === 'image').length, 6)
  }
  assert.equal(f.calls.length, 1, '同一完整文件的预处理结果可复用，私聊仍须有自己的原图关联并每轮送6张图')
})

test('关闭单群历史看图不影响当前图片和另一群历史图片', async t => {
  const f = await fixture(t)
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false } },
    groupBehavior: { [GROUP_ID]: { historyImages: 'off' } },
  } })
  t.after(() => h.dispose())
  h.kernel.onebot.groupHistory = async () => [{ message_id: 910, time: Math.floor(Date.now() / 1000),
    sender: { nickname: '历史图片作者' }, message: [{ type: 'image', data: { url: f.url + '/still' } }],
  }]
  const current = groupAtEvent({ text: '看当前图片', messageId: 911 })
  current.message.push({ type: 'image', data: { url: f.url + '/still' } })
  await emitRaw(h.kernel, current)
  await emitRaw(h.kernel, { ...groupAtEvent({ text: '看另一群历史', messageId: 912 }), group_id: GROUP_ID + 1 })
  const attachments = h.ctx._prompts.map(p => p.content.filter(part => part.type === 'image'))
  assert.equal(attachments[0].length, 1)
  assert.equal(attachments[0][0].name, 'qq-image')
  assert.equal(attachments[1].length, 1)
  assert.match(attachments[1][0].name, /^qq-history:/)
})

test('视频已有画面仍接收当前图和明确引用，超限先移除历史，不因网络异常二次提交', async t => {
  const h = await bootKernel()
  t.after(() => h.dispose())
  const ev = { chatKey: 'group:' + GROUP_ID, sender: { qq: 1 }, messageId: 13, time: Date.now(),
    images: [{ file: 'a.png' }, { file: 'b.png', _mediaSource: { messageId: 12 } }],
    imagePaths: [], imageParts: [{ name: 'video-frame@1s', mediaType: 'image/png', data: 'AAAA' }], hint: [], _scratch: {} }
  let n = 0
  await loadIncomingImages(ev, { cache: { load: async () => ({ bytes: PNG }) },
    tmp: { file: () => path.join(h.dataDir, 'fixture-' + n++ + '.png') } })
  assert.deepEqual(ev.imageParts.map(p => p.sourceMessageId ?? null), [null, 13, '12'])
  const parts = [...ev.imageParts, { ...ev.imageParts[1], name: 'qq-history:H1' }]
  for (const mode of ['size', 'network', 'unsupported', 'secondFailure', 'mixedLimit']) {
    const attempts = []
    h.ctx.setPromptHandler(req => {
      attempts.push(req)
      if (attempts.length === 1) throw Error(mode === 'network' ? 'ECONNRESET'
        : mode === 'unsupported' ? 'MODEL_DOES_NOT_SUPPORT_IMAGES' : 'TOO_MANY_IMAGES')
      if (mode === 'secondFailure') throw Error('ECONNRESET')
      if (mode === 'mixedLimit' && attempts.length === 2) throw Error('TOO_MANY_IMAGES')
    })
    const work = h.kernel.dsh.prompt('sid', '请对比', parts, { mode: 'steer', requestId: 'fixture' })
    if (mode === 'network' || mode === 'secondFailure') await assert.rejects(work, /ECONNRESET/)
    else await work
    assert.deepEqual(attempts.map(req => req.content.filter(p => p.type === 'image').length),
      mode === 'network' ? [4] : mode === 'unsupported' ? [4, 0] : mode === 'mixedLimit' ? [4, 3, 2] : [4, 3])
    assert.ok(attempts.every(req => req.requestId === 'fixture' && req.mode === 'steer'))
    if (mode === 'size') assert.match(attempts[1].content[0].text, /历史画面未送达/)
    if (mode === 'mixedLimit') {
      assert.match(attempts[2].content[0].text, /视频画面未送达/)
      assert.deepEqual(attempts[2].content.filter(p => p.type === 'image').map(p => p.name), ['qq-image', 'qq-image'])
    }
  }
})
