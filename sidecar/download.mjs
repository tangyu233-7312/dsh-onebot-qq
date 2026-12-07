/** 直链HTTP下载：逐跳白名单/DNS绑定、流式字节闸、全程deadline；不处理yt-dlp或本地文件。 */
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns/promises'
import net from 'node:net'
import fs from 'node:fs/promises'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

class DownloadError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

const blockedV4 = new net.BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blockedV4.addSubnet(address, prefix, 'ipv4')
const globalV6 = new net.BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const blockedV6 = new net.BlockList()
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blockedV6.addSubnet(address, prefix, 'ipv6')
}

function publicAddress(address) {
  const family = net.isIP(address)
  if (family === 4) return !blockedV4.check(address, 'ipv4')
  // 只允许普通公网单播；映射IPv4、NAT64、ULA、链路本地等转换/特殊前缀一律不放行。
  return family === 6 && globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6')
}

function checkedUrl(value, allowedHosts) {
  let url
  try { url = new URL(value) } catch { throw new DownloadError('denied', '下载URL无效') }
  if (!['http:', 'https:'].includes(url.protocol)) throw new DownloadError('denied', '下载只允许HTTP或HTTPS')
  if (url.username || url.password) throw new DownloadError('denied', '下载URL不允许包含登录凭据')
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  const allowed = Array.isArray(allowedHosts) && allowedHosts.some(value => {
    const suffix = String(value || '').trim().toLowerCase().replace(/\.$/, '')
    return suffix && (host === suffix || host.endsWith('.' + suffix))
  })
  if (!allowed) throw new DownloadError('denied', '下载域名不在白名单')
  return { url, host }
}

function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const aborted = () => { cleanup(); reject(signal.reason) }
    const cleanup = () => signal.removeEventListener('abort', aborted)
    signal.addEventListener('abort', aborted, { once: true })
    Promise.resolve(promise).then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
}

function pinnedLookup(addresses) {
  return (_host, options, callback) => {
    if (options?.all) return callback(null, addresses.map(({ address, family }) => ({ address, family })))
    const family = typeof options === 'number' ? options : options?.family
    const selected = addresses.find(value => !family || value.family === family)
    if (!selected) return callback(new DownloadError('denied', 'DNS没有可用的公网地址'))
    callback(null, selected.address, selected.family)
  }
}

/** dependencies只用于隔离测试DNS/连接边界；业务配置不能传入自定义解析器或请求器。 */
export async function downloadHttp(value, destination, {
  allowedHosts = [], maxBytes = 250 * 1048576, timeoutMs = 300000, maxRedirects = 3, signal: externalSignal,
} = {}, dependencies = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isFinite(timeoutMs) || timeoutMs < 1
    || !Number.isSafeInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 10) {
    throw new DownloadError('download_failed', '下载预算配置无效')
  }
  const controller = new AbortController()
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal
  const timer = setTimeout(() => controller.abort(new DownloadError('timeout', '直链下载超过总时间预算')), timeoutMs)
  const lookup = dependencies.lookup || dns.lookup
  let response, file, identity, created = false
  try {
    let current = value
    for (let redirects = 0; ; redirects += 1) {
      signal.throwIfAborted()
      const { url, host } = checkedUrl(current, allowedHosts)
      const literal = net.isIP(host)
      const addresses = literal ? [{ address: host, family: literal }]
        : await abortable(lookup(host, { all: true, verbatim: true }), signal)
      signal.throwIfAborted()
      if (!Array.isArray(addresses) || !addresses.length || addresses.some(item => !publicAddress(item?.address)
        || Number(item.family) !== net.isIP(item.address))) {
        throw new DownloadError('denied', '下载DNS包含非公网或无效地址')
      }
      const request = dependencies.request || (url.protocol === 'https:' ? https.request : http.request)
      response = await new Promise((resolve, reject) => {
        const req = request(url, {
          method: 'GET', signal, agent: false, lookup: pinnedLookup(addresses), autoSelectFamily: true,
          headers: { 'accept-encoding': 'identity' }, maxHeaderSize: 16 * 1024,
        }, res => {
          // DNS/文件打开等await期间也可能被对端中断；pipeline随后仍会读取errored状态。
          res.on('error', () => {})
          resolve(res)
        })
        req.once('error', reject)
        req.end()
      })
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const location = response.headers.location
        response.destroy()
        if (!location) throw new DownloadError('download_failed', '下载重定向缺少目标地址')
        if (redirects >= maxRedirects) throw new DownloadError('redirect_limit', '下载重定向次数超过上限')
        try { current = new URL(location, url).href } catch { throw new DownloadError('denied', '下载重定向URL无效') }
        continue
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new DownloadError('download_failed', '下载返回HTTP ' + response.statusCode)
      }
      const length = response.headers['content-length']
      if (length !== undefined) {
        const announced = /^\d+$/.test(String(length)) ? Number(length) : NaN
        if (!Number.isSafeInteger(announced) || announced < 0) throw new DownloadError('download_failed', '下载响应长度无效')
        if (announced > maxBytes) throw new DownloadError('too_big', '下载响应长度超过字节上限')
      }
      const encoding = String(response.headers['content-encoding'] || 'identity').toLowerCase()
      if (encoding !== 'identity') throw new DownloadError('download_failed', '直链下载不接受压缩HTTP响应')
      signal.throwIfAborted()
      file = await fs.open(destination, 'wx')
      created = true
      identity = await file.stat({ bigint: true })
      let size = 0
      const budget = new Transform({ transform(chunk, _encoding, done) {
        size += chunk.length
        if (size > maxBytes) return done(new DownloadError('too_big', '下载累计字节超过上限'))
        done(null, chunk)
      } })
      await pipeline(response, budget, file.createWriteStream(), { signal })
      signal.throwIfAborted()
      if (!size) throw new DownloadError('download_failed', '下载到0字节')
      return { file: destination, size }
    }
  } catch (error) {
    response?.destroy()
    if (file) await file.close().catch(() => {})
    if (created) {
      try {
        const current = await fs.lstat(destination, { bigint: true })
        // 调用方使用每请求独占目录；仍核对fd身份，避免并发替换后误删后来者。
        if (identity && current.isFile() && current.dev === identity.dev && current.ino === identity.ino) await fs.unlink(destination)
      } catch (cleanupError) {
        if (cleanupError?.code !== 'ENOENT') throw new DownloadError('cleanup_failed', '直链下载失败且临时文件清理失败，请检查工作目录权限')
      }
    }
    if (signal.aborted) throw signal.reason instanceof DownloadError ? signal.reason : new DownloadError('cancelled', '直链下载已取消')
    if (error instanceof DownloadError) throw error
    const code = /^[A-Z0-9_]+$/.test(String(error?.code || '')) ? '（' + error.code + '）' : ''
    throw new DownloadError('download_failed', '直链HTTP下载失败' + code)
  } finally {
    clearTimeout(timer)
    if (file) await file.close().catch(() => {})
  }
}
