/**
 * voice — 语音子插件（id: 'voice', order: 50）
 *
 * 两条路，**各自独立开关**：
 *   · 语音输出（speak）—— TTS 生成人声 → RVC 换成音色模型 → QQ 语音
 *   · 唱歌（sing）    —— 曲库找歌 → ft 分离人声/伴奏 → RVC 换音色 → 混回伴奏 → QQ 语音
 *
 * TTS 提供内容与语气，RVC 提供目标音色；说话和唱歌分别选择模型与变调。
 * 模型预设和手动参数共同决定推理配置，不将单首歌的调参当作通用上限。
 * 翻唱默认启用自动音高防错，支持原始模式回退；说话不启用，和声等失真仍需听感验证。
 *
 * 轮次计数保存在可信 TurnContext，用户点歌冷却保存在 ChatState；自由时间预算由内核共享管理。
 */

import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cqMedia } from '../../platform/cq-file.js'
import { createModelCatalog } from './models.js'
import { createVoiceJobs } from './jobs.js'
import { sanitizeTaskReason } from './sanitize-task-reason.js'
import { hasQuotedFileRequest } from '../file-transfer/read-consent.js'

const pexec = promisify(execFile)

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT_TTS = path.join(HERE, 'scripts', 'tts_say.py')
const SCRIPT_SILK = path.join(HERE, 'scripts', 'audio2silk.py')
/** 默认 TTS 语气；最终音色和变调由所选 RVC 模型及配置决定。 */
const DEFAULT_INSTRUCT =
  '语速轻快，比平时快一点，语调活泼上扬，句尾习惯上翘，透着股机灵和小得意，'
  + '像机灵的小女孩一口气说完一件让她骄傲的事。不要平稳播报的腔调。'
  + '说话带一点小孩子气的稚嫩感，像年纪更小的小女孩，声音小巧清脆。'

/** TTS 标签：`(得意)` `[轻笑]` 只给 TTS 演，群里看不到。 */
const TAG_PAREN = /[（(][^\s）)]{1,8}[）)]/g
const TAG_SQUARE = /\[[^\]]{1,8}\]/g

function splitText(text, keepTags = true) {
  const raw = String(text ?? '')
  const display = raw.replace(TAG_SQUARE, '').replace(TAG_PAREN, '')
    .replace(/[ \t]{2,}/g, ' ').trim()
  return { display, tts: keepTags ? raw : display }
}

function scratchOf(bot, chatKey) {
  const st = bot.state?.get?.(chatKey) ?? {}
  return (st._scratch ||= Object.create(null))
}

/** 跑一个 Python 脚本，返回它最后一行 JSON。永不抛。
 *
 *  cwd 很关键：rvc-infer.py 用的是**相对路径**（`voice-models/<你的音色>.pth`、`python/rvc-infer.py`），
 *  必须在能力包目录里执行；不传 cwd 会报 Command failed，而 stderr 里只有一堆 fairseq 日志，
 *  看不出是路径问题。
 */
