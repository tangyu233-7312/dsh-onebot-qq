import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import voice from '../plugins/voice/index.js'
import stickers from '../plugins/stickers/index.js'
import imagegen from '../plugins/imagegen/index.js'
import video from '../plugins/video-wander/index.js'
import qzone from '../plugins/qzone/index.js'
import freeTime from '../plugins/free-time/index.js'
import { waitFor } from './helpers.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL9WQAAAABJRU5ErkJggg==', 'base64')

function fixture(t, plugin, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-free-tools-'))
  const tools = new Map(), stages = new Map(), states = new Map(), sent = [], claims = []
  const used = new Map(), limits = { sticker: 2, tts: 2, sing: 2, image: 2, video: 2, qzone: 3 }
  const defaults = Object.fromEntries(Object.entries(plugin.configSchema || {}).map(([key, field]) => [key, field.default]))
  let turn = { chatKey: 'group:20001', senderQq: 10002, isMaster: false }
  const disposers = []
  const bot = {
    cfg: { ...defaults, ...config }, log: quiet,
    core: { dataDir: dir, adminQq: 10001, scopeOf() {}, dsh: { qqWorkspacePath: 'workspace' } },
    credentials: { gptImage: { baseUrl: 'http://images.example.invalid/v1', apiKey: 'YOUR_IMAGE_KEY', model: 'fixture', protocol: 'openai-images' } },
    shared: { freeTime: {
      active: current => Boolean(current?.awakeEpoch),
      limit: kind => limits[kind],
      claim(current, kind) {
        claims.push({ current, kind })
        const count = used.get(kind) || 0
        if (count >= limits[kind]) return { ok: false, blocked: true, retryAfterMs: 1000, reason: '自由时间预算稍后恢复' }
        used.set(kind, count + 1)
        return { ok: true }
      },
    } },
    state: { get(key) { if (!states.has(key)) states.set(key, {}); return states.get(key) } },
    dsh: { sessions: new Map(), async ensureSession() { throw new Error('自由时间不应另开观看会话') } },
    onebot: { async sendQzoneMsg(args) { sent.push({ kind: 'qzone', ...args }); return { ok: true } } },
    currentTurn: () => turn,
    registerTool(name, definition) { tools.set(name, definition) }, registerCommand() {},
    on(stage, callback) { const list = stages.get(stage) || []; list.push(callback); stages.set(stage, list) },
    onOutbound() {}, onDispose(fn) { disposers.push(fn) }, prompt() { return '' },
    async deliver(target, text) { sent.push({ kind: 'text', target, text }); return { messageId: sent.length } },
    async sendMedia(target, body, text) { sent.push({ kind: 'media', target, body, text }); return { messageId: sent.length } },
    selfLog: { append() {}, readSinceDays: () => [] },
  }
  if (plugin.id === 'stickers') bot.cfg.dir = path.join(dir, 'qq-stickers')
  plugin.setup(bot)
  t.after(() => { for (const dispose of disposers.reverse()) dispose(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) })
  return { bot, dir, tools, stages, sent, claims, states, used, limits, setTurn(next) { turn = next }, get turn() { return turn } }
}

function voiceFetch(t) {
  const audio = Buffer.from('fixture-audio').toString('base64')
  const calls = []
  t.mock.method(globalThis, 'fetch', async url => {
    const route = new URL(url).pathname
    calls.push(route)
    if (route === '/health') return { ok: true }
    if (route === '/tts') return { ok: true, text: async () => JSON.stringify({ ok: true, wav: audio }) }
    if (route === '/sing-by-name') return { ok: true, text: async () => JSON.stringify({ ok: true, job: 'fixture' }) }
    if (route === '/job/fixture') return { ok: true, json: async () => ({ ok: true, state: 'done', mp3: audio }) }
    if (route === '/to-silk') return { ok: true, json: async () => ({ ok: true, silk: audio, seconds: 1, bytes: 13 }) }
    throw new Error('意外请求 ' + route)
  })
  return calls
}

