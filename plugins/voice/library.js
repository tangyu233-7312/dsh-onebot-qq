import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const pexec = promisify(execFile)

/** 在曲库里模糊找歌：整名匹配 → 包含匹配。 */
function findSong(dir, query) {
  let files = []
  try {
    files = fs.readdirSync(dir).filter(f => /\.(mp3|wav|flac|m4a|ogg|aac)$/i.test(f))
  } catch { return { ok: false, reason: `曲库目录读不到：${dir}` } }
  if (!files.length) return { ok: false, reason: '曲库是空的' }
  const q = String(query || '').trim()
  if (!q) return { ok: false, reason: '没说歌名' }
  const norm = (s) => s.toLowerCase().replace(/[\s_\-()[\]（）·]/g, '')
  const nq = norm(q)
  const exact = files.find(f => norm(path.parse(f).name) === nq)
  if (exact) return { ok: true, file: path.join(dir, exact), name: exact }
  const partial = files.filter(f => norm(path.parse(f).name).includes(nq))
  if (partial.length === 1) return { ok: true, file: path.join(dir, partial[0]), name: partial[0] }
  if (partial.length > 1) {
    return {
      ok: false,
      reason: `找到 ${partial.length} 首相关的，说得具体点：`
        + partial.slice(0, 3).map(f => path.parse(f).name).join(' / '),
    }
  }
  return { ok: false, reason: `曲库里没有「${q}」（共 ${files.length} 首）` }
}


const AUDIO_EXT = /\.(mp3|wav|flac|m4a|ogg|aac)$/i

/**
 * 读 Windows 系统代理（Clash 开了「系统代理」就写在这里）。
 * Node 进程不继承这个设置，而 B 站搜索接口无代理会稳定 412，所以得自己拿。
 * 返回值形如 "127.0.0.1:7897"；没开代理返回空串。
 */