async function runPy(py, args, { timeoutMs = 600_000, cwd } = {}) {
  try {
    const { stdout, stderr } = await pexec(py, args, {
      timeout: timeoutMs, maxBuffer: 64 << 20, cwd,
      // ⚠️ Windows 上 python 的 stdout 默认 GBK，Node 按 utf8 读会把中文路径读成乱码
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      windowsHide: true,
    })
    const line = String(stdout || '').trim().split('\n').filter(Boolean).pop() || ''
    if (!line) {
      const tail = String(stderr || '').trim().split('\n').slice(-2).join(' | ')
      return { ok: false, reason: `脚本无输出${tail ? `：${tail.slice(0, 200)}` : ''}` }
    }
    return JSON.parse(line)
  } catch (e) {
    // 失败时把 stderr 的最后几行带出来 —— 否则只能看到「Command failed」，无从排查
    const tail = String(e.stderr || '').trim().split('\n').filter(Boolean).slice(-3).join(' | ')
    const msg = e.killed ? `超时（${Math.round(timeoutMs / 1000)}s）` : e.message
    return { ok: false, reason: `${msg}${tail ? ` ｜ ${tail.slice(0, 260)}` : ''}`.slice(0, 300) }
  }
}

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
export default {
  id: 'voice',
  provides: ['songJobs', 'voiceModels'],
  title: '语音与唱歌',
  order: 50,

  configSchema: {
    // ── 总开关已移除（2026-10-30）───────────────────────────
    // 原来这里有个「启用这个子插件」，用户反馈是多余的：
    //   · 「语音输出」有 ttsEnabled、「唱歌」有 singEnabled，「曲库」有 autoLibrary，
    //     三个分区各自有独立开关，再套一层总开关只会"开了总开关却什么都没开"；
    //   · 而且它一关，整页只剩这一个开关，看着像坏了。
    // 现在插件加载与否走「子插件」页的停用（config.json 的 plugins.voice=false），
    // 三个分区各自有开关 —— 少一层、不重复。
    // ── 语音输出 ────────────────────────────────────────────
    ttsEnabled: {
      type: 'bool', default: false, group: '语音与唱歌',
      section: '语音输出',
      label: '启用语音输出',
      hint: '开：模型可以调 speak 工具把话念成语音。关：说话只能用文字。'
        + '和「唱歌」是两个独立开关，互不影响。',
    },
    ttsInstruct: {
      type: 'text', default: DEFAULT_INSTRUCT, group: '语音与唱歌',
      section: '语音输出',
      label: '语气指令',
      hint: '写给 TTS 的「怎么说」。实测教训：别写「稚嫩/奶气/软」，会让语速掉 36%、音高降 40Hz，'
        + '是反效果。要幼就调下面的 pitch，要快就用 atempo。',
    },
    ttsVoice: {
      type: 'str', default: '冰糖', group: '语音与唱歌',
      section: '语音输出',
      label: 'TTS 底音色',
      hint: 'MiMo 内置音色：冰糖 / 茉莉（女）、苏打 / 白桦（男）。'
        + '它只是「原料」，最终音色由 RVC 模型决定。',
    },
    ttsPitch: {
      type: 'str', default: '', group: '语音与唱歌',
      section: '语音输出',
      label: '说话变调（半音）',
      hint: '留空使用所选模型的说话预设；填 0 表示不变调，正负数表示升降半音。',
    },
    ttsModelId: {
      type: 'enum', default: '', group: '语音与唱歌', section: '语音输出', label: '说话 RVC 音色',
      options: kernel => kernel?.shared?.voiceModels?.options?.() || [{ value: '', label: '沿用原有默认音色' }],
      helper: kernel => kernel?.shared?.voiceModels?.defaultId?.() || '',
      hint: '仅控制说话音色。权重、索引与推荐参数由模型清单绑定；离线保留已保存选择。',
    },
    ttsAtempo: {
      type: 'str', default: '1.1', group: '语音与唱歌',
      section: '语音输出',
      label: '说话语速倍率',
      hint: 'ffmpeg atempo，**变速不变调**。1.1 = 快 10%。这是唯一能精确控语速的地方，'
        + 'instruct 里写「快」不准。',
    },
    ttsMaxChars: {
      type: 'int', default: 60, min: 2, max: 300, step: 1, group: '语音与唱歌',
      section: '语音输出',
      label: '单条最多念几个字',
      hint: '超过就不念（返回 ok:false）。人设是短句，60 够用。',
    },
    ttsPerTurn: {
      type: 'int', default: 1, min: 0, max: 5, step: 1, group: '语音与唱歌',
      section: '语音输出',
      label: '每轮最多几条',
      hint: '语音比文字占耳朵，一轮一条就够。0 = 不允许主动发。',
    },

    // ── 唱歌 ───────────────────────────────────────────────
    singEnabled: {
      type: 'bool', default: false, group: '语音与唱歌',
      section: '唱歌',
      label: '启用唱歌',
      hint: '开：模型可以调 sing 工具点歌。独立开关，关掉不影响语音输出。',
    },
    singPitch: {
      type: 'str', default: '', group: '语音与唱歌',
      section: '唱歌',
      label: '唱歌变调（半音）',
      hint: '留空使用所选模型的翻唱预设；填 0 表示不变调。适合的变调取决于原唱音域和目标模型。',
    },
    singModelId: {
      type: 'enum', default: '', group: '语音与唱歌', section: '唱歌', label: '翻唱 RVC 音色',
      options: kernel => kernel?.shared?.voiceModels?.options?.() || [{ value: '', label: '沿用原有默认音色' }],
      helper: kernel => kernel?.shared?.voiceModels?.defaultId?.() || '',
      hint: '与说话音色独立。切换只影响新任务，不复用其他音色的翻唱成品。',
    },
    singPitchGuard: {
      type: 'enum', default: 'auto', group: '语音与唱歌', section: '唱歌', label: '音高检查',
      options: [{ value: 'auto', label: '自动防错' }, { value: 'original', label: '原始' }],
      hint: '自动防错：复核可疑音高和短暂起音断点；原始：保留提取结果。仅影响翻唱，不改变说话。',
    },
    singMaxSeconds: {
      type: 'int', default: 300, min: 30, max: 600, step: 10, group: '语音与唱歌',
      section: '唱歌',
      label: '单首时长上限（秒）',
      hint: '超过这个长度的歌不唱。实测 260 秒的歌能作为单条语音发出（770KB silk）。',
    },
    singCooldownMin: {
      type: 'int', default: 10, min: 0, max: 1440, step: 1, group: '语音与唱歌',
      section: '唱歌',
      label: '别人的点歌冷却（分钟）',
      hint: '除主人外，同一个人在同一个会话里点过一首后，要等这么久才能再点。0 = 不冷却。设这个是因为一首歌要跑 40~90 秒，不限的话很容易被连着点爆。',
    },
    singMasterFree: {
      type: 'bool', default: true, group: '语音与唱歌',
      section: '唱歌',
      label: '主人不受冷却和轮次限制',
      hint: '开：主人点歌想唱几首唱几首、不用等冷却。关：主人也按上面的规则来。',
    },
    singPerTurn: {
      type: 'int', default: 1, min: 0, max: 2, step: 1, group: '语音与唱歌',
      section: '唱歌',
      label: '每轮最多几首',
      hint: '唱歌一次要 40~90 秒，一轮一首就够。0 = 不允许主动唱。',
    },

    // ── 运维 ───────────────────────────────────────────────
    ttsPython: {
      type: 'str', default: '', group: '语音与唱歌', section: '运维',
      label: 'TTS 用的 python',
      hint: '留空 = 用 PATH 里的 python。需要装 edge-tts、pysilk。用来跑 tts_say.py 和 audio2silk.py。\n'
        + 'Windows 示例：C:/Python310/python.exe（正斜杠，别用反斜杠）。',
    },
    rvcPython: {
      type: 'str', default: '', group: '语音与唱歌', section: '运维',
      label: 'RVC 用的 python',
      hint: '留空 = 用 PATH 里的 python。需要装 rvc-python + torch。**必须是 Python 3.10** —— '
        + '3.11 起 fairseq/hydra 的可变 dataclass 默认值会直接报错。\n'
        + '想用 GPU：先装 CUDA 版 torch，再用 python rvc-infer.py info 确认 cudaAvailable=true。',
    },
    rvcDir: {
      type: 'str', default: '', group: '语音与唱歌', section: '运维',
      label: 'RVC 能力包目录',
      hint: '留空 = <数据目录>/singing-pack。里面要有：\n'
        + '· python/rvc-infer.py（仓库 tools/singing-pack/ 里有）\n'
        + '· voice-models/<名字>.pth 与 .index（**你自己训练的，仓库不含**）\n'
        + '· songs/（分离人声时的临时工作目录，会自动建）',
    },
    singModel: {
      type: 'str', default: '', group: '语音与唱歌', section: '运维',
      label: '音色模型文件名',
      hint: '留空 = 自动用 <侧车目录>/voice-models 下找到的第一个 .pth（同名的 .index 会一起带上）。\n'
        + '填了就用它（可以不带 .pth 后缀）。换音色不用改代码，改这里就行。\n'
        + '⚠️ 模型要自己训练或自己准备 —— 本包不附带任何人的音色模型。',
    },
    apiKey: {
      type: 'str', default: '', group: '语音与唱歌', section: '运维',
      label: 'MiMo API Key',
      hint: '只在语音输出时需要。也可写在实例 config 的 credentials.mimoTts。',
    },
    remoteUrl: {
      type: 'str', default: '', group: '语音与唱歌', section: 'PC 算力网关',
      label: 'PC 算力网关地址',
      hint: '例 http://<PC 的局域网 IP>:9000 。留空 = 只用本机进程（老行为）。\n'
        + '填了之后：语音和唱歌交给 PC；连不上或模型不可用时明确报错，不偷偷替换音色。\n'
        + '⚠️ NAS 没 GPU，本机没有 RVC 时留空等于唱歌不可用。\n'
        + '网关是独立程序，不在本仓库内（见 PC算力网关-20261112/README.md）。',
    },
    remoteToken: {
      type: 'str', default: '', group: '语音与唱歌', section: 'PC 算力网关',
      label: 'PC 算力网关 Token',
      hint: '和网关 config.json 里的 token 一致。填了地址不填 token 会被网关 401 拒绝。',
    },
    autoSpeak: {
      type: 'bool', default: false, group: '语音与唱歌', section: '运维',
      label: '自动朗读每条回复',
      hint: '开：每条回复都念一遍（另发一条语音）。关：只靠模型主动调 speak。',
    },
    autoLibrary: {
      type: 'bool', default: true, group: '语音与唱歌',
      section: '曲库',
      label: '收取明确引用的音频文件',
      hint: '仅本机计算模式：群聊原生引用音频文件并同条原生@、私聊引用音频文件后，才收入本机曲库；直接发文件不收。配置PC网关的远程模式不在请求端自动收曲库，由PC维护曲库与计算。超大文件跳过。'
    },
    musicDir: {
      type: 'str', default: '', group: '语音与唱歌',
      section: '曲库',
      label: '曲库目录',
      hint: '留空 = <数据目录>/music_mp3（即 dsh-onebot-qq/music_mp3）。群友发的音频、B 站下载的歌都放这里。',
    },
    biliProxy: {
      type: 'str', default: '', group: '语音与唱歌',
      section: '曲库',
      label: 'B站代理地址',
      hint: '留空 = 自动读 Windows 系统代理（Clash 开「系统代理」时通常是 127.0.0.1:7897）。B 站搜索不走代理会报 412；BV 号下载则不需要代理。',
    },
    biliSearch: {
      type: 'bool', default: true, group: '语音与唱歌',
      section: '曲库',
      label: '本地没有就去 B 站找',
      hint: '开：点歌时曲库里没有，自动去 B 站搜索并下载音频（用 yt-dlp）。关：只在本地曲库找，找不到就如实说没有。',
    },
    libraryMaxMB: {
      type: 'int', default: 50, min: 1, max: 500, step: 1, group: '语音与唱歌',
      section: '曲库',
      label: '单个音频大小上限（MB）',
      hint: '超过这个大小的入站音频不入库，避免一条大文件把磁盘吃满。',
    },
  },

  setup(bot) {
    const cfg = () => bot.cfg || {}
    const log = bot.log || console
    const ttsOn = () => cfg().ttsEnabled === true
    const singOn = () => cfg().singEnabled === true
    const requesterOf = turn => Number(turn?.senderQq) > 0
      ? Number(turn.senderQq) : Number(turn?.voiceRequesterQq) || 0
    const isMasterQq = qq => Number(qq) > 0 && Number(qq) === Number(bot.core?.adminQq)
    // 路径全部可配；留空时回落「PATH 里的 python」与「<dataDir>/singing-pack」，
    // 不再写死任何一台机器的绝对路径（原版这里硬编码了开发机的 E:/ D:/ 路径）
    //
    // ⚠️ 默认解释器按平台取：Linux/macOS 通行的是 python3，没有 python
    // （2026-11-12 踩过：NAS 上点歌去 B 站搜时报 spawn python ENOENT，脚本里写死 python 就成了死路）。
    // Windows 上 python3 往往不存在，仍用 python。
    const pyDefault = process.platform === 'win32' ? 'python' : 'python3'
    const pyTts = () => String(cfg().ttsPython || pyDefault)
    const pyRvc = () => String(cfg().rvcPython || pyDefault)
    const rvcDir = () => {
      const custom = String(cfg().rvcDir || '').trim()
      if (custom) return custom
      const base = String(bot.core?.dataDir || '').trim()
      return base ? path.join(base, 'singing-pack')
        : path.join(os.homedir(), '.dsh', 'dsh-onebot-qq', 'singing-pack')
    }
    const tmp = () => path.join(os.tmpdir(), 'dsh-qq-voice')
    const catalog = createModelCatalog({ cfg, dataDir: bot.core?.dataDir || '', rvcDir })
    if (bot.shared) bot.shared.voiceModels = catalog
    const selection = kind => catalog.selection(kind)
    const pitchOf = kind => String(cfg()[kind === 'tts' ? 'ttsPitch' : 'singPitch'] ?? '').trim()
    const pitchGuardMode = () => cfg().singPitchGuard === 'original' ? 'original' : 'auto'
    const modelRequest = kind => ({
      modelId: selection(kind),
      ...(selection(kind) ? {} : { model: String(cfg().singModel || '') }),
      pitch: pitchOf(kind),
      ...(kind === 'sing' ? { pitchGuard: pitchGuardMode() } : {}),
    })

    // ── PC 算力网关（NAS 专用） ─────────────────────────────────────────────
    // NAS 没有 GPU，语音/唱歌的本机进程跑不动。这里给一条「发到 PC 算」的路：
    //   · remoteUrl 留空   → 完全不碰这段，行为与老版本一致；
    //   · 填了但连不上     → 明确失败，避免在 NAS 上继续重试或换音色；
    //   · 填了且连得上     → 走 PC。
    const remoteCfg = () => String(cfg().remoteUrl || '').trim().replace(/\/+$/, '')
    const remoteTok = () => String(cfg().remoteToken || '').trim()

    /** 调网关。返回 { ok, ... } 或 { ok:false, unreachable:true, reason }。永不抛。 */
    const requestSignal = (signal, timeoutMs) => signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs)

    async function remoteCall(pathname, body, { timeoutMs = 180_000, signal } = {}) {
      const base = remoteCfg()
      if (!base) return { ok: false, unreachable: true, reason: '没配 PC 算力网关地址' }
      try {
        signal?.throwIfAborted()
        const r = await fetch(base + pathname, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(remoteTok() ? { Authorization: 'Bearer ' + remoteTok() } : {}),
          },
          body: typeof body === 'string' ? body : JSON.stringify(body),
          signal: requestSignal(signal, timeoutMs),
        })
        const text = await r.text()
        if (!r.ok) {
          return { ok: false, unreachable: r.status === 401 || r.status === 403, uncertain: r.status >= 500,
            reason: sanitizeTaskReason(`网关 HTTP ${r.status}：${text.slice(0, 160)}`) }
        }
        return JSON.parse(text)
      } catch (e) {
        if (signal?.aborted) return { ok: false, cancelled: true, reason: '已取消远端任务提交' }
        const why = e?.name === 'TimeoutError' ? '超时' : (e?.cause?.code || e?.code || e?.message || '未知错误')
        return { ok: false, unreachable: true, uncertain: true,
          reason: sanitizeTaskReason(`连不上 PC 算力网关（${base}）：${why}`) }
      }
    }

    /** 轮询任务直到完成。PC 那边下载+RVC 要几十秒，所以这里等。 */
    async function remoteWait(jobId, { timeoutMs = 180_000, intervalMs = 2_000, signal } = {}) {
      const base = remoteCfg()
      if (!base) return { ok: false, reason: 'PC 算力网关地址未配置' }
      const deadline = Date.now() + timeoutMs
      let last = { ok: false }
      while (Date.now() < deadline) {
        signal?.throwIfAborted()
        try {
          const r = await fetch(`${base}/job/${encodeURIComponent(jobId)}`, {
            headers: remoteTok() ? { Authorization: 'Bearer ' + remoteTok() } : {},
            signal: requestSignal(signal, 15_000),
          })
          last = await r.json()
          if (last && last.state === 'done') return last
          if (last && ['failed', 'error', 'cancelled', 'not_found', 'expired'].includes(String(last.state).toLowerCase())) {
            return { ...last, ok: false, reason: last.result?.reason || last.reason || `PC 唱歌任务状态：${last.state}` }
          }
          if (last && last.ok === false && !last.state) return last   // 明确失败
        } catch (e) {
          if (signal?.aborted) throw e
          last = { ok: false, reason: `轮询失败：${e?.message || e}` }
        }
        await new Promise((resolve, reject) => {
          const finish = () => { signal?.removeEventListener('abort', abort); resolve() }
          const abort = () => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', abort)
            reject(signal.reason || new DOMException('已取消', 'AbortError'))
          }
          const timer = setTimeout(finish, intervalMs)
          if (signal?.aborted) abort()
          else signal?.addEventListener('abort', abort, { once: true })
        })
      }
      return { ...last, ok: false, reason: '等 PC 出结果超时' }
    }

    /** 网关是否在线 —— 结果缓 30 秒，避免每条语音都先探一次。 */
    let remoteHealthAt = 0
    let remoteHealthOk = false
    async function remoteAlive({ signal } = {}) {
      const base = remoteCfg()
      if (!base) return false
      signal?.throwIfAborted()
      if (Date.now() - remoteHealthAt < 30_000) return remoteHealthOk
      remoteHealthAt = Date.now()
      try {
        const r = await fetch(base + '/health', {
          headers: remoteTok() ? { Authorization: 'Bearer ' + remoteTok() } : {},
          signal: requestSignal(signal, 3_000),
        })
        remoteHealthOk = r.ok
        return r.ok
      } catch (error) {
        if (signal?.aborted) throw error
        remoteHealthOk = false
        return false
      }
    }

    /**
     * 音色模型文件名。**不要写死具体名字**（2026-10-30 改）：
     *   · 功能上：写死意味着换一个音色就得改代码；
     *   · 隐私上：把某人训练的具体模型名放进公开仓库不合适。
     * 新版按 ID 精确读取子目录清单；根目录扫描只为未迁移的旧配置保留。
     */
    function modelOf(kind = 'tts') {
      const selected = selection(kind) || catalog.defaultId()
      if (selected) {
        const m = catalog.local().find(m => m.id === selected)
        if (!m) return { model: '', index: '', error: `所选音色不可用：${selected}` }
        return { ...m, pitch: pitchOf(kind) || String(m.defaults[kind === 'tts' ? 'ttsPitch' : 'singPitch']) }
      }
      const explicit = String(cfg().singModel || '').trim()
      if (explicit) {
        const base = explicit.replace(/\.pth$/i, '')
        return { model: `voice-models/${base}.pth`, index: `voice-models/${base}.index`, pitch: pitchOf(kind) || (kind === 'tts' ? '2' : '4') }
      }
      try {
        const dir = path.join(rvcDir(), 'voice-models')
        const pth = fs.readdirSync(dir).find((f) => /\.pth$/i.test(f))
        if (pth) {
          const base = pth.replace(/\.pth$/i, '')
          const hasIndex = fs.readdirSync(dir).some((f) => f === base + '.index')
          return { model: `voice-models/${pth}`, index: hasIndex ? `voice-models/${base}.index` : '', pitch: pitchOf(kind) || (kind === 'tts' ? '2' : '4') }
        }
      } catch { /* 目录不存在 → 没模型 */ }
      return { model: '', index: '' }
    }

    function modelArgs(m) {
      const p = m.inference
      return ['-m', m.model, ...(m.index ? ['--index', m.index] : []), '--pitch', m.pitch,
        ...(p ? ['--version', p.version, '--f0-method', p.f0_method,
          '--index-ratio', String(p.index_rate), '--rms-mix-rate', String(p.rms_mix_rate), '--protect', String(p.protect)] : [])]
    }

    const keyOf = () => String(cfg().apiKey || '').trim()
      || String(bot.credentials?.mimoTts || bot.core?.credentials?.mimoTts || '').trim()

    /** 音频 → silk → 发出去。 */
    async function sendAsVoice(target, audioPath, caption = '', { signal, turn, free = false,
      deferredTask = false, onSending, kind = 'tts' } = {}) {
      const cancelled = () => signal?.aborted || (!deferredTask && turn?._finished)
        || (free && bot.shared?.freeTime?.active(turn) !== true)
        || bot.allowedInGroup?.(target, kind) === false || !(kind === 'sing' ? singOn() : ttsOn())
      if (cancelled()) return { ok: false, cancelled: true, reason: '本次语音已取消' }
      const dir = tmp()

      // ① 配了 PC 算力网关就只让 PC 转 silk；任何失败都明确返回。
      //    为什么：转 silk 要 pysilk，而 NAS 上没有 pip（装不了）。
      //    「凡是需要 Python 依赖的活都放 PC」——这是整套设计的一致原则。
      let r = null
      const remoteBase = remoteCfg()
      if (remoteBase) {
        if (!await remoteAlive({ signal })) return { ok: false, reason: 'PC 算力网关离线，未转换语音' }
        try {
          const buf = await fsp.readFile(audioPath)
          const resp = await fetch(remoteBase + '/to-silk', {
            method: 'POST', body: buf, signal: requestSignal(signal, 120_000),
            headers: {
              'Content-Type': 'application/octet-stream',
              ...(remoteTok() ? { Authorization: 'Bearer ' + remoteTok() } : {}),
            },
          })
          if (!resp.ok) return { ok: false, reason: `PC 转语音失败：网关 HTTP ${resp.status}` }
          const js = await resp.json()
          if (js?.ok === true && typeof js.silk === 'string' && js.silk) {
            const silkPath = path.join(dir, `pc-${Date.now()}.silk`)
            await fsp.mkdir(dir, { recursive: true })
            await fsp.writeFile(silkPath, Buffer.from(js.silk, 'base64'))
            r = { ok: true, silk: silkPath, seconds: js.seconds, bytes: js.bytes }
          } else {
            return { ok: false, reason: `PC 转语音失败：${js?.reason || js?.error || '未返回 silk 音频'}` }
          }
        } catch (e) {
          return { ok: false, reason: `PC 网关转语音失败：${e?.message || e}` }
        }
      } else {
        r = await runPy(pyTts(), [SCRIPT_SILK, audioPath, dir], { timeoutMs: 300_000 })
      }
      if (!r.ok) return { ok: false, reason: `转语音失败：${r.reason}` }
      try {
        if (cancelled()) return { ok: false, cancelled: true, reason: '本次语音已取消，未发送' }
        await bot.sendMedia(target, cqMedia('record', r.silk), caption || '', {
          groupCapability: kind,
          ...(turn ? { turnCtx: turn } : {}), ...(deferredTask ? { deferredTask: true } : {}),
          ...(onSending ? { onSending } : {}),
        })
        return { ok: true, seconds: r.seconds, bytes: r.bytes }
      } catch (e) {
        return { ok: false, reason: `发送失败：${e.message}` }
      } finally {
        fsp.unlink(r.silk).catch(() => {})
      }
    }

    /** 说话：text → TTS wav → RVC → atempo → mp3。 */
    async function makeSpeech(text) {
      const { display, tts } = splitText(text, true)
      const n = display.replace(/\s/g, '').length
      if (!n) return { ok: false, reason: '没有能念的字' }
      const cap = Number(cfg().ttsMaxChars) || 60
      if (n > cap) return { ok: false, reason: `太长（${n} 字 > ${cap}）` }

      const dir = tmp()
      await fsp.mkdir(dir, { recursive: true })
      const tag = `sp-${Date.now()}`

      // ① 配了 PC 算力网关就先问 PC（NAS 算不动，RVC 还带 GPU 依赖）
      if (remoteCfg() && await remoteAlive()) {
        // 不传 apiKey：Key 只存在 PC 的网关配置里，NAS 这边什么都不用配
        const enq = await remoteCall('/tts', {
          text: tts, voice: String(cfg().ttsVoice || '冰糖'),
          instruct: String(cfg().ttsInstruct || DEFAULT_INSTRUCT),
          backend: 'mimo-builtin',
          ...modelRequest('tts'),
        }, { timeoutMs: 20_000 })
        // /tts 是排队接口：先回 job id，要轮询到 done 才有 wav。
        // 之前直接把 job 响应当成 wav 判断，所以永远「没给出 wav」。
        const rr = enq.ok && enq.job ? await remoteWait(enq.job, { timeoutMs: 600_000 }) : enq
        if (rr.ok && (rr.wav || rr.mp3)) {
          // PC 全包：TTS 合成 + RVC 音色转换都在那边做完（模型也在那边）。
          // 这里只落盘，然后交给 sendAsVoice 转 silk 发出去。
          const audioPath = path.join(dir, rr.mp3 ? `${tag}_pc.mp3` : `${tag}_pc.wav`)
          await fsp.writeFile(audioPath, Buffer.from(rr.mp3 || rr.wav, 'base64'))
          return { ok: true, audio: audioPath, via: 'pc' }
        }
        return { ok: false, reason: rr.result?.reason || rr.reason || 'PC 没给出音频' }
      } else if (remoteCfg()) {
        return { ok: false, reason: 'PC 算力网关离线，未生成语音' }
      }

      const t = await runPy(pyTts(), [SCRIPT_TTS, '--json', JSON.stringify({
        text: tts, backend: 'mimo-builtin', voice: String(cfg().ttsVoice || '冰糖'),
        instruct: String(cfg().ttsInstruct || DEFAULT_INSTRUCT),
        apiKey: keyOf(), keepTags: false, outDir: dir, saveWav: true, tag,
      })], { timeoutMs: 180_000 })
      if (!t.ok) return { ok: false, reason: `TTS 失败：${t.reason}` }
      if (!t.wav) return { ok: false, reason: 'TTS 没给 wav' }

      const wavIn = path.join(rvcDir(), 'songs', `_sp_${tag}.wav`)
      await fsp.copyFile(t.wav, wavIn)
      // TTS 的原始 wav 用不上了，立刻删 —— 之前漏了这一步，临时目录越攒越大（实测 418MB）
      fsp.unlink(t.wav).catch(() => {})
      // tts_say.py 同时会给一份 silk（我们用不上，只要 wav），也删掉
      if (t.silk) fsp.unlink(t.silk).catch(() => {})
      const mp3Out = path.join(dir, `${tag}_rvc.mp3`)
      const mdl = modelOf('tts')
      if (!mdl.model) return { ok: false, reason: mdl.error || '没有可用音色：请安装模型清单并选择说话音色' }
      const r = await runPy(pyRvc(), [
        'python/rvc-infer.py', 'infer',
        ...modelArgs(mdl),
        '-i', wavIn, '-o', mp3Out,
        '--device', 'cuda:0',
      ], { timeoutMs: 300_000 , cwd: rvcDir() })
      fsp.unlink(wavIn).catch(() => {})
      if (!r.ok) return { ok: false, reason: `RVC 失败：${r.error || r.reason}` }

      const at = String(cfg().ttsAtempo || '').trim()
      if (at && at !== '1') {
        const fast = path.join(dir, `${tag}_final.mp3`)
        try {
          await pexec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
            '-i', mp3Out, '-filter:a', `atempo=${at}`, '-b:a', '192k', fast],
          { timeout: 120_000, windowsHide: true })
          fsp.unlink(mp3Out).catch(() => {})
          return { ok: true, audio: fast }
        } catch (e) {
          log.warn(`[语音] atempo 失败，用原速: ${e.message}`)
        }
      }
      return { ok: true, audio: mp3Out }
    }

    /** 唱歌：曲库找歌 → ft 分离 + RVC → mp3。 */
    function notePitchGuard(result) {
      const guard = result?.pitchGuard
      if (guard?.mode !== 'auto') return
      if (guard.status === 'fallback' || guard.status === 'skipped') {
        log.warn(`[唱歌] 音高检查未应用：${guard.reason || guard.status}`)
      } else {
        log.info(`[唱歌] 音高检查 ${guard.status}，调整 ${guard.changedFrames || 0} 帧${guard.cacheHit ? '（复用分析）' : ''}`)
      }
    }

    async function enqueueRemoteSong(query, { signal } = {}) {
      if (!await remoteAlive({ signal })) return { ok: false, reason: 'PC 算力网关离线，未开始翻唱' }
      return remoteCall('/sing-by-name', {
        query: String(query || ''),
        ...modelRequest('sing'),
        proxy: (proxyArg(cfg()) || []).join(' '),
      }, { timeoutMs: 20_000, signal })
    }

    async function downloadRemoteSong(jobId, query, { signal } = {}) {
      const done = await remoteWait(jobId, { timeoutMs: 900_000, signal })
      if (!done.ok || !done.mp3) throw new Error(done.result?.reason || done.reason || 'PC 没唱出来')
      const dir = tmp()
      await fsp.mkdir(dir, { recursive: true })
      const outMp3 = path.join(dir, `sing-${String(jobId).replace(/[^a-zA-Z0-9_-]/g, '_')}-${Date.now()}.mp3`)
      await fsp.writeFile(outMp3, Buffer.from(done.mp3, 'base64'))
      const meta = done.result || {}
      notePitchGuard(meta)
      return { ok: true, audio: outMp3, name: meta.title || String(query || ''),
        via: 'pc', ms: meta.ms, fromBili: true }
    }

    /** 未配置 PC 网关时的本机唱歌路径；远端任务由 voiceJobs 单独执行。 */
    async function makeSong(query) {
      const libDir = musicDirOf(cfg(), bot.core)

      // ★ BV 号 / B站链接直接下，不走搜索。
      //   真机踩过：群友发「去唱这个歌：BV1qq6ZYNEj3」，模型提炼成歌名「何者」，
      //   走搜索后下不动，等于白丢了一个本来能直接下的准链接。
      let hit = null
      const bvHit = /(BV[0-9A-Za-z]{10})/.exec(String(query || ''))
      if (bvHit) {
        const bvid = bvHit[1]
        log.info(`[曲库] 收到 BV 号 ${bvid}，直接下载`)
        try {
          const file = await downloadBili(pyTts(), bvid, libDir, proxyArg(cfg()))
          hit = { ok: true, file, name: path.basename(file), fromBili: true }
          log.info(`[曲库] 已下载 ${path.basename(file)}`)
        } catch (e) {
          log.warn(`[曲库] BV ${bvid} 下载失败: ${e.message}`)
          return { ok: false, reason: `这个 BV 号下不下来：${e.message.split('｜')[0]}` }
        }
      } else {
        hit = findSong(libDir, query)
      }

      // 本地没有就去 B 站找（曲库来源③）。
      // 注意这是**兜底**：本地命中时绝不联网，避免每次点歌都白跑一趟搜索。
      if (!hit.ok && cfg().biliSearch !== false) {
        log.info(`[曲库] 本地没有「${query}」，去 B 站找`)
        try {
          const list = await searchBili(pyTts(), query, 5, proxyArg(cfg()))
          // ★ 按「像不像原曲」排序后**逐个试**：真机上搜到的第一条 404，
          //   结果整个放弃了 —— 明明后面几条都能下。
          const ranked = list.filter(v => !BILI_BAD.test(v.title))
          const ordered = ranked.length ? ranked : list
          ordered.sort((a, b) => scoreBili(b) - scoreBili(a))
          let got = null
          for (const cand of ordered.slice(0, 4)) {
            log.info(`[曲库] 试下「${cand.title.slice(0, 30)}」（${cand.bvid}）`)
            try {
              const file = await downloadBili(pyTts(), cand.bvid, libDir, proxyArg(cfg()))
              got = { file, name: path.basename(file) }
              log.info(`[曲库] 下载成功：${path.basename(file)}`)
              break
            } catch (e) {
              log.warn(`[曲库] ${cand.bvid} 下不动，换下一个：${String(e.message).split('｜')[0]}`)
            }
          }
          if (got) {
            hit = { ok: true, file: got.file, name: got.name, fromBili: true }
          } else {
            hit = { ok: false, reason: `B 站没搜到像样的「${query}」` }
          }
        } catch (e) {
          log.warn(`[曲库] B站获取失败: ${e.message}`)
          hit = { ok: false, reason: `本地没有，B 站也没拿到：${e.message}` }
        }
      }
      if (!hit.ok) return hit

      const maxSec = Number(cfg().singMaxSeconds) || 300
      try {
        const { stdout } = await pexec('ffprobe', ['-v', 'error', '-show_entries',
          'format=duration', '-of', 'csv=p=0', hit.file], { timeout: 30_000, windowsHide: true })
        const dur = Number(String(stdout).trim())
        if (dur && dur > maxSec) {
          return { ok: false, reason: `《${path.parse(hit.name).name}》有 ${Math.round(dur)} 秒，超过 ${maxSec} 秒上限` }
        }
      } catch { /* 读不到时长就不拦 */ }

      const dir = tmp()
      await fsp.mkdir(dir, { recursive: true })
      const out = path.join(dir, `sing-${Date.now()}.mp3`)
      const mdl = modelOf('sing')

      // 配了 PC 算力网关就先让 PC 算（NAS 上没有 RVC / 没有 GPU）
      if (remoteCfg() && await remoteAlive()) {
        try {
          const buf = await fsp.readFile(hit.file)
          const requestModel = modelRequest('sing')
          const resp = await fetch(remoteCfg() + '/sing', {
            method: 'POST', body: buf, signal: AbortSignal.timeout(20_000),
            headers: {
              'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(path.basename(hit.file)),
              'X-Model-Id': requestModel.modelId, 'X-Model': requestModel.model || '', 'X-Pitch': requestModel.pitch,
              'X-Pitch-Guard': requestModel.pitchGuard,
              ...(remoteTok() ? { Authorization: 'Bearer ' + remoteTok() } : {}),
            },
          })
          const enq = await resp.json()
          const js = enq.ok && enq.job ? await remoteWait(enq.job, { timeoutMs: 600_000 }) : enq
          if (js.ok && js.mp3) {
            notePitchGuard(js.result)
            await fsp.writeFile(out, Buffer.from(js.mp3, 'base64'))
            return { ok: true, audio: out, name: path.parse(hit.name).name, via: 'pc', ms: js.ms, fromBili: !!hit.fromBili }
          }
          return { ok: false, reason: js.result?.reason || js.reason || js.error || 'PC 转换失败' }
        } catch (e) {
          return { ok: false, reason: `PC 网关转换失败：${e.message}` }
        }
      } else if (remoteCfg()) {
        return { ok: false, reason: 'PC 算力网关离线，未开始翻唱' }
      }

      if (!mdl.model) return { ok: false, reason: mdl.error || '没有可用音色：请安装模型清单并选择翻唱音色' }
      const r = await runPy(pyRvc(), [
        'python/rvc-infer.py', 'infer',
        ...modelArgs(mdl),
        '-i', hit.file, '-o', out,
        '--keep-bgm', '--device', 'cuda:0',
        '--pitch-guard', pitchGuardMode(),
      ], { timeoutMs: 600_000 , cwd: rvcDir() })
      if (!r.ok) return { ok: false, reason: `转换失败：${r.error || r.reason}` }
      notePitchGuard(r)
      return { ok: true, audio: out, name: path.parse(hit.name).name, ms: r.elapsedMs, fromBili: !!hit.fromBili }
    }

    const voiceDataDir = String(bot.core?.dataDir || '').trim()
      || path.join(os.homedir(), '.dsh', 'dsh-onebot-qq')
    const voiceJobs = createVoiceJobs({
      file: path.join(voiceDataDir, 'state', 'voice-jobs.json'),
      run: async (task, { signal, markSending }) => {
        const result = await downloadRemoteSong(task.remoteJobId, task.query, { signal })
        try {
          const sent = await sendAsVoice(task.chatKey, result.audio, '', {
            signal, turn: task.turnCtx, free: task.free === true, deferredTask: true, onSending: markSending, kind: 'sing',
          })
          if (!sent.ok) throw new Error(sent.reason || '歌曲未能发送')
          if (!task.free && !task.masterFree) {
            const cdMin = Math.max(0, Number(cfg().singCooldownMin ?? 10))
            if (cdMin > 0) scratchOf(bot, task.chatKey)[`voice:singCd:${task.requesterQq || 'unknown'}`] = Date.now() + cdMin * 60_000
          }
          log.info(`[唱歌] 任务 ${task.id}《${result.name}》${sent.seconds}s / ${sent.bytes}B / 转换${result.ms}ms → ${task.chatKey}`)
        } finally {
          fsp.unlink(result.audio).catch(() => {})
        }
      },
      onError: (message, task) => {
        log.warn(`[唱歌] ${message}`)
        if (!task || task.state !== 'failed' || typeof bot.deliver !== 'function') return
        try {
          Promise.resolve(bot.deliver(task.chatKey, `唱歌任务 ${task.id} 失败：${sanitizeTaskReason(task.reason)}`, {
            turnCtx: task.turnCtx, deferredTask: true, noForward: true,
          })).catch(error => log.warn(`[唱歌] 失败回执未发送：${error.message}`))
        } catch (error) { log.warn(`[唱歌] 失败回执未发送：${error.message}`) }
      },
    })
    if (bot.shared) bot.shared.songJobs = voiceJobs.snapshot
    bot.onDispose?.(() => {
      voiceJobs.close()
      if (bot.shared?.songJobs === voiceJobs.snapshot) delete bot.shared.songJobs
    })

    // ── 工具 ①：说话 ─────────────────────────────────────────
    bot.registerTool('speak', {
      description: '把一句话念成语音发到当前会话（另发一条，不占正文）。'
        + '声音是「得意又软」的小女孩腔，可以先在心里定个情绪：在句首加 `(得意)` `(撒娇)` `(委屈)` '
        + '`(心虚)` `(轻声)` 这类标签，或在句中插 `[轻笑]` `[叹气]`，TTS 会照着演 —— **标签只给 TTS，群里看不到**。'
        + '只适合短句（默认 60 字上限）；长内容、报错、路径这类正经信息一律用文字，别念。'
        + '返回 ok:false（太长/没配/合成失败）就正常用文字说完，别解释为什么没语音。',
      parameters: {
        text: { type: 'string', description: '要念的话（可带 (情绪) / [音效] 标签）', required: true },
        caption: { type: 'string', description: '随语音附一句文字，一般不用给' },
      },
      async execute(args, exec) {
        if (!ttsOn()) return { ok: false, reason: '语音输出没开' }
        const turn = bot.currentTurn()
        const target = turn?.chatKey
        if (!target) return { ok: false, reason: '没有进行中的会话' }
        if (bot.allowedInGroup?.(target, 'tts') === false) return { ok: false, blocked: true, reason: '本群已关闭语音输出' }
        const cap = Math.max(0, Number(cfg().ttsPerTurn))
        if (cap <= 0) return { ok: false, reason: '配置不允许主动发语音，用文字说' }
        const free = bot.shared?.freeTime?.active(turn) === true
        if (exec?.signal?.aborted || turn._finished || (turn.awakeEpoch && !free)) return { ok: false, cancelled: true, reason: '本次语音已取消' }
        const sent = Number(turn.voiceSpoke) || 0
        if (!free && sent >= cap) return { ok: false, reason: `这轮已经发过 ${sent} 条语音了（上限 ${cap}）` }
        if (!free && turn.wakeKind === 'proactive' && (Number(turn.proactiveMessages) || 0) >= 2) {
          return { ok: false, reason: '主动接话这轮已经发满 2 条了' }
        }
        if (free) {
          const budget = bot.shared.freeTime.claim(turn, 'tts')
          if (!budget.ok) return budget
        }
        // 先占用本轮位置，避免并行合成绕过次数限制；失败只归还轮次，资源预算不退。
        turn.voiceSpoke = sent + 1
        let delivered = false
        try {
          const r = await makeSpeech(args?.text ?? '')
          if (!r.ok) { log.warn(`[语音] 合成失败（降级为文字）: ${r.reason}`); return r }
          const s = await sendAsVoice(target, r.audio, args?.caption || '', { signal: exec?.signal, turn, free })
          fsp.unlink(r.audio).catch(() => {})
          if (!s.ok) return s
          delivered = true
          if (!free && turn.wakeKind === 'proactive') turn.proactiveMessages = (Number(turn.proactiveMessages) || 0) + 1
          log.info(`[语音] 发出 ${s.seconds}s / ${s.bytes}B → ${target}`)
          return { ok: true, target, seconds: s.seconds }
        } finally {
          if (!delivered) turn.voiceSpoke = Math.max(0, (Number(turn.voiceSpoke) || 0) - 1)
        }
      },
    })

    // ── 工具 ②：唱歌 ─────────────────────────────────────────
    bot.registerTool('sing', {
      description: '有人点歌（「唱首 X」「来一段 X」）或自由时间里自己想唱时用：从曲库找这首歌，把原唱的人声换成角色音色、'
        + '保留原伴奏，发成语音消息。传歌名即可（可以只说一部分，会自动匹配）。'
        + '**转换要 40~90 秒**，有人等你时可以先说一句准备中；自由时间不要求逐次预告或汇报。'
        + '配置 PC 算力网关时会立即返回后台任务号并释放本轮；告知用户任务已接单，不要等待或宣称已完成。'
        + '用户明确要求取消唱歌时调用 cancel_song。'
        + '曲库里没有就如实说没有、并说可以让人把音频丢进曲库，**绝不要谎称唱了，'
        + '也不要用 TTS 念歌词冒充唱歌**。返回 ok:false 时把原因用人话说出来。',
      parameters: {
        song: { type: 'string', description: '歌名（可带歌手名，只说一部分也能匹配）。如果对方给的是 BV 号或 B 站链接，**把整串原样传进来**（如 BV1qq6ZYNEj3 或 https://www.bilibili.com/video/BVxxx）—— 那是最准的输入，别自己提炼成歌名', required: true },
      },
      async execute(args, exec) {
        if (!singOn()) return { ok: false, reason: '唱歌功能没开' }
        const turn = bot.currentTurn()
        const target = turn?.chatKey
        if (!target) return { ok: false, reason: '没有进行中的会话' }
        if (bot.allowedInGroup?.(target, 'sing') === false) return { ok: false, blocked: true, reason: '本群已关闭唱歌' }
        const scratch = scratchOf(bot, target)
        const free = bot.shared?.freeTime?.active(turn) === true
        if (exec?.signal?.aborted || turn._finished || (turn.awakeEpoch && !free)) return { ok: false, cancelled: true, reason: '本次唱歌已取消' }
        const who = requesterOf(turn)
        const masterFree = !free && isMasterQq(who) && cfg().singMasterFree !== false
        const cap = Math.max(0, Number(cfg().singPerTurn))
        if (free && cap <= 0) return { ok: false, reason: '配置不允许主动唱歌' }
        const sang = Number(turn.voiceSang) || 0

        if (!free && !masterFree) {
          // ① 轮次上限
          if (cap <= 0) return { ok: false, reason: '配置不允许主动唱歌' }
          if (sang >= cap) return { ok: false, reason: `这轮已经唱过 ${sang} 首了（上限 ${cap}）` }

          // ② 按「用户 + 会话」计时冷却
          const cdMin = Math.max(0, Number(cfg().singCooldownMin ?? 10))
          const cdKey = `voice:singCd:${who || 'unknown'}`
          const until = Number(scratch[cdKey]) || 0
          if (cdMin > 0 && until > Date.now()) {
            const left = Math.ceil((until - Date.now()) / 60000)
            return { ok: false, reason: `刚唱过啦，本鱼歇会儿…再等 ${left} 分钟` }
          }
        }
        if (remoteCfg()) {
          const query = String(args?.song ?? '')
          const turnSnapshot = {
            chatKey: target, sessionId: String(turn.sessionId || ''), senderQq: who,
            isMaster: isMasterQq(who), isGroup: turn.isGroup === true,
            groupId: Number(turn.groupId) || (target.startsWith('group:') ? Number(target.slice(6)) : null),
            subType: String(turn.subType || (target.startsWith('group:') ? 'normal' : 'friend')),
            wakeKind: String(turn.wakeKind || ''),
            ...(turn.awakeEpoch ? { awakeEpoch: turn.awakeEpoch } : {}),
          }
          const reservation = voiceJobs.reserve({
            chatKey: target, requesterQq: who, query, turnCtx: turnSnapshot,
            free, masterFree,
          })
          if (!reservation.ok) return reservation
          if (free) {
            const budget = bot.shared.freeTime.claim(turn, 'sing')
            if (!budget.ok) {
              voiceJobs.failSubmission(reservation.taskId, budget.reason)
              return budget
            }
          }
          turn.voiceSang = sang + 1
          const releaseTurnSlot = () => {
            turn.voiceSang = Math.max(0, (Number(turn.voiceSang) || 0) - 1)
          }
          try {
            const remote = await enqueueRemoteSong(query, { signal: reservation.signal })
            if (!remote.ok || !remote.job) {
              if (remote.cancelled) {
                releaseTurnSlot()
                return { ok: false, cancelled: true, reason: remote.reason || '远端任务提交已取消' }
              }
              const reason = sanitizeTaskReason(remote.reason || 'PC 网关没有返回任务号')
              const uncertain = remote.uncertain === true || (remote.ok !== false && !remote.job)
              if (uncertain) voiceJobs.markSubmissionUnknown(reservation.taskId,
                `PC 是否已接单无法确认；为避免重复计算未自动重试（${reason}）`)
              else voiceJobs.failSubmission(reservation.taskId, reason)
              releaseTurnSlot()
              return { ok: false, ...(uncertain ? { unknown: true, taskId: reservation.taskId } : {}), reason }
            }
            if (!voiceJobs.activate(reservation.taskId, remote.job)) {
              releaseTurnSlot()
              return { ok: false, cancelled: true, reason: '远端提交期间任务已取消，PC 计算可能仍会继续' }
            }
            return { ok: true, accepted: true, taskId: reservation.taskId,
              message: `唱歌任务已接单，任务号 ${reservation.taskId}；后台完成后会发回原聊天` }
          } catch (error) {
            voiceJobs.failSubmission(reservation.taskId, sanitizeTaskReason(error.message))
            releaseTurnSlot()
            return { ok: false, reason: `PC 网关任务提交失败：${sanitizeTaskReason(error.message)}` }
          }
        }

        if (free) {
          const budget = bot.shared.freeTime.claim(turn, 'sing')
          if (!budget.ok) return budget
        }
        turn.voiceSang = sang + 1
        let delivered = false
        try {
          const r = await makeSong(args?.song ?? '')
          if (!r.ok) { log.warn(`[唱歌] ${r.reason}`); return r }
          const s = await sendAsVoice(target, r.audio, '', { signal: exec?.signal, turn, free, kind: 'sing' })
          fsp.unlink(r.audio).catch(() => {})
          if (!s.ok) return s
          delivered = true
          if (!free && !masterFree) {
            const cdMin = Math.max(0, Number(cfg().singCooldownMin ?? 10))
            if (cdMin > 0) scratch[`voice:singCd:${who || 'unknown'}`] = Date.now() + cdMin * 60_000
          }
          log.info(`[唱歌] 《${r.name}》 ${s.seconds}s / ${s.bytes}B / 转换${r.ms}ms → ${target}`)
          return { ok: true, target, song: r.name, seconds: s.seconds, convertMs: r.ms }
        } finally {
          if (!delivered) turn.voiceSang = Math.max(0, (Number(turn.voiceSang) || 0) - 1)
        }
      },
    })

    bot.registerTool('cancel_song', {
      description: '取消当前 QQ 会话里的唱歌任务。用户明确说“别唱了 / 不用唱了 / 取消唱歌”时调用；普通用户只能取消自己发起的任务，主人可取消本会话任意人的任务。任务已经开始发送时不能撤回。',
      parameters: {
        taskId: { type: 'string', description: '可选任务号；留空时取消当前会话中自己最近的进行中任务' },
      },
      async execute(args = {}) {
        const turn = bot.currentTurn()
        if (!turn?.chatKey) return { ok: false, reason: '没有可信的当前会话' }
        return voiceJobs.cancel(args.taskId, {
          chatKey: turn.chatKey,
          requesterQq: requesterOf(turn),
          isMaster: isMasterQq(requesterOf(turn)),
        })
      },
    })

    bot.registerTool('song_jobs', {
      description: '查看当前 QQ 会话最近的唱歌任务状态。普通用户只看自己的任务，主人可看本会话所有任务。',
      parameters: {},
      async execute() {
        const turn = bot.currentTurn()
        if (!turn?.chatKey) return { ok: false, reason: '没有可信的当前会话' }
        return { ok: true, tasks: voiceJobs.list({ chatKey: turn.chatKey,
          requesterQq: requesterOf(turn), isMaster: isMasterQq(requesterOf(turn)) }) }
      },
    })

    bot.registerCommand?.('cancel_song', {
      permission: 'any', description: '取消自己在本会话发起的唱歌任务；主人可加任务号取消本会话任务',
      async handler(ev, args = []) {
        ev.stopped = true
        ev.stopReason = 'voice:cancel-song'
        const result = voiceJobs.cancel(args[0], {
          chatKey: ev.chatKey, requesterQq: Number(ev.sender?.qq) || 0,
          isMaster: ev.sender?.isMaster === true,
        })
        await bot.deliver(ev.chatKey, result.ok
          ? `已取消唱歌任务 ${result.taskId}。${result.reason}`
          : result.reason, { noForward: true })
      },
    })

    bot.registerCommand?.('song_jobs', {
      permission: 'any', description: '查看本会话最近的唱歌任务状态',
      async handler(ev) {
        ev.stopped = true
        ev.stopReason = 'voice:song-jobs'
        const tasks = voiceJobs.list({ chatKey: ev.chatKey, requesterQq: Number(ev.sender?.qq) || 0,
          isMaster: ev.sender?.isMaster === true })
        const text = tasks.length ? tasks.map(task => `${task.id}｜${task.song || '唱歌'}｜${task.state}${task.reason ? `：${sanitizeTaskReason(task.reason)}` : ''}`).join('\n')
          : '这个会话没有可见的唱歌任务'
        await bot.deliver(ev.chatKey, text, { noForward: true })
      },
    })

    bot.on('before-turn', async ev => {
      if (!ev.wake || !/(?:别唱了|不用唱了|取消唱歌|停止唱歌|别点歌了)/.test(String(ev.text || ''))) return
      const result = voiceJobs.cancel(null, { chatKey: ev.chatKey,
        requesterQq: Number(ev.sender?.qq) || 0, isMaster: ev.sender?.isMaster === true })
      if (!result.ok && !result.tooLate) return
      ev.stopped = true
      ev.stopReason = 'voice:cancel-song-natural'
      await bot.deliver(ev.chatKey, result.ok
        ? `好，已取消唱歌任务 ${result.taskId}。${result.reason}`
        : result.reason, { noForward: true })
    }, { order: 49 })

    // 随已消费输入绑定请求者，后来的消息准备不能改写正在运行工具的身份。
    bot.on('before-turn', (ev) => {
      ev._scratch.turnExtras = { ...(ev._scratch.turnExtras || {}), voiceRequesterQq: Number(ev.sender?.qq) || 0 }
    })

    // ── 明确引用的音频入库：内核order50核实同会话后才读文件 ──
    // PC网关模式下请求端不收本地曲库；普通file不能借旁路采集绕过引用许可。
    bot.on('before-turn', async (ev) => {
      if (cfg().autoLibrary === false || remoteCfg() || !ev.wake) return
      if (!hasQuotedFileRequest(ev, bot.selfId ?? bot.onebot?.selfId)) return
      const files = Array.isArray(ev._scratch?.replyFiles) ? ev._scratch.replyFiles : []
      const songsDir = musicDirOf(cfg(), bot.core)
      const maxBytes = (Number(cfg().libraryMaxMB) || 50) * 1024 * 1024
      for (const f of files) {
        const name = String(f?.name || '')
        if (!AUDIO_EXT.test(name)) continue
        if (Number(f?.size) > maxBytes) {
          log.warn(`[曲库] 跳过 ${name}：超过 ${Math.round(maxBytes / 1048576)}MB`)
          continue
        }
        try {
          const buf = await fetchRemote(bot, f, { groupId: ev.groupId ?? null,
            userId: ev._scratch?.replyFileSender ?? ev.sender?.qq ?? null })
          if (buf.length > maxBytes) {
            log.warn(`[曲库] 跳过 ${name}：实际大小超过 ${Math.round(maxBytes / 1048576)}MB`)
            continue
          }
          await fsp.mkdir(songsDir, { recursive: true })
          // 文件名消毒：去掉路径分隔符和控制字符，防穿越
          const safe = path.basename(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120) || 'audio.mp3'
          const dest = path.join(songsDir, safe)
          // 同名且大小一致就不重复写（群里有人重发同一首歌很常见）
          if (fs.existsSync(dest) && fs.statSync(dest).size === buf.length) {
            log.info(`[曲库] ${safe} 已在库里，跳过`)
            continue
          }
          await fsp.writeFile(dest, buf)
          log.info(`[曲库] 收进 ${safe}（${(buf.length / 1048576).toFixed(1)}MB）→ 可以点歌了`)
        } catch (e) {
          log.warn(`[曲库] 收取 ${name} 失败: ${e.message}`)
        }
      }
    }, { order: 56 })

    // ── 自动朗读（可选，默认关）────────────────────────────────
    bot.onOutbound(async (out) => {
      if (!ttsOn() || cfg().autoSpeak !== true) return
      try {
        const text = String(out?.text || '').trim()
        const target = out?.target
        if (!text || !target || bot.allowedInGroup?.(target, 'tts') === false) return
        const turn = out?.turnCtx || bot.currentTurn?.()
        const free = bot.shared?.freeTime?.active(turn) === true
        if (turn?.awakeEpoch && !free) return
        if (free && !(Number(cfg().ttsPerTurn) > 0)) return
        if (free && !bot.shared.freeTime.claim(turn, 'tts').ok) return
        const r = await makeSpeech(text)
        if (!r.ok) { log.warn(`[语音] 自动朗读跳过：${r.reason}`); return }
        const s = await sendAsVoice(target, r.audio, '', { turn, free })
        fsp.unlink(r.audio).catch(() => {})
        if (s.ok) log.info(`[语音] 自动朗读 ${s.seconds}s → ${target}`)
      } catch (e) {
        log.warn(`[语音] 自动朗读失败（不影响文字）: ${e.message}`)
      }
    })

    // ── 命令 /voice：状态自查 ─────────────────────────────────
    bot.registerCommand?.('voice', {
      permission: 'master',
      description: '语音与唱歌状态自查',
      async handler(ev) {
        ev.stopped = true
        ev.stopReason = 'voice:status'
        if (ev.sender?.isMaster !== true) {
          await bot.deliver(ev.chatKey, '🙅 这个命令只有主人能用', { noForward: true })
          return
        }
        const c = cfg()
        const remote = Boolean(remoteCfg())
        const songsDir = musicDirOf(cfg(), bot.core)
        let songs = 0
        try { songs = fs.readdirSync(songsDir).filter(f => /\.(mp3|wav|flac|m4a|ogg|aac)$/i.test(f)).length } catch { /* */ }
        const lines = [
          `语音输出：${ttsOn() ? '开' : '关'}｜唱歌：${singOn() ? '开' : '关'}`,
          remote ? '计算端：PC 网关（本机仅请求和投递，模型与音频计算均在 PC）' : '计算端：本机',
          `说话：${c.ttsVoice || '冰糖'} + RVC(${selection('tts') || catalog.defaultId() || '原有默认'})，变调 ${pitchOf('tts') || '模型预设'}，语速 ×${c.ttsAtempo || 1}`,
          `唱歌：RVC(${selection('sing') || catalog.defaultId() || '原有默认'})，变调 ${pitchOf('sing') || '模型预设'}，单首上限 ${c.singMaxSeconds || 300}s，${remote ? 'PC 曲库未在此统计' : `本机曲库 ${songs} 首`}`,
          `音高检查：${pitchGuardMode() === 'auto' ? '自动防错' : '原始'}`,
          `自动朗读：${c.autoSpeak ? '开' : '关'}`,
          ...(remote ? ['MiMo Key：由 PC 网关管理'] : [
            `tts python：${pyTts()}`,
            `rvc python：${pyRvc()}`,
            `MiMo Key：${keyOf() ? '有' : '没有'}`,
          ]),
          `音色：说话与翻唱分别选择，未指定时沿用默认模型`,
        ]
        await bot.deliver(ev.chatKey, lines.join('\n'), { noForward: true })
      },
    })
  },
}

