import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { downloadHttp } from '../sidecar/download.mjs'
import { startSidecar } from './sidecar-fixture.mjs'

const PUBLIC = { address: '93.184.216.34', family: 4 }

test('真实侧车HTTP：QQ直链路径/查询含平台名仍走受控直链，不被换道到yt-dlp', async t => {
  const s = await startSidecar(t)
  for (const tail of ['/bilibili.com/video.mp4', '/video.mp4?name=bilibili.com', '/video.mp4?next=b23.tv']) {
    const result = await s.request('/read', { url: 'https://multimedia.nt.qq.com.cn' + tail, frames: 2, subtitle: false })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.title, '', 'QQ直链没有yt-dlp替身返回的平台元信息')
    assert.equal(result.frames.length, 2)
  }
})

async function fixture(t, handler, resolve = async () => [PUBLIC]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-download-'))
  const requests = [], resolutions = [], pins = []
  const server = http.createServer((req, res) => { requests.push({ url: req.url, host: req.headers.host }); handler(req, res) })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const dependencies = {
    lookup: async (host, options) => {
      resolutions.push(host)
      assert.equal(options.all, true)
      return resolve(host)
    },
    request: (url, options, callback) => {
      assert.equal(options.agent, false, '不复用未按本次DNS核验的连接')
      assert.equal(options.autoSelectFamily, true)
      assert.equal(options.headers['accept-encoding'], 'identity')
      assert.equal(typeof options.lookup, 'function')
      // 仅替换连接边界：核验生产传给原生HTTP的lookup集合，HTTP消息/流仍是真实本地连接。
      options.lookup(url.hostname, { all: true }, (error, addresses) => { assert.ifError(error); pins.push(addresses) })
      options.lookup(url.hostname, {}, (error, address, family) => {
        assert.ifError(error); assert.equal(address, pins.at(-1)[0].address); assert.equal(family, pins.at(-1)[0].family)
      })
      const agent = new http.Agent({ keepAlive: false })
      agent.createConnection = () => net.connect({ host: '127.0.0.1', port: server.address().port })
      return http.request(url, { ...options, agent }, callback)
    },
  }
  const download = (url = 'http://cdn.allowed.test/video', options = {}) => downloadHttp(url, path.join(dir, 'source.mp4'), {
    allowedHosts: ['allowed.test'], maxBytes: 16, timeoutMs: 1000, ...options,
  }, dependencies)
  return { dir, requests, resolutions, pins, download, destination: path.join(dir, 'source.mp4') }
}

test('直链下载：真实分块HTTP流写入，保留原Host，连接仅使用一次核验的DNS集合', async t => {
  const s = await fixture(t, (_req, res) => { res.write('first'); setImmediate(() => res.end('-second')) }, async () => {
    return [PUBLIC, { address: '2606:4700:4700::1111', family: 6 }]
  })
  const result = await s.download()
  assert.equal(result.size, 12)
  assert.equal(fs.readFileSync(result.file, 'utf8'), 'first-second')
  assert.deepEqual(s.resolutions, ['cdn.allowed.test'])
  assert.deepEqual(s.pins, [[PUBLIC, { address: '2606:4700:4700::1111', family: 6 }]])
  assert.deepEqual(s.requests, [{ url: '/video', host: 'cdn.allowed.test' }])
})

test('直链下载：响应头预拒绝、累计字节闸、中断/空体和HTTP错误不留半成品', async t => {
  for (const [name, handler, code] of [
    ['响应头超限', (_req, res) => { res.writeHead(200, { 'content-length': 1000 }); res.end() }, 'too_big'],
    ['无长度累计超限', (_req, res) => { res.write('12345678'); setImmediate(() => res.end('901234567890')) }, 'too_big'],
    ['传输中断', (_req, res) => { res.writeHead(200, { 'content-length': 12 }); res.write('half'); setImmediate(() => res.destroy()) }, 'download_failed'],
    ['0字节', (_req, res) => res.end(), 'download_failed'],
    ['HTTP失败', (_req, res) => { res.writeHead(503); res.end('fail') }, 'download_failed'],
    ['压缩响应', (_req, res) => { res.writeHead(200, { 'content-encoding': 'gzip' }); res.end('gzip') }, 'download_failed'],
  ]) await t.test(name, async t => {
    const s = await fixture(t, handler)
    await assert.rejects(s.download(), error => error.code === code)
    assert.equal(fs.existsSync(s.destination), false)
    assert.deepEqual(fs.readdirSync(s.dir), [])
  })
})

test('直链下载：既有目标文件不覆盖，失败也不删除', async t => {
  const s = await fixture(t, (_req, res) => res.end('new'))
  fs.writeFileSync(s.destination, 'user-owned')
  await assert.rejects(s.download(), /EEXIST/)
  assert.equal(fs.readFileSync(s.destination, 'utf8'), 'user-owned')
})