test('自由时间服务不可用、被关闭或账本异常时，开启和等待均清晰拒绝', t => {
  const f = fixture(t, freeTime)
  const start = f.tools.get('start_awake'), wait = f.tools.get('wait_for_events')
  assert.equal(start.execute({}).unavailable, true)
  assert.equal(wait.execute({}).unavailable, true)
  let started = 0, waited = 0
  f.bot.shared.awake = { start(turn) { started++; return { ok: true, turn } },
    wait(turn, args) { waited++; return { ok: true, turn, args } } }
  f.bot.cfg.enabled = false
  assert.match(start.execute({}).reason, /已关闭/)
  assert.match(wait.execute({}).reason, /已关闭/)
  f.bot.cfg.enabled = true
  f.bot.shared.freeTime.status = () => ({ ok: false, unavailable: true, reason: '账本不可用' })
  assert.equal(start.execute({}).unavailable, true)
  assert.equal(wait.execute({}).unavailable, true)
  assert.equal(started + waited, 0)
  f.bot.shared.freeTime.status = () => ({ ok: true })
  assert.equal(start.execute({}).turn, f.turn)
  assert.equal(wait.execute({ seconds: 3 }).args.seconds, 3)
  assert.equal(started, 1)
  assert.equal(waited, 1)
})

test('普通语音与唱歌按真实回合计数，新回合恢复，旧会话scratch不再耗尽额度', async t => {
  for (const name of ['speak', 'sing']) await t.test(name, async st => {
    const f = fixture(st, voice, { ttsEnabled: true, singEnabled: true, ttsPerTurn: 1, singPerTurn: 1,
      singCooldownMin: 0, remoteUrl: 'http://pc.example.invalid', singModel: 'fixture' })
    st.mock.method(os, 'tmpdir', () => f.dir)
    voiceFetch(st)
    f.bot.state.get(f.turn.chatKey)._scratch = { 'voice:spoke': 100, 'voice:sang': 100 }
    const args = name === 'speak' ? { text: '测试短句' } : { song: '测试歌曲' }
    assert.equal((await f.tools.get(name).execute(args)).ok, true)
    assert.match((await f.tools.get(name).execute(args)).reason, /这轮已经/)
    if (name === 'sing') await waitFor(() => f.sent.length === 1, { label: '后台唱歌完成' })
    f.setTurn({ chatKey: f.turn.chatKey, senderQq: 10002, isMaster: false })
    assert.equal((await f.tools.get(name).execute(args)).ok, true)
    if (name === 'sing') await waitFor(() => f.sent.length === 2, { label: '新回合唱歌完成' })
    assert.equal(f.sent.length, 2)
    f.setTurn({ chatKey: f.turn.chatKey, senderQq: 10002, isMaster: false })
    const parallel = await Promise.all([f.tools.get(name).execute(args), f.tools.get(name).execute(args)])
    assert.equal(parallel.filter(result => result.ok).length, 1, '并行合成不能超出每轮上限')
  })
})

test('自由时间语音和唱歌使用共享预算，整轮次数耗尽不阻止，配置0仍禁止', async t => {
  for (const name of ['speak', 'sing']) await t.test(name, async st => {
    const f = fixture(st, voice, { ttsEnabled: true, singEnabled: true, ttsPerTurn: 1, singPerTurn: 1,
      singCooldownMin: 10, remoteUrl: 'http://pc.example.invalid', singModel: 'fixture' })
    st.mock.method(os, 'tmpdir', () => f.dir)
    const requests = voiceFetch(st)
    f.setTurn({ ...f.turn, awakeEpoch: 'free-1', voiceSpoke: 100, voiceSang: 100 })
    f.bot.state.get(f.turn.chatKey)._scratch = { 'voice:singCd:10002': Date.now() + 600000 }
    const args = name === 'speak' ? { text: '自由时间短句' } : { song: '测试歌曲' }
    assert.equal((await f.tools.get(name).execute(args)).ok, true)
    if (name === 'sing') await waitFor(() => f.sent.length === 1, { label: '自由时间首首唱歌完成' })
    assert.equal((await f.tools.get(name).execute(args)).ok, true)
    if (name === 'sing') await waitFor(() => f.sent.length === 2, { label: '自由时间第二首唱歌完成' })
    const before = requests.length
    assert.equal((await f.tools.get(name).execute(args)).blocked, true)
    assert.equal(requests.length, before, '预算拒绝不能触发合成')
    f.bot.cfg[name === 'speak' ? 'ttsPerTurn' : 'singPerTurn'] = 0
    const claimCount = f.claims.length
    assert.match((await f.tools.get(name).execute(args)).reason, /配置不允许/)
    assert.equal(f.claims.length, claimCount)
  })
})

