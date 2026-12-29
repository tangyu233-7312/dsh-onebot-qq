import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { loadIncomingImages, readIncomingImage } from '../kernel/incoming-images.js'
import { bootKernel, emitRaw, groupAtEvent } from './helpers.mjs'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4l8AAAAASUVORK5CYII=', 'base64')
const image = { url: 'https://media.invalid/test?signature=secret' }
const log = { warn() {} }
const instant = { imageRetryDelayMs: 0 }
const busy = () => new Response('', { status: 503 })

test('多个接口返回同一地址只算一次，临时传输失败可恢复，耗尽次数就停止', async () => {
  const onebot = { getFile: async () => image, getFileUrl: async () => image.url }
  for (const [first, retry, success] of [
    [busy, 1, true],
    [() => { throw new DOMException('超时', 'TimeoutError') }, 1, true],
    [() => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }) }, 1, true],
    [busy, 3, false], [busy, 0, false],
  ]) {
    let calls = 0
    const work = readIncomingImage({ ...image, file: 'mock-id' }, {
      onebot, validOnly: true, config: { ...instant, imageDownloadRetries: retry },
      fetchImpl: async () => (++calls === 1 || !success) ? first() : new Response(PNG),
    })
    if (success) assert.deepEqual(await work, PNG)
    else await assert.rejects(work, /图片下载失败/)
    assert.equal(calls, 1 + retry)
  }
})

test('明确拒绝、无效内容、体积超限及服务要求延迟时不盲重试，错误不回显签名', async () => {
  for (const response of [
    ...[400, 403, 404, 429].map(status => new Response('', { status })),
    new Response('', { status: 503, headers: { 'retry-after': '60' } }),
    new Response('非图片'), new Response(PNG, { headers: { 'content-length': '9999' } }),
    new Response(Buffer.concat([PNG, PNG])),
  ]) {
    let calls = 0
    const work = readIncomingImage(image, { maxBytes: PNG.length, validOnly: true,
      config: { ...instant, imageDownloadRetries: 3 }, fetchImpl: async () => { calls++; return response } })
    await assert.rejects(work, error => {
      assert.doesNotMatch(error.message, /signature|secret|media\.invalid/)
      return true
    })
    assert.equal(calls, 1)
  }
})

test('自定毫秒间隔精确生效，单图、转发和历史预算到期均不再补试或迟到追加', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const config = { imageRetryDelayMs: 350, imageDownloadRetries: 3, imageDownloadSec: 1 }
  let calls = 0
  const work = readIncomingImage(image, { config,
    fetchImpl: async () => { calls++; return busy() } })
  const done = assert.rejects(work, /图片下载失败/)
  const advance = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)) }
  await advance(0)
  await advance(349); assert.equal(calls, 1)
  await advance(1); assert.equal(calls, 2)
  await advance(350); await done
  assert.equal(calls, 3, '剩余300毫秒不足以等待下一次350毫秒间隔')
  for (const kind of ['当前', '转发', '历史']) {
    const im = kind === '转发' ? { ...image, _forwardLabels: ['转发1'] } : image
    const ev = { images: [im], imageParts: [], imagePaths: [], hint: [], _scratch: {} }
    const gate = Promise.withResolvers()
    let reads = 0
    const result = loadIncomingImages(ev, { config, log, history: kind === '历史' ? { maxMedia: 1, maxFrames: 1 } : undefined,
      limits: { totalMs: 750 }, fetchImpl: async () => { reads++; return gate.promise } })
    await advance(0)
    await advance(kind === '当前' ? 1000 : 750)
    await result
    gate.resolve(busy())
    await advance(1000)
    assert.equal(reads, 1)
    assert.deepEqual(ev.imageParts, [])
    assert.deepEqual(ev.imagePaths, [])
    assert.match(kind === '转发' ? im._forwardResult.reason : ev.hint.join(''), /超时/)
  }
})

test('引用、追问、转发、历史均能恢复短暂故障，最终只附一张图且保留来源', async t => {
  const h = await bootKernel()
  t.after(() => h.dispose())
  const source = { messageId: '80', index: 0, qq: '10001' }
  for (const kind of ['引用', '追问', '转发', '历史']) {
    const im = kind === '转发' ? { ...image, _forwardLabels: ['消息80/转发1'] } : { ...image, _mediaSource: source }
    if (kind === '追问') im._followupLabel = '本人发图消息80第1张'
    const ev = { messageId: 81, images: [im], imageParts: [], imagePaths: [], hint: [], _scratch: {} }
    let calls = 0
    await loadIncomingImages(ev, { config: instant, log, tmp: h.kernel.tmp,
      history: kind === '历史' ? { maxMedia: 1, maxFrames: 1 } : undefined,
      fetchImpl: async () => ++calls === 1 ? busy() : new Response(PNG) })
    assert.equal(calls, 2)
    assert.equal(ev.imageParts.length, 1)
    assert.equal(ev.imagePaths.length, 1)
    if (kind === '转发') assert.match(ev.imageParts[0].name, /消息80\/转发1/)
    else assert.equal(ev.imageParts[0].sourceMessageId, '80')
    assert.doesNotMatch(ev.hint.join(''), /第1张未读|secret|图片下载失败/)
  }
})

test('已唤醒的前台承接后台预取，热改额外次数后不多试，未唤醒群图只预取一次', async t => {
  const calls = new Map()
  const server = http.createServer((req, res) => {
    const n = (calls.get(req.url) ?? 0) + 1
    calls.set(req.url, n)
    if (req.url === '/denied') res.writeHead(403).end()
    else if (n <= (req.url === '/two' ? 2 : 1)) res.writeHead(503).end()
    else res.end(PNG)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false } },
    pluginConfig: { 'media-context': { ...instant, groupEnabled: false } } } })
  t.after(() => h.dispose())
  assert.ok(h.kernel.plugins.some(plugin => plugin.id === 'media-context'))
  const run = async (name, messageId, at = true) => {
    const before = h.ctx._prompts.length
    const raw = groupAtEvent({ text: at ? '看看这张 ' + name : '', messageId, at })
    raw.message.push({ type: 'image', data: { url: 'http://127.0.0.1:' + server.address().port + '/' + name } })
    await emitRaw(h.kernel, raw)
    await h.kernel.shared.mediaCache.idle()
    assert.equal(h.ctx._prompts.length, before + Number(at))
    const parts = h.ctx._prompts.at(-1)?.content || []
    return [calls.get('/' + name), parts.filter(p => p.type === 'image').length]
  }
  assert.deepEqual(await run('quiet', 901, false), [1, 0])
  assert.equal(h.ctx._prompts.length, 0)
  assert.deepEqual(await run('default', 902), [2, 1])
  assert.deepEqual(await run('denied', 903), [1, 0])
  assert.match(h.ctx._prompts.at(-1).content[0].text, /本条第1张未读/)
  const set = value => h.kernel.handleAdminRpc('set', { key: 'media-context.imageDownloadRetries', value })
  assert.equal((await set(0)).ok, true)
  assert.deepEqual(await run('off', 904), [1, 0])
  assert.equal((await set(2)).ok, true)
  assert.deepEqual(await run('two', 905), [3, 1])
})