function detectSystemProxy() {
  if (process.platform !== 'win32') return ''
  try {
    const out = execFileSync('reg', [
      'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '/v', 'ProxyServer',
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
    const m = /ProxyServer\s+REG_SZ\s+(\S+)/.exec(out)
    if (!m) return ''
    const raw = m[1].trim()
    // 可能是 "127.0.0.1:7897"，也可能是 "http=1.2.3.4:8080;https=1.2.3.4:8080"
    if (raw.includes('=')) {
      const h = /https?=([^;]+)/.exec(raw)
      return h ? h[1].trim() : ''
    }
    return raw
  } catch { return '' }
}

/** 代理参数：配置优先，其次系统代理，都没有就空。 */
function proxyArg(cfg) {
  const custom = String(cfg?.biliProxy || '').trim()
  const host = custom || detectSystemProxy()
  if (!host) return []
  const url = /^https?:\/\//.test(host) ? host : `http://${host}`
  return ['--proxy', url]
}


/**
 * 取入站文件的字节。逻辑照抄 file-transfer 的 fetchFileBytes（那套已被真机验证）：
 *   · url 是本地缓存路径 → 直接读；· url 是 http → 下载；· 直链缺失/过期 → 通过 OneBot 回源。
 */
async function fetchRemote(bot, f, ctx = {}, timeoutMs = 180_000) {
  const src = String(f?.url || f?.path || '')
  if (src && fs.existsSync(src) && fs.statSync(src).isFile()) return fs.readFileSync(src)
  let directError
  if (/^https?:\/\//.test(src)) {
    try {
      const res = await fetch(src, { signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    } catch (e) { directError = e }
  }
  if (f?.fileId && typeof bot.onebot?.getFileUrl === 'function') {
    const url = await bot.onebot.getFileUrl(f.fileId, { ...ctx, fileHash: f?.fileHash || '' })
    if (url) {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) throw new Error(`溯源直链 HTTP ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    }
  }
  if (f?.fileId && typeof bot.onebot?.getFile === 'function') {
    const info = await bot.onebot.getFile(f.fileId)
    const local = info?.file
    if (local && fs.existsSync(local) && fs.statSync(local).isFile()) return fs.readFileSync(local)
    if (info?.url && /^https?:\/\//.test(info.url)) {
      const res = await fetch(info.url, { signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) throw new Error(`溯源直链 HTTP ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    }
  }
  if (directError) throw new Error(`原文件直链下载失败，且未取得新的可下载地址：${directError.message}`)
  throw new Error(src ? `无法识别的文件地址: ${src.slice(0, 60)}` : '文件段没有可取的地址')
}


/** 曲库目录：配置优先，留空用 <dataDir>/music_mp3（用户指定的默认位置）。 */
function musicDirOf(cfg, core) {
  const custom = String(cfg?.musicDir || '').trim()
  if (custom) return custom
  const base = String(core?.dataDir || process.env.DSH_HOME || '').trim()
  return base ? path.join(base, 'music_mp3') : path.join(os.homedir(), '.dsh', 'dsh-onebot-qq', 'music_mp3')
}

/** 标题里出现这些词的大概率不是想唱的原曲（翻唱/鬼畜/伴奏/合集）。 */
const BILI_BAD = /翻唱|鬼畜|MAD|mad|合集|全集|直播|reaction|钢琴|伴奏|纯音乐|instrumental|karaoke|鼓谱|曲谱|简谱|教学|教程|切片|名场面|搬运/i

/**
 * B 站搜索。**用 yt-dlp 而不是官方 API** —— 官方 `/x/web-interface/search/type` 有风控，
 * 不带 cookie 直接返回 HTML 页面（实测），yt-dlp 的 `bilisearchN:` 已经把风控处理掉了。
 * 代价：每个结果要解析详情（5 条约 7 秒），只在「本地没有 + 要下载」时调用。
 */
/**
 * yt-dlp 的调用方式：优先用系统里的可执行文件 `yt-dlp`，没有才退回 `<py> -m yt_dlp`。
 *
 * 为什么要两条路：两种安装形态在不同机器上都常见 ——
 *   · pip 装 → 可以用 `python -m yt_dlp`（本包原来只支持这种）；
 *   · 官方单文件 / 发行版包 → `yt-dlp` 直接可执行，但**不是** python 模块。
 * 2026-11-12 踩过：NAS 上是后者，报 `No module named yt_dlp`，点歌就卡死在这一步。
 * 探测结果缓存在模块级，避免每次点歌都 spawn 一次。
 */
let ytdlpExeCache  // undefined=未探测; null=没有; string=可执行文件路径
function ytdlpCmd(py) {
  if (ytdlpExeCache !== undefined) return ytdlpExeCache ? { cmd: ytdlpExeCache, prefix: [] } : { cmd: py, prefix: ['-m', 'yt_dlp'] }
  const candidates = process.platform === 'win32'
    ? ['yt-dlp.exe', 'yt-dlp']
    : ['yt-dlp', '/usr/local/bin/yt-dlp', '/usr/bin/yt-dlp', path.join(os.homedir(), '.local', 'bin', 'yt-dlp')]
  for (const c of candidates) {
    try {
      const r = execFileSync(c, ['--version'], { timeout: 10_000, windowsHide: true, stdio: 'pipe' })
      if (String(r || '').trim()) { ytdlpExeCache = c; return { cmd: c, prefix: [] } }
    } catch { /* 试下一个 */ }
  }
  ytdlpExeCache = null
  return { cmd: py, prefix: ['-m', 'yt_dlp'] }
}

async function searchBili(py, keyword, limit = 5, proxy = []) {
  const yt = ytdlpCmd(py)
  const { stdout } = await pexec(yt.cmd, [
    ...yt.prefix, '--dump-json', '--no-warnings', '--no-playlist',
    ...proxy,
    '--playlist-items', `1-${limit}`,
    `bilisearch${limit}:${keyword}`,
  ], { timeout: 180_000, maxBuffer: 32 << 20, windowsHide: true })
  const list = String(stdout || '').trim().split('\n').filter(Boolean).map(l => {
    try {
      const j = JSON.parse(l)
      return {
        bvid: String(j.id || ''),
        title: String(j.title || ''),
        author: String(j.uploader || j.channel || ''),
        duration: Number(j.duration) || 0,   // 秒
      }
    } catch { return null }
  }).filter(v => v && v.bvid)
  if (!list.length) throw new Error('yt-dlp 没返回任何搜索结果')
  return list
}

/** 给候选打分：纯音频 > MV，正常歌长 > 合集/切片。抽出来给「逐个试」排序复用。 */
function scoreBili(v) {
  const t = Number(v?.duration) || 0
  let score = 0
  // MV 版常带对白/环境音，分离时会一起吞进 vocals 轨
  if (/(^|[^A-Za-z])MV([^A-Za-z]|$)|官方|片尾曲|片头曲/.test(String(v?.title || ''))) score -= 6
  // 纯音频搬运一般标「无损 / Hi-Res / 音质」，这类源最干净
  if (/无损|Hi-?Res|音质|高音质|lossless/i.test(String(v?.title || ''))) score += 5
  if (t >= 180 && t <= 420) score += 10   // 正常歌曲
  else if (t > 480) score -= 5            // 合集/长视频
  else if (t > 0 && t < 90) score -= 8    // 切片/短视频
  return score
}

/** 用 yt-dlp 下 B 站音频到曲库。返回落地文件路径。 */
async function downloadBili(py, bvid, dir, proxy = []) {
  await fsp.mkdir(dir, { recursive: true })
  const before = new Set(fs.readdirSync(dir))
  const outTpl = path.join(dir, '%(title)s.%(ext)s')
  const yt = ytdlpCmd(py)
  const { stderr } = await pexec(yt.cmd, [
    ...yt.prefix, '-f', 'bestaudio/best', '-x', '--audio-format', 'mp3',
    '--audio-quality', '0', '--no-playlist', '--no-progress',
    ...proxy,
    '-o', outTpl, `https://www.bilibili.com/video/${bvid}`,
  ], { timeout: 300_000, maxBuffer: 32 << 20, windowsHide: true })
  const added = fs.readdirSync(dir).filter(f => !before.has(f) && /\.mp3$/i.test(f))
  if (!added.length) throw new Error(`yt-dlp 没产出文件${stderr ? '：' + String(stderr).trim().split('\n').slice(-2).join(' | ').slice(0, 200) : ''}`)
  return path.join(dir, added[0])
}

export { AUDIO_EXT, BILI_BAD, findSong, proxyArg, fetchRemote, musicDirOf, searchBili, scoreBili, downloadBili }