test('唱歌主人豁免取工具启动的可信身份，不采信后来准备消息的共享scratch', async t => {
  const f = fixture(t, voice, { singEnabled: true, singPerTurn: 1, singCooldownMin: 10,
    remoteUrl: 'http://pc.example.invalid', singModel: 'fixture' })
  t.mock.method(os, 'tmpdir', () => f.dir)
  const requests = voiceFetch(t)
  f.bot.state.get(f.turn.chatKey)._scratch = { 'voice:who': { qq: 10001, isMaster: true }, 'voice:singCd:10002': Date.now() + 600000 }
  for (const prepare of f.stages.get('before-turn') || []) await prepare({ chatKey: f.turn.chatKey,
    sender: { qq: 10001, isMaster: true }, _scratch: {}, wake: null })
  assert.match((await f.tools.get('sing').execute({ song: '测试歌曲' })).reason, /再等/)
  assert.equal(requests.length, 0)
  f.setTurn({ ...f.turn, isMaster: true, senderQq: 10001 })
  assert.equal((await f.tools.get('sing').execute({ song: '测试歌曲' })).ok, true)
})

test('自由时间表情不受长轮次数限制，预算拒绝与禁用不发送', async t => {
  const f = fixture(t, stickers, { maxPerTurn: 1, collect: false })
  const shelf = path.join(f.dir, 'qq-stickers')
  fs.mkdirSync(shelf, { recursive: true })
  fs.writeFileSync(path.join(shelf, 'fixture.png'), PNG)
  fs.writeFileSync(path.join(shelf, 'index.json'), JSON.stringify({ nextId: 2, items: [
    { id: 1, hash: 'fixture', file: 'fixture.png', tags: ['测试'], tagged: true, ts: Date.now() },
  ] }))
  f.turn.stickersSent = 5
  assert.match((await f.tools.get('send_sticker').execute({ query: '#1' })).reason, /每轮上限/)
  f.turn.awakeEpoch = 'free-1'
  assert.equal((await f.tools.get('send_sticker').execute({ query: '#1' })).ok, true)
  assert.equal((await f.tools.get('send_sticker').execute({ query: '#1' })).ok, true)
  assert.equal((await f.tools.get('send_sticker').execute({ query: '#1' })).blocked, true)
  f.bot.cfg.enabled = false
  assert.match((await f.tools.get('send_sticker').execute({ query: '#1' })).reason, /未启用/)
  assert.equal(f.sent.length, 2)
})

test('表情挑选期间取消、关闭或自由时间失效，均不发送或消耗预算', async t => {
  for (const kind of ['abort', 'disabled', 'stale']) await t.test(kind, async st => {
    const f = fixture(st, stickers, { collect: false })
    const shelf = path.join(f.dir, 'qq-stickers')
    fs.mkdirSync(shelf, { recursive: true })
    fs.writeFileSync(path.join(shelf, 'fixture.png'), PNG)
    fs.writeFileSync(path.join(shelf, 'index.json'), JSON.stringify({ nextId: 2, items: [
      { id: 1, hash: 'fixture', file: 'fixture.png', tags: ['测试'], tagged: true, ts: Date.now() },
    ] }))
    f.turn.awakeEpoch = 'free-1'
    const controller = new AbortController()
    const sending = f.tools.get('send_sticker').execute({ query: '#1' }, { signal: controller.signal })
    if (kind === 'abort') controller.abort()
    if (kind === 'disabled') f.bot.cfg.enabled = false
    if (kind === 'stale') f.bot.shared.freeTime.active = () => false
    assert.equal((await sending).ok, false)
    assert.equal(f.sent.length, 0)
    assert.equal(f.claims.length, 0)
  })
})

test('自由时间生图独立预算不占普通冷却，不自动汇报，预算拒绝不生成', async t => {
  const f = fixture(t, imagegen, { enabled: true, optimizePrompt: false, cooldownMs: 60 })
  t.mock.method(os, 'tmpdir', () => f.dir)
  let generated = 0
  t.mock.method(globalThis, 'fetch', async () => {
    generated += 1
    return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }), { headers: { 'content-type': 'application/json' } })
  })
  const generate = f.tools.get('generate_image')
  assert.equal((await generate.execute({ prompt: '普通创作' })).ok, true)
  assert.equal((await generate.execute({ prompt: '普通冷却' })).blocked, true)
  f.turn.awakeEpoch = 'free-1'
  assert.equal((await generate.execute({ prompt: '自由创作一' })).ok, true)
  assert.equal((await generate.execute({ prompt: '自由创作二' })).ok, true)
  assert.equal((await generate.execute({ prompt: '预算已用完' })).blocked, true)
  assert.equal(generated, 3)
  assert.equal(f.sent.length, 0, '无target的自主创作不得自动发消息')
})