test('直链下载：下载期间目标被本机替换，取消清理保留后来者文件', async t => {
  const abort = new AbortController()
  const s = await fixture(t, (_req, res) => res.write('partial'))
  const pending = s.download(undefined, { signal: abort.signal })
  while (!fs.existsSync(s.destination)) await new Promise(resolve => setTimeout(resolve, 1))
  fs.renameSync(s.destination, path.join(s.dir, 'moved-own.part'))
  fs.writeFileSync(s.destination, 'new-owner')
  abort.abort()
  await assert.rejects(pending, error => error.code === 'cancelled')
  assert.equal(fs.readFileSync(s.destination, 'utf8'), 'new-owner')
})

test('直链下载：DNS/响应头/持续滴流/跨跳转共用总deadline，并支持外部取消', async t => {
  for (const kind of ['DNS', '响应头', '持续滴流', '跨跳转', '外部取消']) await t.test(kind, async t => {
    const abort = new AbortController()
    const s = await fixture(t, (req, res) => {
      if (kind === '响应头') return
      if (kind === '持续滴流' || kind === '外部取消') {
        res.write('x')
        const timer = setInterval(() => res.write('x'), 25)
        res.once('close', () => clearInterval(timer))
      } else setTimeout(() => { res.writeHead(302, { location: '/again' }); res.end() }, 45)
    }, kind === 'DNS' ? () => new Promise(() => {}) : async () => [PUBLIC])
    if (kind === '外部取消') setTimeout(() => abort.abort(), 30)
    const start = Date.now()
    await assert.rejects(s.download(undefined, { timeoutMs: 110, maxBytes: 10000, signal: abort.signal }),
      error => error.code === (kind === '外部取消' ? 'cancelled' : 'timeout'))
    assert.ok(Date.now() - start < 1000, '不能因分阶段或滴流无限续期')
    assert.equal(fs.existsSync(s.destination), false)
  })
})

test('直链下载：相对跳转成功，每跳重新DNS且只绑定本跳答案，超跳数失败', async t => {
  let count = 0
  const s = await fixture(t, (req, res) => {
    if (req.url === '/start') { res.writeHead(302, { location: '/done' }); res.end() }
    else if (req.url === '/loop') { res.writeHead(302, { location: '/loop' }); res.end() }
    else res.end('done')
  }, async () => [{ address: ++count === 1 ? '93.184.216.34' : '1.1.1.1', family: 4 }])
  await s.download('http://cdn.allowed.test/start')
  assert.deepEqual(s.resolutions, ['cdn.allowed.test', 'cdn.allowed.test'])
  assert.deepEqual(s.pins.map(rows => rows[0].address), ['93.184.216.34', '1.1.1.1'])
  fs.unlinkSync(s.destination)
  const before = s.requests.length
  await assert.rejects(s.download('http://cdn.allowed.test/loop', { maxRedirects: 2 }), error => error.code === 'redirect_limit')
  assert.equal(s.requests.length - before, 3)
  assert.equal(fs.existsSync(s.destination), false)
})

test('直链下载：每跳重新检查域名/协议/DNS，私网、映射IPv6及混合答案均不连接', async t => {
  for (const [name, next, addresses, expectedRequests] of [
    ['伪白名单后缀', 'http://allowed.test.attacker.invalid/private', [PUBLIC], 1],
    ['file协议', 'file:///etc/passwd', [PUBLIC], 1],
    ['URL凭据', 'http://user:EXAMPLE_PASSWORD@cdn.allowed.test/private', [PUBLIC], 1],
    ['重定向到127', 'http://127.0.0.1/private', [PUBLIC], 1],
    ['同源重绑定私网', '/private', [{ address: '192.168.1.2', family: 4 }], 1],
    ['IPv6链路本地', '/private', [{ address: 'fe80::1', family: 6 }], 1],
    ['IPv6 ULA', '/private', [{ address: 'fd00::1', family: 6 }], 1],
    ['IPv4映射IPv6', '/private', [{ address: '::ffff:127.0.0.1', family: 6 }], 1],
    ['公网私网混合', '/private', [PUBLIC, { address: '10.0.0.1', family: 4 }], 1],
  ]) await t.test(name, async t => {
    let lookups = 0
    const s = await fixture(t, (_req, res) => { res.writeHead(302, { location: next }); res.end() }, async () => ++lookups === 1 ? [PUBLIC] : addresses)
    await assert.rejects(s.download(), error => error.code === 'denied')
    assert.equal(s.requests.length, expectedRequests)
    assert.equal(fs.existsSync(s.destination), false)
  })
  for (const address of ['0.0.0.0', '127.1.2.3', '169.254.169.254', '172.16.0.1', '100.64.0.1', '::1', '::', '2002:7f00:1::']) {
    const s = await fixture(t, (_req, res) => res.end('must-not-reach'), async () => [{ address, family: net.isIP(address) }])
    await assert.rejects(s.download(), error => error.code === 'denied')
    assert.equal(s.requests.length, 0, address)
  }
  const literal = await fixture(t, (_req, res) => res.end('must-not-reach'))
  for (const url of ['http://127.1/private', 'http://[::ffff:7f00:1]/private']) {
    await assert.rejects(literal.download(url, { allowedHosts: ['127.0.0.1', '::ffff:7f00:1'] }), error => error.code === 'denied')
  }
  assert.equal(literal.resolutions.length, 0, '字面IP不再走DNS，也不能靠变体绕过公网检查')
  assert.equal(literal.requests.length, 0)
})