test('自由时间视频在当前回执提供画面，不给主人另发感想，尊重自主禁用和共享预算', async t => {
  const f = fixture(t, video, { sidecarUrl: 'http://sidecar.example.invalid', autoEnabled: false,
    chatCooldownMin: 30, chatMaxPerDay: 1, excludeDays: 0 })
  const frame = path.join(f.dir, 'frame.png')
  fs.writeFileSync(frame, PNG)
  let reads = 0
  t.mock.method(globalThis, 'fetch', async url => {
    const value = String(url).includes('/read')
      ? (reads++, { ok: true, title: '测试视频', durationSec: 60, frames: [{ path: frame, sec: 1 }] })
      : { code: 0, data: { list: [{ bvid: 'BV1GJ411x7h7', title: '测试视频', duration: 60 }] } }
    return { ok: true, json: async () => value }
  })
  f.turn.awakeEpoch = 'free-1'
  const exec = { agent: { session: { id: 'fixture-session' } } }
  const first = await f.tools.get('watch_video').execute({}, exec)
  assert.equal(first.ok, true)
  assert.equal(first.channel, 'leisure')
  assert.equal(first.images.length, 1)
  assert.match(first.message, /不要求汇报/)
  assert.equal((await f.tools.get('watch_now').execute({ url: 'BV1GJ411x7h7' }, exec)).ok, true)
  assert.equal((await f.tools.get('watch_now').execute({}, exec)).blocked, true)
  assert.equal(reads, 2)
  assert.equal(f.sent.length, 0)
  f.bot.cfg.chatMaxPerDay = 0
  assert.match((await f.tools.get('watch_now').execute({}, exec)).reason, /禁止/)
})

test('自主选片沿用本段自由时间的兴趣，指定目标和新活动不受前一段影响', async t => {
  const f = fixture(t, video, { sidecarUrl: 'http://sidecar.example.invalid', autoEnabled: false, excludeDays: 0, regions: ['全站'] })
  f.limits.video = 6
  const frame = path.join(f.dir, 'frame.png')
  fs.writeFileSync(frame, PNG)
  const options = ['音乐', '知识', '音乐', '生活'].map((tname, i) => ({ tname, title: tname + i, duration: 66,
    bvid: 'BV1GJ411x7h' + i, owner: { name: '作者' + i } }))
  t.mock.method(Math, 'random', () => 0)
  t.mock.method(globalThis, 'fetch', async url => Response.json(String(url).endsWith('/read')
    ? { ok: true, frames: [{ path: frame, sec: 1 }] } : { code: 0, data: { list: options } }))
  const watch = async (args = {}) => (await f.tools.get('watch_now').execute(args, { agent: { session: { id: 'fixture' } } })).bvid
  f.setTurn({ chatKey: 'group:20001', awakeEpoch: 'first', awakeInputState: {} })
  assert.equal(await watch(), options[0].bvid)
  assert.equal(await watch(), options[2].bvid)
  assert.equal(await watch(), options[1].bvid, '同类耗尽时先挑未看过的')
  assert.equal(await watch({ url: options[2].bvid }), options[2].bvid)
  f.setTurn({ chatKey: 'group:20001', awakeEpoch: 'second', awakeInputState: {} })
  assert.equal(await watch(), options[0].bvid)
  assert.equal(f.claims.length, 5)
})

test('过期自由时间调用视频工具不能回落主人免冷却通道', async t => {
  const f = fixture(t, video, { sidecarUrl: 'http://sidecar.example.invalid', autoEnabled: false })
  f.turn.awakeEpoch = 'expired'
  f.bot.shared.freeTime.active = () => false
  t.mock.method(globalThis, 'fetch', () => { throw new Error('取消的观看不得请求侧车') })
  for (const name of ['watch_video', 'watch_now']) {
    assert.equal((await f.tools.get(name).execute({}, { agent: { session: { id: 'fixture' } } })).cancelled, true)
  }
  assert.equal(f.claims.length, 0)
})

test('自由时间视频并行观看只启动一次，忙碌拒绝不重复扣预算', async t => {
  const f = fixture(t, video, { sidecarUrl: 'http://sidecar.example.invalid', autoEnabled: false })
  f.turn.awakeEpoch = 'free-1'
  const frame = path.join(f.dir, 'frame.png')
  fs.writeFileSync(frame, PNG)
  const pending = Promise.withResolvers()
  let reads = 0
  t.mock.method(globalThis, 'fetch', async () => {
    reads++
    await pending.promise
    return { ok: true, json: async () => ({ ok: true, title: '测试视频', frames: [{ path: frame, sec: 1 }] }) }
  })
  const watch = f.tools.get('watch_now'), exec = { agent: { session: { id: 'fixture' } } }
  const first = watch.execute({ url: 'BV1GJ411x7h7' }, exec)
  try {
    assert.equal((await watch.execute({ url: 'BV1GJ411x7h7' }, exec)).ok, false)
    assert.equal(f.claims.length, 1)
  } finally { pending.resolve() }
  assert.equal((await first).ok, true)
  assert.equal(reads, 1)
})

test('自由时间空间放宽到全账号三条，包含普通已发数量，换会话不刷新且不强制汇报', async t => {
  const f = fixture(t, qzone, { dailyLimit: 1, nudgeHour: 0 })
  const post = f.tools.get('post_qzone')
  assert.equal((await post.execute({ content: '普通模式写一条' })).ok, true)
  assert.equal((await post.execute({ content: '普通模式第二条' })).blocked, true)
  f.turn.awakeEpoch = 'free-1'
  assert.equal((await post.execute({ content: '自由时间写一条' })).ok, true)
  f.setTurn({ chatKey: 'private:10001', awakeEpoch: 'free-2' })
  const third = await post.execute({ content: '另一个会话再写一条' })
  assert.equal(third.ok, true)
  assert.match(third.next, /由你决定/)
  assert.equal((await post.execute({ content: '全账号第四条' })).blocked, true)
  assert.equal((await f.tools.get('qzone_status').execute()).remaining, 0)
  f.limits.qzone = 0
  assert.equal((await f.tools.get('qzone_status').execute()).limit, 0)
  assert.match((await post.execute({ content: '配置关闭后的发布' })).reason, /已关闭/)
  assert.equal(f.sent.length, 3)
})

test('自由时间长工具在取消后不发送已生成媒体', async t => {
  for (const kind of ['voice', 'image']) await t.test(kind, async st => {
    const f = fixture(st, kind === 'voice' ? voice : imagegen, kind === 'voice'
      ? { ttsEnabled: true, ttsPerTurn: 1, remoteUrl: 'http://pc.example.invalid', singModel: 'fixture' }
      : { enabled: true, optimizePrompt: false })
    st.mock.method(os, 'tmpdir', () => f.dir)
    f.turn.awakeEpoch = 'free-1'
    const controller = new AbortController()
    if (kind === 'voice') {
      const audio = Buffer.from('fixture-audio').toString('base64')
      st.mock.method(globalThis, 'fetch', async url => {
        if (new URL(url).pathname === '/health') return { ok: true }
        controller.abort()
        return { ok: true, text: async () => JSON.stringify({ ok: true, wav: audio }) }
      })
    } else st.mock.method(globalThis, 'fetch', async () => {
      controller.abort()
      return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }), { headers: { 'content-type': 'application/json' } })
    })
    const result = kind === 'voice'
      ? await f.tools.get('speak').execute({ text: '取消的语音' }, { signal: controller.signal })
      : await f.tools.get('generate_image').execute({ prompt: '取消的创作', target: f.turn.chatKey }, { signal: controller.signal })
    assert.equal(result.cancelled, true)
    assert.equal(f.sent.length, 0)
  })
})

test('生图已有任务时拒绝并行且不占第二份自由预算，生成失败不自动汇报或重试', async t => {
  const f = fixture(t, imagegen, { enabled: true, optimizePrompt: false })
  t.mock.method(os, 'tmpdir', () => f.dir)
  f.turn.awakeEpoch = 'free-1'
  const pending = Promise.withResolvers()
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1
    await pending.promise
    return new Response(JSON.stringify({ error: { message: '测试服务拒绝' } }), { status: 500, headers: { 'content-type': 'application/json' } })
  })
  const generate = f.tools.get('generate_image')
  const first = generate.execute({ prompt: '正在生成的创作', target: f.turn.chatKey })
  try {
    await new Promise(resolve => setImmediate(resolve))
    const busy = await generate.execute({ prompt: '并行创作', target: f.turn.chatKey })
    assert.equal(busy.busy, true)
    assert.equal(f.claims.length, 1)
  } finally { pending.resolve() }
  const result = await first
  assert.equal(result.ok, false)
  assert.equal(result.retryable, false)
  assert.equal(result.replied, false)
  assert.equal(calls, 1)
  assert.equal(f.sent.length, 0)
})
