/**
 * video-wander — 自己上 B 站找视频看，看完写感想发给主人（id: 'video-wander', order: 47）
 *
 * 它跟「看视频链接」不是一回事：
 *   · video-link-read 是**被动**的（有人贴链接 → 抽帧给模型看，在同一次对话里回答）
 *   · 本插件是**主动**的（没人理它 → 每隔几小时自己挑一个视频看 → 写完感想私聊发给主人）
 *
 * 为什么要做成独立子插件而不是塞进 pacing：
 *   pacing 只负责「什么时候开口」，它不该知道「看视频」这件事；反过来看视频要下载、抽帧、起一轮模型，
 *   也不该污染主动接话的判定逻辑。两者共用的是「静默时段」这一条纪律，各自读自己的配置即可。
 *
 * 四条纪律（改之前先读）：
 *   ① **本插件不 spawn 子进程**（包内红线）。下载/抽帧全在侧车，插件只发 HTTP + 读帧文件。
 *   ② **只在专用会话里干活**：会话由 bot.dsh.ensureSession 建，用 bot.core.markScope 登记工具白名单
 *      （QQ 只放行 report_watched / skip_watching / watch_status，另允许有限只读联网补查），**连 send_message 都调不到** ——
 *      这样它绝不可能在看视频的时候顺手往群里说话。发消息由本插件自己 deliver。
 *   ③ **失败一律静默降级**：侧车挂了 / 排行榜拉不到 / 模型没写 —— 只记日志，不打扰主人。
 *      主动找上门的消息只该是「我真的看到点东西了」，不能变成错误播报器。
 *   ④ **所有数字都在 configSchema 里**：间隔、上限、分区、帧数、字数、超时、静默时段……
 *      代码里只留「缺了也能跑」的兜底值，且兜底值与 schema 的 default 一致。
 *
 * 状态落盘：<dataDir>/video-wander-state.json
 *   { lastRunAt, runs: [{at,bvid,title,ok,reason}], seen: { bvid: ts } }
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createWatchHistory } from './history.js'
import { createMediaJobs } from '../../kernel/media-jobs.js'
import { isInsidePath } from '../../platform/paths.js'
import { requestSidecar } from '../../platform/sidecar-client.js'

const STATE_FILE = 'video-wander-state.json'
// 状态文件保留多久的「看过」记录。内部闸门，不做成用户项：太小会让去重失效、太大只是多个几百字节
const STATE_KEEP_DAYS = 30

/**
 * 把「用户/模型给的一串东西」认成 B 站视频（2026-11-29）。
 *
 * 为什么要它：`watch_now` 原来只会看**这条消息里贴的**视频；但先搜一遍再决定看不看是更自然的用法
 * （先看到标题和简介，再决定值不值得花几十秒下载抽帧）。这里只做"认链接"，
 * 认不出就返回 null，由调用方如实说"这不是 B 站视频链接"，绝不猜一个 bvid 去下载。
 *
 * 接受：`https://www.bilibili.com/video/BVxxxxxxxxxx`、带 query 的、`b23.tv` 短链以外的直链、
 *      以及裸 `BV1xx411c7mD`。
 * @param {string} input
 * @returns {{bvid:string, url:string}|null}
 */
function biliTargetOf(input) {
  const raw = String(input || '').trim()
  if (!raw) return null
  // 先按 URL 解析：是 URL 就**只认 B 站域名**（不要让 example.com/xxx/BV… 混进来）
  let parsed = null
  try { parsed = new URL(raw) } catch { parsed = null }
  if (parsed) {
    const host = parsed.hostname.toLowerCase()
    if (!/(^|\.)bilibili\.com$/.test(host)) {
      // b23.tv 是 B 站自己的短链，原样交给侧车解析
      return /(^|\.)b23\.tv$/.test(host) ? { bvid: raw, url: raw } : null
    }
    const m = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]{10})/)
    if (m) return { bvid: m[1], url: 'https://www.bilibili.com/video/' + m[1] }
    // 番剧 / 非 BV 形式：原样交给侧车，记账键用整条链接
    if (/^\/(video|bangumi)\//.test(parsed.pathname)) return { bvid: raw, url: raw }
    return null
  }
  const bare = (raw.match(/BV[0-9A-Za-z]{10}/) || [])[0]
  if (bare) return { bvid: bare, url: 'https://www.bilibili.com/video/' + bare }
  return null
}

/**
 * 挑视频用的接口。为什么不只用 ranking/v2：
 *   2026-10-29 实测 —— ranking/v2 连续请求会返回 code:-352（风控），**HTTP 仍是 200**，
 *   只看 res.ok 会以为成功、拿到空列表，于是"没候选"。而 popular / 旧版 ranking 当时都还通。
 *   所以按优先级逐个试，任意一个给出非空列表就够。
 */
const BILI_APIS = {
  // 综合热门：不支持指定分区，最像"随便刷刷"
  popular: (limit) => 'https://api.bilibili.com/x/web-interface/popular?ps=' + Math.max(1, Math.min(50, limit)) + '&pn=1',
  // 旧版分区排行榜（支持 rid），风控比 v2 松
  rankingV1: (rid) => 'https://api.bilibili.com/x/web-interface/ranking?rid=' + encodeURIComponent(rid) + '&day=3',
  // 新版分区排行榜：最新、条数最多，但最容易撞 -352
  rankingV2: (rid) => 'https://api.bilibili.com/x/web-interface/ranking/v2?rid=' + encodeURIComponent(rid) + '&type=all',
}

/** 多分区之间至少隔这么久再打下一个请求 —— 连着打是触发 -352 最快的方式 */
const API_GAP_MS = 900
const BRIEF_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

/**
 * 看画面之后的默认提示 —— 只是**出厂值**，用户可以在控制台
 * 「自己找视频看 → 看到画面后让它怎么想」整段重写。
 * 放成常量是为了 buildPrompt 里能在「用户清空」时回落。
 */
const DEFAULT_WATCH_PROMPT = '下面这些图就是这个视频的抽样画面：说说画面里有什么、在讲什么、你的感觉。\n'
  + '看不清、看不懂、觉得无聊 —— 都可以直接说，别编画面里没有的东西。\n'
  + '写完感想还可以附带一句想对主人说的话。'

/** 分区表：控制台「从哪些分区挑」用这里；value 是 B 站 rid */
const BILI_REGIONS = [
  { value: '0', label: '全站' },
  { value: '1000', label: '知识' },
  { value: '1001', label: '动画' },
  { value: '1003', label: '音乐' },
  { value: '1005', label: '娱乐' },
  { value: '1007', label: '生活' },
  { value: '1010', label: '美食' },
  { value: '1014', label: '动物' },
  { value: '4', label: '游戏' },
  { value: '188', label: '科技' },
  { value: '119', label: '鬼畜' },
  { value: '180', label: '影视' },
]

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d)
const now = () => Date.now()

/**
 * 分钟 → 人话（20 分钟 / 1 小时 / 1.5 小时 / 4 小时）。
 * 2026-11-25：间隔改成分钟口径后，日志和工具回执里再写「每 240 分钟」没人看得懂。
 */
function gapText(min) {
  const m = Math.max(1, Math.round(Number(min) || 0))
  if (m < 60) return m + ' 分钟'
  const h = m / 60
  return (Number.isInteger(h) ? String(h) : h.toFixed(1)) + ' 小时（' + m + ' 分钟）'
}

/** 本地日期（只用来分天，不做时区运算） */
function localDate(ts = now()) {
  const d = new Date(ts)
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
}

/** 秒 → mm:ss / h:mm:ss */
function mmss(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const t = String(s % 60).padStart(2, '0')
  return h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + t : m + ':' + t
}

/** 播放量：12345 → 1.2万 */
function viewText(n) {
  const v = Number(n) || 0
  if (v >= 1e8) return (v / 1e8).toFixed(1) + '亿'
  if (v >= 1e4) return (v / 1e4).toFixed(1) + '万'
  return String(v)
}

// ── 状态读写（原子写；坏文件不致命）────────────────────────────
function readState(dataDir) {
  const file = path.join(dataDir, STATE_FILE)
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      lastRunAt: Number(raw.lastRunAt) || 0,
      // 对话里触发的那条路自己的时间戳。与 lastRunAt **完全独立** ——
      // 定时器刚看过不该影响「主人让它看」，反过来也一样。
      chatLastAt: Number(raw.chatLastAt) || 0,
      runs: Array.isArray(raw.runs) ? raw.runs.slice(-100) : [],
      seen: raw.seen && typeof raw.seen === 'object' ? raw.seen : {},
      // 上次每日 23:00 清理的时间；启动、观看和查询不触发额外扫描。
      framesPrunedAt: Number(raw.framesPrunedAt) || 0,
    }
  } catch {
    return { lastRunAt: 0, chatLastAt: 0, runs: [], seen: {}, framesPrunedAt: 0 }
  }
}

function writeState(dataDir, st) {
  const file = path.join(dataDir, STATE_FILE)
  const cutoff = now() - STATE_KEEP_DAYS * 24 * 3600 * 1000
  const seen = {}
  for (const [k, v] of Object.entries(st.seen || {})) if (Number(v) > cutoff) seen[k] = Number(v)
  const body = {
    lastRunAt: Number(st.lastRunAt) || 0,
    chatLastAt: Number(st.chatLastAt) || 0,
    runs: (st.runs || []).slice(-100),
    seen,
    framesPrunedAt: Number(st.framesPrunedAt) || 0,
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(body, null, 1))
    fs.renameSync(tmp, file)   // 原子替换：写一半断电不会留下半个 JSON
  } catch (e) {
    // 落盘失败只影响「下次别再看同一条」，不该拦住这次的功能
    try { console.warn('[看视频的地方] 状态落盘失败: ' + e.message) } catch { /* ignore */ }
  }
}

/**
 * 用户填的分区 → B 站 rid 列表。
 * 认三种写法：中文名（全站/知识…）、B 站编号（0/1000…）、以及它们混着写。
 * 认不出来的直接忽略（宁可少看一个分区，也不因为一个错字整轮不跑）。
 */
function resolveRegions(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[,，\s]+/)
  const byLabel = new Map(BILI_REGIONS.map((r) => [r.label, r.value]))
  const known = new Set(BILI_REGIONS.map((r) => r.value))
  const out = []
  for (const x of list) {
    const t = String(x || '').trim()
    if (!t) continue
    const rid = byLabel.get(t) ?? (known.has(t) ? t : '')
    if (rid && !out.includes(rid)) out.push(rid)
  }
  return out.length ? out : ['0']   // 一个都没认出来 = 退回全站，别让功能整个停摆
}

/** 按文件头认图片 MIME（侧车通常给 JPEG，但不硬编码） */
function mediaTypeOf(buf) {
  if (!buf?.length) return 'image/jpeg'
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg'
  if (buf.slice(0, 3).toString('latin1') === 'GIF') return 'image/gif'
  if (buf.slice(0, 4).toString('latin1') === 'RIFF') return 'image/webp'
  return 'image/jpeg'
}

/**
 * 老配置升级：`everyHours`（小时）→ `everyMinutes`（分钟）。
 *
 * 为什么必须有（2026-11-25）：间隔改成分钟口径后，老实例的配置里只有 `everyHours: 1`，
 * 新键 `everyMinutes` 缺失 → withDefaults 会悄悄退回默认 240 分钟，
 * 用户看到的是「我设的 1 小时变成了 4 小时」，而且没有任何报错。
 *
 * 内核在套 schema 默认值之前调用本函数（见 index.js 的 buildPluginCfg），
 * 所以这里的入参是**用户实际存过的原始配置**，不是补过默认值的对象。
 * 纯函数：不改入参，返回新对象；没有需要迁移的键就原样返回。
 */
export function migrateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const hasNew = raw.everyMinutes !== undefined && raw.everyMinutes !== null && raw.everyMinutes !== ''
  const hasOld = raw.everyHours !== undefined && raw.everyHours !== null && raw.everyHours !== ''
  // 新键已经在用 → 不拿旧键去覆盖（用户可能先在新面板里设过值）
  if (!hasOld || hasNew) return raw
  const hours = Number(raw.everyHours)
  if (!Number.isFinite(hours) || hours <= 0) return raw
  const out = { ...raw }
  out.everyMinutes = Math.max(1, Math.min(4320, Math.round(hours * 60)))
  // 旧键留着不删：万一哪天要回滚到旧版本，节奏仍然是用户原来那个值。
  return out
}

export default {
  id: 'video-wander',
  title: '自己找视频看',
  order: 47,

  /** 老配置键迁移钩子（内核在套默认值前调用，见文件末尾 migrateConfig 的说明） */
  migrateConfig,

  configSchema: {
    // ── 常用 ────────────────────────────────────────────────
    enabled: {
      type: 'bool', default: true, group: '自己找视频看',
      label: '启用「自己找视频看」插件',
      hint: '关 = 整个插件停用（连控制台这一页都会变成「已禁用」）。只想临时停掉自动看，用下面那个开关就行。',
    },
    autoEnabled: {
      type: 'bool', default: false, group: '自己找视频看',
      label: '自动看视频（隔一阵自己挑一个）',
      hint: '开：每隔「多久看一次」这么久，自己从 B 站排行榜挑一个视频，下载抽帧真看一遍，'
        + '把感想和链接私聊发给你。\n'
        + '关（默认）：不会自己跑，但插件仍然启着 —— 你在控制台点「立刻看一个」还能手动触发。',
    },
    // 2026-11-25：原来只有整小时的 everyHours（min 1 小时），用户想设 20 分钟设不了。
    // 改成分钟口径；老配置里的小时值由 migrateConfig() 折算过来（内核在套默认值前调用）。
    everyMinutes: {
      type: 'int', default: 240, unit: '分钟', group: '自己找视频看',
      min: 1, max: 4320, step: 1,
      label: '多久看一次',
      hint: '两次「自己找视频看」之间至少隔这么久，按**分钟**填：20 = 20 分钟，90 = 一个半小时，240 = 4 小时。\n'
        + '默认 240 分钟（一天最多 6 次，还要受下面「每天最多」限制）。\n'
        + '定时器每 60 秒查一次是否到点，所以实际触发起步会晚 0~1 分钟。',
    },
    maxPerDay: {
      type: 'int', default: 6, unit: '次', group: '自己找视频看',
      min: 0, max: 24, step: 1,
      label: '每天最多看几次',
      hint: '按自然日算（本地时间 0 点重置）。0 = 一天都不看（等于关掉）。',
    },
    // ── 对话里自己看（与上面的定时器完全独立）──────────────
    // 这两项只作用于「聊着聊着它自己想去看看」，不占上面那份配额。
    chatCooldownMin: {
      type: 'int', default: 30, unit: '分钟', group: '自己找视频看',
      min: 0, max: 1440, step: 5,
      label: '对话里看完后冷却（分钟）',
      hint: '它在一轮对话里主动看完一个视频后，多久之内不能再这样看。\n'
        + '**这个冷却和上面「多久看一次」互不相干** —— 定时器刚看过，你在聊天里让它看，它照样能看。\n'
        + '0 = 不冷却（可能会被反复叫去看）。',
    },
    chatMaxPerDay: {
      type: 'int', default: 6, unit: '次', group: '自己找视频看',
      min: 0, max: 24, step: 1,
      label: '它自己起的念头每天最多看几次',
      hint: '**只算它自己想去看的那几次**（主动接话起念后决定的），不占「每天最多看几次」的名额。\n'
        + '主人叫它看的不算在这里、也不占额度。0 = 它自己不许主动看。',
    },
    masterMaxPerDay: {
      type: 'int', default: 20, unit: '次', group: '自己找视频看',
      min: 0, max: 100, step: 1,
      label: '主人叫它看，每天最多几次',
      hint: '主人叫它看的**不占额度、不受冷却**，这里只是一个很宽的防手滑上限（防止一次要它连看二十个）。\n'
        + '0 = 不限。',
    },

    regions: {
      // 控制台没有多选控件，用逗号分隔的列表（type:'group' 就是干这个的）；
      // 中文分区名和 B 站 rid 都认，见 resolveRegions()
      type: 'group', default: ['全站'], group: '自己找视频看',
      label: '从哪些分区挑（逗号分隔，可写名字或编号）',
      hint: '从这些分区的「热门排行」里随机挑；写几个就每个都拉一遍再一起挑，更容易碰到不一样的东西。\n'
        + '可选名字：' + BILI_REGIONS.map((r) => r.label).join(' / ') + '。\n'
        + '也认 B 站分区编号（' + BILI_REGIONS.slice(0, 4).map((r) => r.value + '=' + r.label).join('、') + ' …）。默认「全站」。',
    },
    masterQq: {
      type: 'str', default: '', group: '自己找视频看',
      label: '看完发给谁（QQ 号）',
      hint: '留空 = 发给实例配置里的主人 QQ（adminQq，也就是能发命令的那个号）。'
        + '填了就以这里为准；必须是你自己的号，不然它会去骚扰别人。',
    },
    // 看到画面之后让它怎么想 —— 2026-10-29 从代码里搬出来，控制台可改。
    // 这里是最容易被"口味"影响的一段：要不要它抒情、要不要它跟主人说话、允不允许说无聊。
    watchPrompt: {
      type: 'text', group: '自己找视频看',
      label: '看到画面后让它怎么想',
      default: DEFAULT_WATCH_PROMPT,
      hint: '塞在视频信息和最终提交要求之间。\n'
        + '想让它多抒情、少点分析，或者明确要求跟主人说一句话，都改这里。\n'
        + '整段会被原样拼进 prompt，换行保留。',
    },
    thoughtMaxChars: {
      type: 'int', default: 300, unit: '字', group: '自己找视频看',
      min: 30, max: 2000, step: 10,
      label: '感想最多多少字',
      hint: '提示里要求它写多长；超了会按这个数字截断再发（免得一条私聊甩几千字过来）。',
    },
    researchMaxCalls: {
      type: 'int', default: 2, min: 0, max: 2, unit: '次', group: '自己找视频看', advanced: true,
      label: '每条视频最多补查几次',
      hint: '按需调用 web_search / web_fetch 的合计上限，默认 2；0 = 不联网补查。查清关键点就停。',
    },
    historyKeepDays: {
      type: 'int', default: 3, min: 1, max: 365, unit: '天', group: '自己找视频看',
      label: '观看记录和画面保留几天',
      hint: '默认 3 天，控制 watch_read 查询窗口及观看档案和本插件留帧的保留期；已取得的字幕随观看档案保存。每天北京时间 23:00 才扫描删除，修改天数后等待下一次清理；正常运行时磁盘实际保留约 3～4 天。原始 DSH 会话由宿主管理。',
    },
    // ── 挑视频 ──────────────────────────────────────────────
    candidatesLimit: {
      type: 'int', default: 30, unit: '条', group: '自己找视频看', advanced: true,
      min: 1, max: 100, step: 1,
      label: '每个分区拉多少条候选',
      hint: '排行榜一次最多给 100 条。拉得多 = 更不容易总挑到同一批。默认 30。',
    },
    maxPickTries: {
      type: 'int', default: 3, unit: '次', group: '自己找视频看', advanced: true,
      min: 1, max: 10, step: 1,
      label: '一个下不动就换几个试试',
      hint: 'B 站偶尔有不给下载的稿子（版权/分区限制）。挑中但下载失败时，换个候选再试，最多试这么多次。'
        + '默认 3 —— 全都失败就当这次没看成，不打扰你。',
    },
    excludeDays: {
      type: 'int', default: 14, unit: '天', group: '自己找视频看', advanced: true,
      min: 0, max: 90, step: 1,
      label: '多久之内看过的不再挑',
      hint: '同一个 BV 号在这段时间内不会被再挑中。0 = 不排除（可能重复看同一条）。默认 14 天。',
    },
    // ── 看的时候 ────────────────────────────────────────────
    frames: {
      type: 'int', default: 8, unit: '帧', group: '自己找视频看', advanced: true,
      min: 1, max: 12, step: 1,
      label: '短视频抽几帧',
      hint: '跟「看视频」一致即可。帧越多它看得越全，但一次多模态调用也越贵。\n'
        + '超过下面「多长算长视频」的片子改用「长视频抽几帧」。',
    },
    // 2026-11-25：与「文件与图片」页的视频插件对齐 —— 原来这里只有单一帧数，
    // 现网最长会看 40 分钟的片子，8 帧根本接不上「讲了哪几段」。
    // 侧车 pickFrames(durSec,{frames,framesLong,framesSplitSec}) 一直支持分档，只是本插件没传。
    framesLong: {
      type: 'int', default: 12, unit: '帧', group: '自己找视频看', advanced: true,
      min: 1, max: 24, step: 1,
      label: '长视频抽几帧',
      hint: '视频超过下面「多长算长视频」时改用这个帧数，默认 12。\n'
        + '为什么分开：10 分钟的片子 8 帧够概括，再长就开始漏内容，多给几帧能接上「讲了哪几段」；'
        + '一分钟的小视频抽 12 帧纯属浪费（相邻帧几乎一样），所以短的仍走「短视频抽几帧」。',
    },
    framesSplitMin: {
      type: 'int', default: 10, unit: '分钟', group: '自己找视频看', advanced: true,
      min: 1, max: 120, step: 1,
      label: '多长算"长视频"',
      hint: '超过这个时长（按分钟填）就按「长视频抽几帧」抽，默认 10 分钟。\n'
        + '只影响抽帧数量，不影响上面「最长看多久的视频」—— 那个超了是整条跳过不看。',
    },
    maxSide: {
      type: 'int', default: 1024, unit: 'px', group: '自己找视频看', advanced: true,
      min: 256, max: 2048, step: 64,
      label: '帧的长边像素',
      hint: '1024 足够看清画面；DSH 单图上限 2MB，压到这个尺寸基本不会超。',
    },
    maxMinutes: {
      type: 'int', default: 15, unit: '分钟', group: '自己找视频看', advanced: true,
      min: 1, max: 120, step: 1,
      label: '最长看多久的视频',
      hint: '超过这个时长的视频直接跳过（换一个）。默认 15 分钟——排行榜上长视频不少，不设上限会一直看纪录片。',
    },
    sidecarUrl: {
      type: 'str', default: 'http://127.0.0.1:3972', group: '自己找视频看', advanced: true,
      label: '侧车地址',
      hint: '跟「看视频」共用一个侧车。留空 = 不跑（本插件需要它下载抽帧）。',
    },
    sidecarTimeoutSec: {
      type: 'int', default: 300, unit: '秒', group: '自己找视频看', advanced: true,
      min: 30, max: 900, step: 10,
      label: '等侧车的超时',
      hint: '链接要现下载，比群文件慢。超时就放弃这一次（不会记进「已看」，下次还能再挑）。',
    },
    reportGraceSec: {
      type: 'int', default: 20, unit: '秒', group: '自己找视频看', advanced: true,
      min: 5, max: 180, step: 5,
      label: '它说完话后再等多久收感想',
      hint: '实测模型常常「先回一句话、下一步才调工具交感想」。这一轮讲完之后再等这么久，'
        + '还没交才算它没写。默认 20 秒；模型慢的时候可以调大。',
    },
    turnTimeoutMinutes: {
      type: 'int', default: 8, unit: '分钟', group: '自己找视频看', advanced: true,
      min: 1, max: 30, step: 1,
      label: '等它写完感想的超时',
      hint: '起一轮模型看帧 + 写感想，超过这么久还没交就放弃这一次。',
    },
    retryMinutes: {
      type: 'int', default: 30, unit: '分钟', group: '自己找视频看', advanced: true,
      min: 5, max: 360, step: 5,
      label: '失败后多久再试',
      hint: '侧车挂了 / 没挑到合适的 / 模型没写，都按这个间隔重试（不算进「多久看一次」的正常节奏）。',
    },
    // ── 静默时段（自己一套，跟主动接话解耦）──────────────────
    quietEnabled: {
      type: 'bool', default: true, group: '自己找视频看',
      label: '静默时段内不看',
      hint: '开（默认）：下面这段时间里不起新的观看（正在进行的那次会照常跑完）。\n'
        + '注意这和「主动接话」的静默时段是**两套**配置，可以设成不一样。',
    },
    quietStart: {
      type: 'int', default: 1, unit: '点', group: '自己找视频看',
      min: 0, max: 23, step: 1,
      label: '静默开始',
      hint: '几点开始不看（0~23）。默认 1 点。',
    },
    quietEnd: {
      type: 'int', default: 8, unit: '点', group: '自己找视频看',
      min: 0, max: 24, step: 1,
      label: '静默结束',
      hint: '几点恢复（0~24）。默认 8 点。开始大于结束 = 跨零点；起止相同 = 不启用静默。',
    },
    // ── 发出去的样子 ─────────────────────────────────────────
    sendLink: {
      type: 'bool', default: true, group: '自己找视频看',
      label: '感想后面附视频链接',
      hint: '开（默认）：消息末尾带上 https://www.bilibili.com/video/<BV号>，你想看就点。关：只发感想。',
    },
    sendTitle: {
      type: 'bool', default: true, group: '自己找视频看',
      label: '也带上视频标题和时长',
      hint: '开（默认）：在感想前面标一行「看了：<标题>（<时长>）」，不然你不知道它在说哪个视频。',
    },
  },

  setup(bot) {
    const cfg = () => bot.cfg || {}
    const dataDir = String(bot.core?.dataDir || '')
    const log = bot.log || console

    const dsh = bot.dsh
    if (!dsh || typeof dsh.ensureSession !== 'function') {
      log.warn('[看视频的地方] 会话控制器不可用，插件不启用')
      return
    }

    const SESSION_KEY = 'desk:video-wander'
    const SESSION_TITLE = '看视频的地方'
    const ALLOWED_TOOLS = ['report_watched', 'skip_watching', 'watch_status']
    const researchLimit = () => Math.max(0, Math.min(2, Math.round(num(cfg().researchMaxCalls, 2))))
    const keepDays = () => Math.max(1, Math.min(365, Math.round(num(cfg().historyKeepDays, 3))))
    const scopeOptions = (closed = false) => ({ externalTools: { names: ['web_search', 'web_fetch'], maxCalls: researchLimit() }, closed })
    const history = createWatchHistory({ dataDir, dsh, selfLog: bot.selfLog, log })
    let running = false
    const jobs = createMediaJobs(bot, 'watch')
    let timer = null
    let cleanupTimer = null
    let nextCleanupAt = 0
    /** 本轮它交上来的东西（report_watched / skip_watching 写这里，轮次结束后统一发） */
    let pending = null
    let activeWatch = null

    // 老会话保留在原映射里，重启后仍不能借观看会话向 QQ 发消息。
    for (const [key, sid] of dsh.sessions || []) {
      if (key === SESSION_KEY || key.startsWith(SESSION_KEY + ':')) {
        bot.core?.markScope?.(sid, SESSION_TITLE, ALLOWED_TOOLS, scopeOptions(true))
      }
    }

    const state = () => readState(dataDir)
    const save = (st) => writeState(dataDir, st)

    const quietOn = () => cfg().quietEnabled !== false
    const inQuiet = (ts = now()) => {
      if (!quietOn()) return false
      const s = Math.max(0, Math.min(23, Math.round(num(cfg().quietStart, 1))))
      const e = Math.max(0, Math.min(24, Math.round(num(cfg().quietEnd, 8))))
      if (s === e) return false
      const h = new Date(ts).getHours()
      return s < e ? (h >= s && h < e) : (h >= s || h < e)
    }

    /**
     * 今天某条通道看了几个。
     * trigger: 'timer' | 'chat'(=它自己起的念头) | 'master' | 'manual' | undefined(全部)
     * ⚠️ 额度统计必须按 run 行上的 quota 字段算，**不能按 trigger 算**：
     *    'chat' 是 2026-10-30 之前的旧名字，现在自己起念写 'self'，
     *    用 trigger 比会出现"这次看了却没扣额度"的静默 bug。
     */
    const runsToday = (st, trigger) => (st.runs || [])
      .filter((r) => localDate(Number(r.at) || 0) === localDate())
      .filter((r) => {
        if (!trigger) return true
        const t2 = String(r.trigger || 'timer')
        if (trigger === 'chat' || trigger === 'self') return (r.quota || (t2 === 'master' || t2 === 'manual' ? 'free' : 'self')) === 'self'
        if (trigger === 'master') return t2 === 'master'
        if (trigger === 'manual') return t2 === 'manual'
        return t2 === trigger
      })
      .length

    /**
     * 写一行「我自己的流水账」（2026-10-30）。
     * 为什么要它：DSH 会话是一条 QQ 线一个 —— 它在「看视频的地方」看完，
     * 私聊里的它根本不知道，于是出现「唉？已经看了吗？」。台账是跨会话的唯一真相。
     * 内核没暴露 selfLog（老副本 / 单测）时静默降级，不影响看视频。
     */
    const logSelf = (entry) => {
      try {
        const turn = bot.currentTurn?.()
        bot.selfLog?.append?.({ kind: 'watch', ...entry, chatKey: turn?.chatKey || masterTarget() })
      } catch { /* 记账失败不许影响看视频 */ }
    }
    /** 只有 pacing 主动轮占自主观看额度；被叫或无法识别来源时按 master 处理。 */
    const turnChannelOf = () => {
      const turn = (() => { try { return bot.currentTurn?.() || null } catch { return null } })()
      if (bot.shared?.freeTime?.active(turn) === true) return 'leisure'
      return String(turn?._wakeKind || '') === 'proactive' ? 'self' : 'master'
    }


    /** 正常节奏下的下次到点时间 */
    const dueAt = (st) => Number(st.lastRunAt || 0) + Math.max(1, num(cfg().everyMinutes, 240)) * 60000

    /** 失败/空手而归之后：把 lastRunAt 往前挪，等于「retryMinutes 后再试」 */
    function backoff(st) {
      const gapMs = Math.max(1, num(cfg().everyMinutes, 240)) * 60000
      st.lastRunAt = now() - gapMs + Math.max(5, num(cfg().retryMinutes, 30)) * 60000
      save(st)
    }

    // ── 挑视频 ──────────────────────────────────────────────
    /**
     * 拉排行榜 → 过滤（超时长 / 太短 / 最近看过）→ 随机挑一条。
     * 多分区时每个分区各拉一遍再合并去重 —— 单看「全站」容易天天是同一批大 UP。
     */
    /**
     * 拉一个接口，返回 { ok, list } 或 { ok:false, why, risked }。
     * ⚠️ B 站风控时 HTTP 200 + code:-352，所以必须判 code，不能只看 res.ok。
     */
    async function fetchJson(url, signal) {
      const res = await fetch(url, {
        headers: { 'user-agent': BRIEF_UA, referer: 'https://www.bilibili.com/', accept: 'application/json' },
        signal: withTimeout(signal, 20000),
      })
      if (!res.ok) return { ok: false, why: 'HTTP ' + res.status }
      let data = null
      try { data = await res.json() } catch { return { ok: false, why: '返回不是 JSON' } }
      const code = Number(data?.code)
      if (code !== 0) {
        // -352 / -412 = 风控或拦截；其它按普通失败
        const risked = code === -352 || code === -412
        return { ok: false, why: (risked ? '被 B 站挡了（code ' + code + '）' : 'code ' + code), risked }
      }
      const list = data?.data?.list || data?.data?.archives || []
      return { ok: true, list: Array.isArray(list) ? list : [] }
    }

    function withTimeout(signal, ms) {
      const timeout = AbortSignal.timeout(ms)
      return signal ? AbortSignal.any([signal, timeout]) : timeout
    }

    async function pickVideo(st, tried = new Set(), { signal, interest } = {}) {
      const regions = resolveRegions(cfg().regions)
      const limit = Math.max(1, Math.min(100, num(cfg().candidatesLimit, 30)))
      const maxSec = Math.max(1, num(cfg().maxMinutes, 15)) * 60
      const excludeDays = Math.max(0, num(cfg().excludeDays, 14))
      const cutoff = excludeDays > 0 ? now() - excludeDays * 24 * 3600 * 1000 : 0

      const pool = new Map()
      // 一个接口被挡（-352）之后，本轮就别再打它了 —— 越打越久
      const blocked = new Set()
      let firstGap = true

      for (const rid of regions) {
        // 接口按「抗风控能力」排序：全站优先综合热门；指定分区优先旧版排行
        const plan = rid === '0'
          ? [['popular', () => BILI_APIS.popular(limit)], ['rankingV1', () => BILI_APIS.rankingV1(rid)], ['rankingV2', () => BILI_APIS.rankingV2(rid)]]
          : [['rankingV1', () => BILI_APIS.rankingV1(rid)], ['rankingV2', () => BILI_APIS.rankingV2(rid)]]

        for (const [name, urlOf] of plan) {
          if (blocked.has(name)) continue
          // ⚠️ 这个 setTimeout 不能 unref：它在 await 里，一 unref 事件循环就可能变空，
          //    这个 Promise 永远不 resolve，测试会被 Node 判成 "event loop resolved" 而 cancel。
          if (!firstGap) await delay(API_GAP_MS, undefined, { signal })
          firstGap = false
          signal?.throwIfAborted()
          const got = await fetchJson(urlOf(), signal)
          signal?.throwIfAborted()
          if (!got.ok) {
            log.warn('[看视频的地方] ' + name + ' 取候选失败（rid=' + rid + '）: ' + got.why)
            if (got.risked) blocked.add(name)   // 风控了：本轮不再打这个接口
            continue
          }
          if (!got.list.length) { log.warn('[看视频的地方] ' + name + ' 返回 0 条（rid=' + rid + '）'); continue }

          for (const v of got.list.slice(0, limit)) {
            const bvid = String(v?.bvid || '').trim()
            if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) continue
            if (pool.has(bvid)) continue
            const duration = Number(v?.duration) || 0
            if (duration > maxSec) continue                                 // 太长，跳过
            if (duration > 0 && duration < 20) continue                      // 十几秒的切片没内容可看
            if (tried.has(bvid)) continue                                     // 本轮已经试过、失败了
            if (cutoff && Number(st.seen?.[bvid] || 0) > cutoff) continue     // 最近看过
            pool.set(bvid, {
              bvid,
              title: String(v?.title || '').slice(0, 120),
              owner: String(v?.owner?.name || v?.owner?.name || '').slice(0, 60),
              tname: String(v?.tname || ''),
              duration,
              view: Number(v?.stat?.view) || 0,
              desc: String(v?.desc || '').slice(0, 300),
            })
          }
          // 这个分区已经有候选了，不用再试更差的接口
          if (pool.size) break
        }
      }
      if (!pool.size) return null
      let all = [...pool.values()]
      if (interest) {
        const fresh = all.filter(video => !interest.recent.includes(video.bvid))
        const related = fresh.filter(video => (interest.owner && video.owner === interest.owner)
          || (interest.category && video.tname === interest.category))
        if (related.length) all = related
        else if (fresh.length) all = fresh
      }
      return all[Math.floor(Math.random() * all.length)]
    }

    // ── 侧车抽帧 ────────────────────────────────────────────
    function subtitleSettings() {
      const settings = bot.shared?.videoSubtitleSettings?.() || {}
      return { subtitle: settings.subtitle !== false,
        subtitleMaxChars: Math.max(500, Math.min(20000, Number(settings.subtitleMaxChars) || 6000)) }
    }
    function subtitleOf(data, legacy = false) {
      const settings = subtitleSettings()
      if (!settings.subtitle) return { subtitleStatus: 'disabled', subtitle: null }
      const raw = String(data?.subtitle?.text || '').trim()
      const text = raw.slice(0, settings.subtitleMaxChars)
      return {
        subtitleStatus: text ? 'available' : String(data?.subtitleStatus || (legacy ? 'not_recorded' : 'unavailable')),
        subtitle: text ? { text, chars: text.length, lines: Number(data.subtitle.lines) || 0,
          truncated: data.subtitle.truncated === true || text.length < raw.length } : null,
      }
    }
    async function readViaSidecar(url, signal) {
      const base = String(cfg().sidecarUrl || '').trim().replace(/\/+$/, '')
      if (!base) return { ok: false, code: 'no_sidecar' }
      const timeoutMs = Math.max(30000, num(cfg().sidecarTimeoutSec, 300) * 1000)
      try {
        await bot.shared?.syncVideoSidecar?.(base)
        signal?.throwIfAborted()
        const res = await requestSidecar(bot, base + '/read', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            url,
            platform: 'bilibili',
            ...subtitleSettings(),
            frames: Math.max(1, num(cfg().frames, 8)),
            // 长视频分档（2026-11-25）：侧车按**实际时长**选帧数，
            // 超过 framesSplitSec 就用 framesLong。这里把分钟换成侧车要的秒。
            // 24 是侧车 hard cap（HARD_CAP_FRAMES），这里先夹一次，免得手改配置传个离谱值下去。
            framesLong: Math.min(24, Math.max(1, num(cfg().framesLong, 12))),
            framesSplitSec: Math.max(60, num(cfg().framesSplitMin, 10) * 60),
            maxSide: Math.max(256, num(cfg().maxSide, 1024)),
            maxSeconds: Math.max(60, num(cfg().maxMinutes, 15) * 60),
          }),
          signal: withTimeout(signal, timeoutMs),
        })
        const data = await res.json()
        return data?.ok
          ? { ok: true, ...data }
          : { ok: false, code: String(data?.code || 'failed'), error: String(data?.error || '') }
      } catch (e) {
        const aborted = e?.name === 'TimeoutError' || e?.name === 'AbortError'
        return { ok: false, code: aborted ? 'timeout' : 'unreachable', error: String(e?.message || e) }
      }
    }

    // ── 会话 ────────────────────────────────────────────────
    async function ensureSession(id, video) {
      const title = SESSION_TITLE + ' ' + localDate() + ' ' + String(video.title || video.bvid).slice(0, 50)
      const sessionId = await dsh.ensureSession(SESSION_KEY + ':' + id, title)
      bot.core.markScope(sessionId, SESSION_TITLE, ALLOWED_TOOLS, scopeOptions())
      try { if (typeof dsh.rename === 'function') await dsh.rename(sessionId, title) } catch { /* 改名失败不影响 */ }
      return sessionId
    }

    /**
     * 起一轮，然后**等它把感想交上来**。
     *
     * ⚠️ 不能只听 turn/end 就走：实测模型常常"先回一句话、下一个 turn 才调工具"
     *   （2026-10-29 线上就是：turn/end 后 1.5 秒判了 no_report，紧接着 report_watched 才到，
     *   于是这条视频白看了）。所以这里改成"轮询 pending + turn 结束后的宽限期"：
     *     · 一直到超时为止，每 POLL_MS 看一眼 pending 有没有值；
     *     · turn 结束后再宽限 reportGraceSec 秒（模型可能还在写工具调用）；
     *     · 宽限期过了仍然没有 → 才算它这轮没交。
     * @returns {Promise<{timeout:boolean, got:object|null}>}
     */
    function promptAndWait(sessionId, text, imageParts, timeoutMs, signal) {
      return new Promise((resolve) => {
        const POLL_MS = 300
        const started = now()
        const hardDeadline = started + Math.max(30000, Number(timeoutMs) || 600000)
        let turnEndedAt = 0
        let off = null
        let done = false
        let ticker = null
        const finish = (v) => {
          if (done) return
          done = true
          if (ticker) clearInterval(ticker)
          try { off?.() } catch { /* ignore */ }
          resolve(v)
        }
        try {
          off = dsh.onTurnEnd(sessionId, () => { if (!turnEndedAt) turnEndedAt = now() })
        } catch (e) {
          return finish({ timeout: false, got: null, error: String(e?.message || e) })
        }
        ticker = setInterval(() => {
          if (signal?.aborted) return finish({ cancelled: true })
          if (pending) return finish({ timeout: false, got: pending })
          const t = now()
          const graceMs = Math.max(0, num(cfg().reportGraceSec, 20)) * 1000
          if (turnEndedAt && t - turnEndedAt > graceMs) {
            // 宽限期过了、还是没交 → 这轮算没交（不是超时，是"它没写"）
            return finish({ timeout: false, got: null })
          }
          if (t > hardDeadline) return finish({ timeout: true, got: null })
        }, POLL_MS)
        // ⚠️ 不能 unref：等待期间没有别的事可做，一 unref，Node 就认为事件循环空了，
        //    会把还在 pending 的 Promise 直接 cancel 掉（CI 的 Linux 上必现：
        //    "Promise resolution is still pending but the event loop has already resolved"）。
        //    finish() 会 clearInterval，不会泄漏。
        Promise.resolve()
          .then(() => dsh.prompt(sessionId, text, imageParts))
          .catch((e) => finish({ timeout: false, got: null, error: String(e?.message || e) }))
      })
    }

    /** 拼这一轮的提示词 —— 它看到的东西只有这些，别替它总结 */
    function buildPrompt(video, durText, subtitles) {
      const lines = []
      lines.push('[看视频的地方] 这是你自己挑的一个 B 站视频，已经抽了几帧画面给你（按时间顺序）。')
      lines.push('')
      lines.push('视频：' + (video.title || '（无标题）'))
      lines.push('链接：https://www.bilibili.com/video/' + video.bvid)
      if (video.owner) lines.push('UP 主：' + video.owner)
      const meta = []
      if (video.tname) meta.push('分区 ' + video.tname)
      if (durText) meta.push('时长 ' + durText)
      if (video.view) meta.push('播放 ' + viewText(video.view))
      if (meta.length) lines.push('信息：' + meta.join(' ｜ '))
      if (video.desc) lines.push('简介：' + video.desc)
      if (subtitles.subtitle) {
        lines.push('')
        lines.push('[视频字幕（平台字幕，可能为自动识别）' + (subtitles.subtitle.truncated ? '，已按字数上限取段' : '') + ']')
        lines.push(subtitles.subtitle.text)
      }
      lines.push('')
      // 这段文案可在控制台改（「自己找视频看」页的「看到画面后让它怎么想」）；
      // 清空 = 用默认值，别让用户手滑清掉就变成"没有要求"。
      const watchPrompt = String(cfg().watchPrompt || '').trim() || DEFAULT_WATCH_PROMPT
      lines.push(watchPrompt)
      lines.push('')
      const maxChars = Math.max(30, num(cfg().thoughtMaxChars, 300))
      lines.push('先理解本条画面；缺少影响理解的背景、名词或发现矛盾时，主动用 web_search / web_fetch 补查。')
      lines.push('通常先针对关键疑问查一次，最多合计 ' + researchLimit() + ' 次；足够就停，不必为了流程额外查证。')
      lines.push(subtitles.subtitle
        ? '画面是抽样帧，字幕是平台文字线索，自动识别可能有误；区分画面、字幕与联网背景，不要补编未提供的内容。'
        : '这些是抽样画面，本次没有取得可读字幕（状态：' + subtitles.subtitleStatus + '）。区分亲眼所见与查到的背景；联网资料不能冒充本视频讲过的内容。')
      lines.push('补查结束后再最终提交，不要与补查并行调用。提交会立即结束本次观看，不会再让你修改：')
      lines.push('')
      lines.push('1. report_watched(thought="你的感想") —— 正常看完了，想把感觉说出来')
      lines.push('   不超过 ' + maxChars + ' 字，用你自己平时说话的语气，别写成影评/复述简介。')
      lines.push('2. skip_watching(reason="为什么不写") —— 画面看不清、内容没意思、什么都说不上来')
      lines.push('')
      lines.push('例子：report_watched(thought="开头那几下打磨声还挺解压，后面一直在讲切工，我其实是盯着那个光斑看完的。")')
      lines.push('')
      lines.push('⚠️ 这个会话里 **send_message 是不可用的**（你不在任何聊天里）。')
      lines.push('   写了正文而不调上面两个工具 = 这段白看了，谁也不会收到。交上去我负责发给主人。')
      lines.push('   （感想原文会被记下来，主人过几天在私聊里追问时，你查得到自己当时说了什么、画面是什么。）')
      return lines.join('\n')
    }

    // ── 一次完整的「自己看视频」 ─────────────────────────────
    async function runOnce(reason, trigger = 'timer', job) {
      const signal = job?.signal
      if (running) return { skipped: 'running' }
      running = true
      pending = null
      const st = state()
      try {
        // 挑一个 → 下载抽帧；下不动就换下一个（B 站偶有不让下载的稿子），最多换 maxPickTries 次
        const tried = new Set()
        const maxTries = Math.max(1, num(cfg().maxPickTries, 3))
        let video = null
        let data = null
        for (let i = 0; i < maxTries; i += 1) {
          const cand = await pickVideo(st, tried, { signal })
          if (!cand) break
          const candidateUrl = 'https://www.bilibili.com/video/' + cand.bvid
          log.info('[看视频的地方] 挑中 ' + cand.bvid + '「' + cand.title.slice(0, 30) + '」（' + reason + '，第 ' + (i + 1) + ' 次）')
          const got = await readViaSidecar(candidateUrl, signal)
          signal?.throwIfAborted()
          if (got.ok) { video = cand; data = got; break }
          log.warn('[看视频的地方] 看不成 ' + cand.bvid + ': ' + (got.code || '') + ' ' + (got.error || '') + ' —— 换一个')
          tried.add(cand.bvid)
        }
        if (!video) {
          log.info('[看视频的地方] 试了 ' + tried.size + ' 个都没看成（' + reason + '），' + num(cfg().retryMinutes, 30) + ' 分钟后再试')
          backoff(st)
          return { ok: false, reason: tried.size ? 'all_failed' : 'no_candidate' }
        }
        // 读帧 → base64（跟 video-link-read 同一套）
        const imageParts = []
        for (const f of Array.isArray(data.frames) ? data.frames : []) {
          try {
            const buf = await fs.promises.readFile(String(f.path || ''))
            if (!buf.length) continue
            imageParts.push({ mediaType: mediaTypeOf(buf), data: buf.toString('base64'), name: 'frame@' + (Number(f.sec) || 0) + 's' })
          } catch (e) {
            log.warn('[看视频的地方] 读帧失败 ' + f.path + ': ' + e.message)
          }
        }
        if (!imageParts.length) {
          log.warn('[看视频的地方] 一帧都没读出来，放弃 ' + video.bvid)
          backoff(st)
          return { ok: false, reason: 'no_frames' }
        }

        const durSec = Number(data.durationSec) || video.duration
        // 把抽到的帧**留一份自己的**（2026-10-31）：侧车的 frames/ 只留 10 分钟（frameTtlMs），
        // 主人隔几小时在私聊追问「那天那个视频画面是什么」时早就被清掉了。
        // 留一份到 <dataDir>/state/video-wander/frames/<日期>/<bvid>/<观看 id>/，按控制台保留期清理。
        await history.importLegacy()
        const id = crypto.randomUUID()
        const kept = keepFrames(video.bvid, data.frames, id)
        signal?.throwIfAborted()
        const sessionId = await ensureSession(id, video)
        signal?.throwIfAborted()
        const subtitles = subtitleOf(data)
        log.info('[看视频的地方] 字幕状态=' + subtitles.subtitleStatus + ' 字数=' + (subtitles.subtitle?.chars || 0))
        const row = { id, ts: now(), bvid: video.bvid, title: video.title, channel: trigger, sessionId,
          status: 'watching', thought: '', frames: kept?.frames || [], ...subtitles }
        history.put(row)
        activeWatch = { sessionId, row }
        const turn = await promptAndWait(
          sessionId,
          buildPrompt(video, durSec ? mmss(durSec) : '', subtitles),
          imageParts,
          Math.max(1, num(cfg().turnTimeoutMinutes, 8)) * 60000,
          signal,
        )
        if (signal?.aborted) {
          history.put({ ...row, status: 'cancelled', sent: false })
          return { ok: false, cancelled: true }
        }

        // 标记「看过」：不管它写没写，视频是真的看了，避免下次又挑同一条
        st.seen = { ...(st.seen || {}), [video.bvid]: now() }
        // 跨会话台账：只在「没交感想 / 决定不写」时补一条；正常看完由下面记完整感想。
        // 不要在这里先记「开始看」——同一次观看会写两条，「我今天的经历」里就重复了。
        const logWatchedNoThought = () => logSelf({
          what: '看了 B 站视频「' + String(video.title || video.bvid).slice(0, 40) + '」',
          why: trigger === 'self' ? '我自己想看的' : (trigger === 'master' ? '主人让我看的' : (trigger === 'timer' ? '到点自己看的' : '手动触发')),
          where: '私聊',
          channel: trigger,
          bvid: video.bvid,
        })
        // 三条通道各记各的账（2026-10-30）：
        //   timer  → 定时器自己看（现在默认关）
        //   self   → 它自己起的念头（**只有这条占额度**）
        //   master → 主人叫它看（不占额度，只留痕）
        //   manual → 控制台按钮（不占额度，只留痕）
        if (trigger === 'self') st.chatLastAt = now()
        else if (trigger === 'timer') st.lastRunAt = now()
        // master / manual 不推进任何配额时间戳 —— 主人叫的不该占它自己的名额

        const got = turn.got
        pending = null
        if (!got) {
          row.status = turn.timeout ? 'timeout' : 'no_report'
          history.put(row)
          await dsh.cancel?.(sessionId)
          st.runs.push({ at: now(), trigger, quota: trigger === 'self' ? 'self' : 'free', bvid: video.bvid, title: video.title.slice(0, 60), ok: false, reason: turn.timeout ? 'timeout' : 'no_report' })
          logWatchedNoThought()
          save(st)
          log.warn('[看视频的地方] 看完了但它没交感想（' + (turn.timeout ? '超时' : '只回了话没调工具') + '）—— 不打扰主人')
          return { ok: false, reason: 'no_report' }
        }
        if (got.kind === 'skip') {
          st.runs.push({ at: now(), trigger, quota: trigger === 'self' ? 'self' : 'free', bvid: video.bvid, title: video.title.slice(0, 60), ok: true, reason: 'skip:' + String(got.reason || '').slice(0, 80) })
          logWatchedNoThought()
          save(st)
          log.info('[看视频的地方] 它决定不写这条（' + String(got.reason || '未说原因').slice(0, 60) + '）—— 不打扰主人')
          return { ok: true, skipped: true }
        }

        const text = composeMessage(video, got.thought)
        // 先把**完整感想**记进流水账（不是只记一条「看了个视频」，也不是截到 60 字）：
        // 私聊里的它靠这一行才知道自己当时到底想说了什么。没发出去也要记（标 sent=false）。
        const durText2 = durSec ? mmss(durSec) : ''
        logSelf({
          what: '看完了' + (durText2 ? '（' + durText2 + '）' : '') + '「' + String(video.title || video.bvid).slice(0, 40) + '」',
          why: trigger === 'self' ? '我自己想看的' : (trigger === 'master' ? '主人让我看的' : (trigger === 'timer' ? '到点自己看的' : '手动触发')),
          where: '私聊',
          channel: trigger,
          bvid: video.bvid,
          thought: String(got.thought || ''),
          frames: kept ? kept.count : 0,
        })
        const to = masterTarget()
        if (!to) {
          history.put({ ...row, sent: false, deliveryReason: 'no_master' })
          log.warn('[看视频的地方] 没有可用的主人 QQ（masterQq 与 adminQq 都为空），本次不发')
          st.runs.push({ at: now(), trigger, quota: trigger === 'self' ? 'self' : 'free', bvid: video.bvid, title: video.title.slice(0, 60), ok: false, reason: 'no_master' })
          save(st)
          return { ok: false, reason: 'no_master' }
        }
        // ⚠️ 必须走**插件自己的 deliver**，不是内核的裸 deliver。
        //
        // 2026-10-30 线上症状：它在私聊里点了「我去翻翻」→ 卡片发对了 →
        // 主人再问「你不是已经看了吗」，它答「记录里有标题，但感想和画面没回给本鱼」。
        // 根因：看完的结果是**旁路推**给主人的一条消息，不属于它正在跑的那一轮，
        // 所以它自己的对话历史里只有「我去翻翻」，没有「我看到了什么」。
        // 改成经 bot.deliver：内核会按 target 找到它这一轮的 TurnContext，
        // 只出站、**不插话**（不会触发新一轮），但这条内容进入该会话的记录，
        // 再配上出站后写的那行流水账，它就记得「我看了什么、想到了什么」。
        const autonomous = trigger === 'self' || trigger === 'timer'
        if (autonomous && (bot.pacing?.pause?.paused(to) || bot.shared.chatPreferences?.video(to) === 'off')) {
          history.put({ ...row, sent: false, deliveryReason: 'paused' })
          st.runs.push({ at: now(), trigger, quota: trigger === 'self' ? 'self' : 'free', bvid: video.bvid,
            title: video.title.slice(0, 60), ok: true, reason: 'paused' })
          save(st)
          log.info('[看视频的地方] 目标私聊临时安静，保留感想，不主动投递')
          return { ok: true, sent: false, reason: 'paused' }
        }
        job?.sending()
        await bot.deliver(to, text, job?.delivery ?? (autonomous ? { turnCtx: { chatKey: to, wakeKind: 'watch-report' } } : {}))
        history.put({ ...row, sent: true })
        if (autonomous && cfg().sendTitle !== false && pluginOn()) {
          bot.shared.recordPublicVideo?.({ bvid: video.bvid, title: video.title, channel: trigger })
        }
        st.runs.push({ at: now(), trigger, quota: trigger === 'self' ? 'self' : 'free', bvid: video.bvid, title: video.title.slice(0, 60), ok: true, reason: 'sent' })
        save(st)
        log.info('[看视频的地方] 已发给 ' + to + '：' + video.bvid + '（' + got.thought.length + ' 字）')
        return { ok: true, sent: true, to, bvid: video.bvid }
      } catch (e) {
        if (signal?.aborted) return { ok: false, cancelled: true }
        log.error('[看视频的地方] 本轮失败: ' + (e?.stack || e?.message || e))
        // 记一次，避免失败后每 60 秒重试一次刷日志（几条路各记各的）
        if (trigger === 'self') st.chatLastAt = now()
        else if (trigger === 'timer') st.lastRunAt = now()
        save(st)
        return { ok: false, reason: String(e?.message || e) }
      } finally {
        if (activeWatch) {
          const scope = bot.core?.scopeOf?.(activeWatch.sessionId)
          if (scope) scope.closed = true
        }
        activeWatch = null
        running = false
        pending = null
      }
    }

    // ── 帧留存（2026-10-31）────────────────────────────────
    // 侧车 frames/ 的 TTL 只有 10 分钟（sidecar.config.json 的 frameTtlMs），主人几小时后追问
    // 「那天那个视频画面是什么」时早就没了。所以看完顺手把抽到的帧**复制一份**到
    //   <dataDir>/state/video-wander/frames/<YYYY-MM-DD>/<bvid>/<观看 id>/00.jpg、01.jpg…
    // 观看档案和留帧共用控制台保留期；原始 DSH 会话由宿主管理。
    function framesRoot() {
      return path.join(dataDir, 'state', 'video-wander', 'frames')
    }
    function frameDirOf(bvid, day = localDate()) {
      return path.join(framesRoot(), day, String(bvid || '').replace(/[^\w.-]/g, ''))
    }
    /** 把侧车抽的帧复制一份留着；失败只 warn（不影响这一轮） */
    function keepFrames(bvid, frames, id) {
      try {
        const dir = path.join(frameDirOf(bvid), id)
        fs.mkdirSync(dir, { recursive: true })
        const kept = []
        const list = Array.isArray(frames) ? frames : []
        list.forEach((f, i) => {
          const src = String(f?.path || '')
          if (!src) return
          const ext = path.extname(src) || '.jpg'
          const dst = path.join(dir, String(i).padStart(2, '0') + ext)
          try { fs.copyFileSync(src, dst); kept.push({ sec: Number(f?.sec) || 0, file: dst }) } catch { /* 单张失败就少一张 */ }
        })
        return kept.length ? { dir, count: kept.length, frames: kept } : null
      } catch (e) {
        log.warn('[看视频的地方] 留帧失败（不影响这次）：' + e.message)
        return null
      }
    }
    /** 每天北京时间 23:00 清一次；按帧保存时间判断，不整天误删未过期画面。 */
    function pruneFrames() {
      const t = now()
      const cutoff = t - keepDays() * 86400000
      try {
        history.prune(cutoff)
        const root = framesRoot()
        function sweep(dir, depth = 0) {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const target = path.resolve(dir, entry.name)
            if (!isInsidePath(root, target)) throw new Error('留帧清理路径越界')
            if (entry.isDirectory() && depth < 3 && (depth > 0 || /^\d{4}-\d{2}-\d{2}$/.test(entry.name))) {
              sweep(target, depth + 1)
              if (!fs.readdirSync(target).length) fs.rmdirSync(target)
            } else if (entry.isFile() && depth >= 2 && /\.(jpe?g|png|webp)$/i.test(entry.name)
              && fs.statSync(target).mtimeMs < cutoff) {
              fs.unlinkSync(target)
            }
          }
        }
        if (fs.existsSync(root)) sweep(root)
        const st = state()
        st.framesPrunedAt = t
        save(st)
      } catch (e) { log.warn('[看视频的地方] 清理过期档案失败: ' + e.message) }
    }
    function scheduleCleanup() {
      clearTimeout(cleanupTimer)
      cleanupTimer = null
      nextCleanupAt = 0
      if (!pluginOn()) return
      const stamp = now(), offset = 8 * 3600000
      const date = new Date(stamp + offset)
      nextCleanupAt = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 23) - offset
      if (nextCleanupAt <= stamp) nextCleanupAt += 86400000
      cleanupTimer = setTimeout(() => {
        try { if (pluginOn()) pruneFrames() } finally { scheduleCleanup() }
      }, nextCleanupAt - stamp)
      cleanupTimer.unref?.()
    }
    /** 旧版帧按观看日查，新版直接使用该次观看保存的路径，避免串到同视频的另一次观看。 */
    function findFrameDir(row) {
      const explicit = (row.frames || []).map((f) => f.file).filter((f) => f && fs.existsSync(f))
      if (explicit.length) return { dir: path.dirname(explicit[0]), files: explicit }
      if (!row.bvid || row.frames?.length) return null
      const d = frameDirOf(row.bvid, localDate(row.ts))
      try {
        if (fs.statSync(d).isDirectory()) {
          const files = fs.readdirSync(d).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)).sort()
          if (files.length) return { dir: d, files: files.map((f) => path.join(d, f)) }
        }
      } catch { /* 那一天没有 */ }
      return null
    }

    // ── 消息组装 ────────────────────────────────────────────
    function masterTarget() {
      const raw = String(cfg().masterQq || '').trim() || String(bot.core?.adminQq || '').trim()
      const qq = raw.replace(/\D/g, '')
      return /^\d{4,12}$/.test(qq) ? 'private:' + qq : ''
    }

    function composeMessage(video, thought) {
      const maxChars = Math.max(30, num(cfg().thoughtMaxChars, 300))
      let body = String(thought || '').trim()
      if (body.length > maxChars) body = body.slice(0, maxChars).replace(/\s+$/, '') + '…'
      const parts = []
      if (cfg().sendTitle !== false) {
        const dur = video.duration ? '（' + mmss(video.duration) + '）' : ''
        parts.push('看了：' + (video.title || video.bvid) + dur)
        parts.push('')
      }
      parts.push(body)
      if (cfg().sendLink !== false) {
        parts.push('')
        parts.push('https://www.bilibili.com/video/' + video.bvid)
      }
      return parts.join('\n')
    }

    // ── 工具（只在这个会话里能调）───────────────────────────
    function submitFinal(exec, result) {
      const sid = String(exec?.agent?.session?.id || '')
      if (!activeWatch || sid !== activeWatch.sessionId) return { ok: false, reason: '只能提交当前观看会话的结果' }
      if (activeWatch.finalized) return { ok: false, reason: '本次观看已经提交，不能重复或修改' }
      if (bot.core?.scopeOf?.(sid)?.external?.inFlight.size) return { ok: false, reason: '补查仍在进行，等结果返回后再最终提交' }
      if (typeof exec.concludeTurn !== 'function') return { ok: false, reason: '宿主不支持结束观看，本次不提交' }
      Object.assign(activeWatch.row, { status: result.kind === 'report' ? 'reported' : 'skipped',
        thought: result.thought || '', reason: result.reason || '', sent: false })
      history.put(activeWatch.row)
      exec.concludeTurn()
      activeWatch.finalized = true
      const scope = bot.core?.scopeOf?.(sid)
      if (scope) scope.closed = true
      pending = { ...result, at: now() }
      return { ok: true, message: result.kind === 'report' ? '已最终提交，将转发给主人；本次观看结束' : '好，这次不写，观看结束' }
    }
    bot.registerTool('report_watched', {
      description: '最终提交感想并结束本次观看（由内核私聊发给主人）。需要补查就先查，不能与补查并行或提交后继续。只在当前观看会话可用。',
      parameters: {
        thought: { type: 'string', required: true, description: '你的感想：看到什么、想到什么，用平时说话的语气，别写成影评' },
      },
      async execute(args = {}, exec) {
        const text = String(args.thought ?? '').trim()
        log.info('[看视频的地方] report_watched 被调用（' + text.length + ' 字）')
        if (!text) return { ok: false, reason: 'thought 不能为空' }
        return submitFinal(exec, { kind: 'report', thought: text })
      },
    })

    bot.registerTool('skip_watching', {
      description: '这次看了但不想写（没内容、看不懂、觉得没意思都算）。比硬写一篇空的强。只在你自己的「看视频的地方」会话里可用。',
      parameters: {
        reason: { type: 'string', description: '为什么不写（一句话就够，会记进日志给你自己看）' },
      },
      async execute(args = {}, exec) {
        log.info('[看视频的地方] skip_watching 被调用（' + String(args.reason ?? '').slice(0, 40) + '）')
        return submitFinal(exec, { kind: 'skip', reason: String(args.reason ?? '').slice(0, 200) })
      },
    })

    bot.registerTool('watch_status', {
      description: '查自己「看视频」的节奏：多久看一次、今天看了几次、上次看了什么。想确认还能不能看时用。',
      parameters: {},
      async execute() {
        const st = state()
        const last = [...(st.runs || [])].reverse().find((r) => r.ok)
        const selfToday = runsToday(st, 'chat')
        const selfCap = Math.max(0, num(cfg().chatMaxPerDay, 6))
        const masterToday = runsToday(st, 'master')
        return {
          ok: true,
          enabled: pluginOn(),
          autoEnabled: autoOn(),
          // 一句话对账（2026-10-30）：把三种来源分开说，别只报总数——
          // 只报总数就会出现「自己看 2 个 + 主人叫 1 个 = 3/7，可我明明只自己看了 2 个」的矛盾。
          summary: '今天看了 ' + (selfToday + masterToday + runsToday(st, 'timer')) + ' 个：'
            + '自己起的 ' + selfToday + ' 个（额度 ' + selfToday + '/' + selfCap + '）'
            + '，主人叫我 ' + masterToday + ' 个（不占额度）',
          quota: {
            selfUsed: selfToday,
            selfMax: selfCap,
            selfLeft: Math.max(0, selfCap - selfToday),
            masterUsed: masterToday,
            cooldownMin: Math.max(0, num(cfg().chatCooldownMin, 30)),
            lastSelfAt: Number(st.chatLastAt) || null,
          },
          timer: {
            everyMinutes: num(cfg().everyMinutes, 240),
            // 派生的小时数：老消费者（脚本/工具回执）读的是 everyHours，别让它突然变 undefined
            everyHours: Math.round(num(cfg().everyMinutes, 240) / 60 * 100) / 100,
            maxPerDay: num(cfg().maxPerDay, 6),
            todayCount: runsToday(st, 'timer'),
            lastRunAt: Number(st.lastRunAt) || null,
            nextDueAt: dueAt(st),
          },
          lastWatched: last ? { at: last.at, bvid: last.bvid, title: last.title } : null,
          quiet: { enabled: quietOn(), start: num(cfg().quietStart, 1), end: num(cfg().quietEnd, 8), active: inQuiet() },
        }
      },
    })

    // ── 工具：翻自己看过的视频（任何会话都能调，只读）──────────
    // 2026-10-31 线上：主人隔几小时在私聊问「那个《此弟不宜久留》你看了啥」，
    // 它只剩标题、说"画面没送过来，只能照标题瞎猜" —— 因为看视频那一轮在别的会话里。
    // 现在：感想原文进流水账（每轮能看到），这份工具有需要时再翻完整记录 + 当时抽的帧。
    bot.registerTool('watch_read', {
      description: '翻你自己看过哪些 B 站视频：完整感想原文、什么时候看的、链接、保存的平台字幕及当时抽的画面帧（返回可直接看图）。'
        + '想回答「我前几天看的那个视频说了什么」「那天画面是什么样的」就调它；'
        + '字幕状态 not_recorded 表示旧记录当时没保存字幕，不能据此认定视频没有字幕轨。'
        + '经历时间线只列观看时间和标题；感想为空不代表没抽帧，是否能看画面以本次图片回执为准。',
      parameters: {
        bvid: { type: 'string', description: '想查某一条就填 BV 号；留空 = 看最近的几条' },
        query: { type: 'string', description: '可选：标题关键词' },
        days: { type: 'string', description: '可选：只查最近几天；不填就查控制台设置的保留期内全部记录' },
        offset: { type: 'string', description: '可选：跳过几条结果，用于继续翻页，默认 0' },
        frames: { type: 'string', description: '要不要连画面一起看：1/true = 带上帧（默认带），0/false = 只看文字' },
      },
      async execute(args = {}) {
        const wantBvid = String(args.bvid || '').trim()
        const days = Math.min(keepDays(), Math.max(1, Math.round(Number(args.days) || keepDays())))
        const query = String(args.query || '').trim().toLowerCase()
        const offset = Math.max(0, Math.floor(Number(args.offset) || 0))
        const withFrames = !/^(0|false|no|否)$/i.test(String(args.frames ?? '1').trim())
        const since = now() - days * 86400 * 1000
        try { await history.importLegacy() } catch { /* 下方明确提示索引未完成，不冒充无记录 */ }
        const rows = history.all()
          .filter((r) => Number(r.ts) >= since)
          .filter((r) => (wantBvid ? String(r.bvid || '').toLowerCase() === wantBvid.toLowerCase() : true))
          .filter((r) => !query || String(r.title || '').toLowerCase().includes(query))
        if (!rows.length) {
          return {
            ok: true,
            items: [],
            count: 0,
            historyWarning: history.warning(),
            note: (wantBvid ? '没找到 ' + wantBvid : '最近 ' + days + ' 天没有看过视频的记录')
              + '（控制台保留期 ' + keepDays() + ' 天）',
          }
        }
        const picked = rows.slice(offset, offset + (wantBvid ? 1 : 5))
        const items = []
        const images = []
        for (const r of picked) {
          const item = {
            when: localDate(Number(r.ts)) + ' ' + new Date(r.ts).toLocaleTimeString('zh-CN', { hour12: false }),
            title: String(r.title || ''),
            bvid: String(r.bvid || ''),
            url: biliTargetOf(r.bvid)?.url || '',
            thought: String(r.thought || '') || '（这次没交感想）',
            channel: String(r.channel || ''),
            sessionId: r.sessionId || '',
            status: r.status,
            ...subtitleOf(r, !Object.hasOwn(r, 'subtitleStatus')),
          }
          if (withFrames && r.bvid) {
            const fd = findFrameDir(r)
            if (fd) {
              item.framesDir = fd.dir
              item.frames = fd.files.map((f, i) => ({ n: i + 1, path: f }))
              for (const [i, file] of fd.files.entries()) {
                if (images.length >= 6) break
                try {
                  const buf = await fs.promises.readFile(file)
                  if (!buf.length) continue
                  images.push({ path: file, name: String(r.bvid) + '#' + (i + 1),
                    mediaType: mediaTypeOf(buf), data: buf.toString('base64') })
                } catch (e) { log.warn('[看视频的地方] 历史帧读取失败 ' + file + ': ' + e.message) }
              }
            } else {
              item.frames = []
              item.framesGone = '未找到当次保存画面；可能此前已过期清理或当时未留存，不能据标题编画面'
            }
          }
          items.push(item)
        }
        return {
          ok: true,
          count: rows.length,
          items,
          // 内核将字节存为宿主附件，路径仅用于定位原始留帧。
          images: images.slice(0, 6),
          nextOffset: offset + picked.length < rows.length ? offset + picked.length : null,
          historyWarning: history.warning(),
          note: withFrames ? '' : '按你的要求没带画面',
        }
      },
    })

    // ── 工具：让它在对话里也能自己决定去看 ────────────────────
    // 定时器是「到点自己看」；这个是「聊着聊着想去看看」。
    // 两者共用同一套配额（everyMinutes / maxPerDay），不会因为多了一条路就能超量。
    bot.registerTool('watch_video', {
      description: '自己挑一个 B 站热门视频看（不需要对方给链接）。'
        + '调用后会**真的去看**：挑视频 → 下载抽帧 → 写感想 → 把「看了什么 + 感想 + 链接」私聊发给主人。'
        + '当前这一轮只要回一句「我去翻翻」之类的就行，不用等结果。'
        + '主人叫你看的**不占额度、不受冷却**；只有你自己起的念头才占「每天自己看几次」的额度。'
        + '想知道今天看过几个、还剩多少额度，看上面「我今天的经历」那一行，或者调 watch_status。'
        + '**在对话里想真的当场看，用 watch_now**（画面会直接给你，你自己说看到什么）；'
        + 'watch_video 是"点一下，看完另外发给你"，你自己不会亲眼看到画面。'
        + '自由时间调用会改为直接在当前对话提供画面，不自动给主人汇报；是否分享由你决定。'
        + '想用的时候：对方让你随便看看、你自己想找点话题、或者闲着没事想翻点新东西。',
      parameters: {},
      async execute(args = {}, exec) {
        const turn = (() => { try { return bot.currentTurn?.() || null } catch { return null } })()
        if (exec?.signal?.aborted || turn?._finished
          || (turn?.awakeEpoch && bot.shared?.freeTime?.active(turn) !== true)) {
          return { ok: false, cancelled: true, reason: '本次观看已取消' }
        }
        const sid = String(exec?.agent?.session?.id || '')
        // 防递归：在「看视频的地方」会话里不能再触发一次。
        // ⚠️ 这里**不能**写成裸的 bot.core?.scopeOf?.(sid) —— 内核要是没暴露 scopeOf，
        //    可选链会把整句吞掉，防递归静默失效（永远以为"不在观看会话里"）。
        //    2026-10-29 就踩过：那三个方法只传给了 dsh driver，没挂到 bot.core。
        const scopeOf = bot.core?.scopeOf
        if (typeof scopeOf !== 'function') {
          log.warn('[看视频的地方] 内核没暴露 core.scopeOf，防递归判断不可用（内核版本太老？）')
        } else if (sid && scopeOf.call(bot.core, sid)) {
          return { ok: false, reason: '现在这个会话就是看视频用的，不能再触发一次' }
        }
        if (!pluginOn()) return { ok: false, reason: '看视频功能没启用' }
        if (!String(cfg().sidecarUrl || '').trim()) return { ok: false, reason: '侧车没配，看不了' }
        if (turnChannelOf() === 'leisure') return inlineWatch.execute(args, exec)
        if (running) return { ok: false, reason: '正在看别的，等这次看完' }
        // ── 这一轮是谁起的念？（2026-10-30）──────────────────────
        // 三条通道必须分开算账，否则会出现「自己看了 2 个、主人叫了 1 个，可额度显示 3/7」的矛盾：
        //   self   = 主动接话那套推出来的念头（pacing 起的轮）→ 占额度、受冷却
        //   master = 主人在对话里让它看（正常被唤醒的轮）      → 不占额度、不受冷却
        // 判据来自 TurnContext 的 _wakeKind（内核在 runProactiveTurn 里贴的），
        // 拿不到就按 master 处理（宁可多让它看，也别把主人叫的挡掉）。
        const channel = turnChannelOf()

        const st = state()
        if (channel === 'self') {
          const chatCap = Math.max(0, num(cfg().chatMaxPerDay, 6))
          if (chatCap <= 0) return { ok: false, reason: '配置里把「对话里每天最多」设成 0 了，就是不让看' }
          const chatToday = runsToday(st, 'chat')
          if (chatToday >= chatCap) return { ok: false, reason: '今天这样看已经 ' + chatToday + ' 次了，明天再说' }
          const cdMs = Math.max(0, num(cfg().chatCooldownMin, 30)) * 60000
          const waitMs = Number(st.chatLastAt || 0) + cdMs - now()
          if (waitMs > 0) return { ok: false, reason: '刚看过一个，' + Math.ceil(waitMs / 60000) + ' 分钟后再来' }
        } else {
          // 主人叫的：不占额度、不受冷却，只留一个**很宽**的硬上限防手滑（配置 masterMaxPerDay，默认 20）
          const cap = Math.max(0, num(cfg().masterMaxPerDay, 20))
          const did = runsToday(st, 'master')
          if (cap > 0 && did >= cap) {
            return { ok: false, reason: '今天已经让我看了 ' + did + ' 个了（上限 ' + cap + '），明天再翻' }
          }
        }

        // 不 await：看一个视频要下载 + 抽帧 + 写感想，几十秒到几分钟，
        // 让工具立刻返回，这一轮先把话说完，看完的感想会另外发过来
        const job = channel === 'master' && turn?.chatKey && turn.sessionId && Number(turn.senderQq)
          ? jobs.begin(turn, masterTarget()) : null
        runOnce(channel === 'self' ? '它自己起的念头' : '主人叫它看', channel, job)
          .then(value => job?.finish(value))
          .catch((e) => log.error('[看视频的地方] 对话触发失败: ' + (e?.message || e)))
        return {
          ok: true,
          channel,
          ...(job ? { accepted: true, taskId: job.id } : {}),
          message: channel === 'self'
            ? '我去翻翻，看完了把看到的东西发给你'
            : '好，我这就去看，看完跟你说看到了什么',
        }
      },
    })

    // ── 工具：在当前对话里真的看（2026-10-30 重做）──────────────
    // 为什么不再开「看视频的地方」那个会话：用户的原话是
    //  「真的它自己干了什么，而不是点了一个按钮，然后就不是在做了，最后只是得到一个消息」。
    // 工具调用时当场下载、抽帧，回执直接带画面，不等待下一次用户输入。
    const pickAndRead = async (reason, wantedUrl = '', { signal, interest } = {}) => {
      const st = state()
      // 指定了链接（2026-11-29）：直接看这条，不参与"挑热门"。
      // 用途：先用搜索（platform_search 之类）拿到 B 站链接，看过标题/简介后自己决定要不要看画面。
      if (String(wantedUrl || '').trim()) {
        const target = biliTargetOf(wantedUrl)
        if (!target) return { ok: false, code: 'bad_url', error: '这不是 B 站视频链接（要 bilibili.com/video/… 或 BV 号）' }
        log.info('[看视频的地方] 指定视频 ' + target.bvid + '（' + reason + '）')
        const got = await readViaSidecar(target.url, signal)
        if (!got.ok) return { ok: false, code: got.code || 'failed', error: got.error || '这个视频抽不到画面' }
        return { ok: true, video: { bvid: target.bvid, title: String(got.title || '') }, data: got }
      }
      const tried = new Set()
      const maxTries = Math.max(1, num(cfg().maxPickTries, 3))
      for (let i = 0; i < maxTries; i += 1) {
        const cand = await pickVideo(st, tried, { signal, interest })
        if (!cand) return { ok: false, code: 'no_candidate', error: '没挑到合适的视频' }
        const url = 'https://www.bilibili.com/video/' + cand.bvid
        log.info('[看视频的地方] 挑中 ' + cand.bvid + '「' + String(cand.title || '').slice(0, 30) + '」（' + reason + '）')
        const got = await readViaSidecar(url, signal)
        signal?.throwIfAborted()
        if (got.ok) return { ok: true, video: cand, data: got }
        log.warn('[看视频的地方] 看不成 ' + cand.bvid + ': ' + (got.code || '') + ' ' + (got.error || '') + ' —— 换一个')
        tried.add(cand.bvid)
      }
      return { ok: false, code: 'all_failed', error: '试了几个都没抽到画面' }
    }

    const inlineWatch = {
      description: '**真的在这个对话里看一个 B 站视频**：工具会当场下载并抽几帧，'
        + '工具回执直接带上那些画面（按时间顺序），然后你自己说看到了什么、想到什么 —— '
        + '就在这个对话里说，没有人替你转述。'
        + '不传 url = 看你这条消息里贴的那个（或它刚分享的）；'
        + '传 url（B 站链接或 BV 号）= 看那条——比如先搜到几个候选、看过标题和简介，'
        + '觉得值得再花时间看画面，就把链接传进来。'
        + '主人叫你看的不占自主额度；自由时间采用共享的宽松预算，不要求每看一次都发感想。',
      parameters: {
        url: { type: 'string', description: '可选：要看的 B 站视频链接或 BV 号。不传就看你这条消息里贴的那个。' },
      },
      async execute(args, exec) {
        if (!pluginOn()) return { ok: false, reason: '看视频功能没启用' }
        if (!String(cfg().sidecarUrl || '').trim()) return { ok: false, reason: '侧车没配，看不了' }
        if (running) return { ok: false, reason: '正在看别的，等这次看完' }
        const turn = (() => { try { return bot.currentTurn?.() || null } catch { return null } })()
        if (!turn) return { ok: false, reason: '不在任何一轮对话里，看不了（这条只能聊天里用）' }
        const leisure = turn.awakeEpoch && turn.triggerMsgId == null ? turn.awakeInputState : null
        const interruption = leisure ? new AbortController() : null
        const signal = interruption && exec?.signal ? AbortSignal.any([exec.signal, interruption.signal])
          : interruption?.signal || exec?.signal
        const cancelled = () => signal?.aborted || turn._finished
          || (turn.awakeEpoch && bot.shared?.freeTime?.active(turn) !== true)
        if (cancelled()) return { ok: false, cancelled: true, reason: '本次观看已取消' }
        const sid = String(exec?.agent?.session?.id || '')
        if (!sid) return { ok: false, reason: '认不出当前会话' }

        // 通道与配额：和 watch_video 同一套
        const channel = turnChannelOf()
        const st0 = state()
        if (channel === 'leisure') {
          if (Math.max(0, num(cfg().chatMaxPerDay, 6)) <= 0) return { ok: false, reason: '配置里禁止了自主看视频' }
          const budget = bot.shared.freeTime.claim(turn, 'video')
          if (!budget.ok) return budget
        } else if (channel === 'self') {
          const cap = Math.max(0, num(cfg().chatMaxPerDay, 6))
          if (cap <= 0) return { ok: false, reason: '配置里把「它自己起的念头每天最多」设成 0 了' }
          if (runsToday(st0, 'chat') >= cap) return { ok: false, reason: '今天自己看的已经够了，明天再翻' }
          const cdMs = Math.max(0, num(cfg().chatCooldownMin, 30)) * 60000
          const wait = Number(st0.chatLastAt || 0) + cdMs - now()
          if (wait > 0) return { ok: false, reason: '刚看过一个，' + Math.ceil(wait / 60000) + ' 分钟后再来' }
        } else {
          const cap = Math.max(0, num(cfg().masterMaxPerDay, 20))
          if (cap > 0 && runsToday(st0, 'master') >= cap) return { ok: false, reason: '今天已经看了 ' + runsToday(st0, 'master') + ' 个，明天再翻' }
        }

        running = true
        if (leisure) leisure.autonomousWatch = interruption
        try {
          // url 可选：模型先搜一遍、看过标题简介后自己决定要看哪条时传进来
          const got0 = await pickAndRead(
            channel === 'leisure' ? '自由时间自己想看' : channel === 'self' ? '它自己起的念头' : '主人叫它看',
            String(args?.url || ''),
            { signal, interest: leisure?.watchInterest },
          )
          if (cancelled()) return { ok: false, cancelled: true, reason: '自主观看已中止，请先处理新消息' }
          if (!got0.ok) {
            // 只有"从热门里挑"才需要退避；指定的某条链接失败不该影响自动漫游的节奏
            if (channel !== 'leisure' && got0.code !== 'bad_url') backoff(state())
            const why = got0.code === 'no_candidate' ? '这会儿没什么可看的'
              : got0.code === 'bad_url' ? '这个链接不是 B 站视频，看不了'
                : '这段视频抽不到画面，换个时间吧'
            return { ok: false, code: got0.code, reason: why }
          }
          const { video, data } = got0
          await history.importLegacy()
          const imageParts = []
          for (const fr of Array.isArray(data.frames) ? data.frames : []) {
            signal?.throwIfAborted()
            try {
              const buf = await fs.promises.readFile(String(fr.path || ''))
              if (!buf.length) continue
              imageParts.push({ mediaType: mediaTypeOf(buf), data: buf.toString('base64'), name: 'frame@' + (Number(fr.sec) || 0) + 's' })
            } catch (e) { log.warn('[看视频的地方] 读帧失败 ' + fr.path + ': ' + e.message) }
          }
          if (cancelled()) return { ok: false, cancelled: true, reason: '本次观看已取消' }
          if (!imageParts.length) {
            if (channel !== 'leisure') backoff(state())
            return { ok: false, reason: '一帧都没读出来，这次不看了' }
          }
          const id = crypto.randomUUID()
          const kept = keepFrames(video.bvid, data.frames, id)
          const subtitles = subtitleOf(data)
          log.info('[看视频的地方] 字幕状态=' + subtitles.subtitleStatus + ' 字数=' + (subtitles.subtitle?.chars || 0))
          history.put({ id, ts: now(), bvid: video.bvid, title: video.title, sessionId: sid,
            channel, status: 'inline', thought: '', frames: kept?.frames || [], ...subtitles })
          // 记账（跨会话台账 + 本插件的 runs）
          const st = state()
          st.seen = { ...(st.seen || {}), [video.bvid]: now() }
          if (channel === 'self') st.chatLastAt = now()
          st.runs.push({ at: now(), trigger: channel, quota: channel === 'self' ? 'self' : channel === 'leisure' ? 'leisure' : 'free', bvid: video.bvid, title: String(video.title || '').slice(0, 60), ok: true, reason: 'inline' })
          save(st)
          logSelf({
            what: '看了 B 站视频「' + String(video.title || video.bvid).slice(0, 40) + '」',
            why: channel === 'leisure' ? '自由时间里我自己想看的' : channel === 'self' ? '我自己想看的' : '主人让我看的',
            where: turn.chatKey?.startsWith('group:') ? '群聊' : '私聊',
            channel,
            bvid: video.bvid,
          })
          const durSec = Number(data.durationSec) || Number(video.duration) || 0
          if (leisure) {
            const recent = (leisure.watchInterest?.recent || []).filter(id => id !== video.bvid)
            leisure.watchInterest = { recent: [video.bvid, ...recent.slice(0, 5)],
              owner: video.owner || '', category: video.tname || '' }
          }
          const meta = []
          if (video.owner) meta.push('UP ' + video.owner)
          if (video.tname) meta.push('分区 ' + video.tname)
          if (durSec) meta.push('时长 ' + mmss(durSec))
          return {
            ok: true,
            channel,
            bvid: video.bvid,
            title: video.title,
            url: biliTargetOf(video.bvid)?.url || '',
            frames: imageParts.length,
            images: imageParts,
            ...subtitles,
            info: meta.join(' ｜ '),
            message: '画面已经给你了（' + imageParts.length + ' 帧，按时间顺序）。'
              + (subtitles.subtitle ? '同时提供了平台字幕' + (subtitles.subtitle.truncated ? '的取段' : '') + '，可能有自动识别误差。'
                : '本次未取得可读字幕（状态：' + subtitles.subtitleStatus + '）。')
              + (channel === 'leisure' ? '可以自己看完继续探索、等待，或者自愿分享，不要求汇报。'
                : '你现在就把看到的说出来 —— 像平时那样跟对方说，别写成影评、别说"收到画面"这种话。')
              + '只说你看得见的；看不清就说看不清。',
          }
        } catch (error) {
          if (cancelled()) return { ok: false, cancelled: true, reason: '本次观看已取消' }
          throw error
        } finally {
          if (leisure && leisure.autonomousWatch === interruption) delete leisure.autonomousWatch
          running = false
        }
      },
    }
    bot.registerTool('watch_now', inlineWatch)

    // ── 定时器 ──────────────────────────────────────────────
    /** 插件是否启用（控制台「启用插件」那个开关；关掉内核就当它不存在） */
    const pluginOn = () => cfg().enabled !== false
    /**
     * 会不会「自己」跑。手动触发（控制台按钮 / bot.shared.videoWanderRunNow）不看这个开关 ——
     * 用户点了就是要看，不该被「自动开关」拦住。
     */
    function autoOn() {
      return pluginOn() && cfg().autoEnabled === true && num(cfg().maxPerDay, 6) > 0
    }

    function tick() {
      if (!autoOn() || running) return
      if (!String(cfg().sidecarUrl || '').trim()) return
      if (inQuiet()) return
      const st = state()
      // 只数「定时器自己看的」那部分：对话里看的走另一份配额，不占这里的名额
      if (runsToday(st, 'timer') >= Math.max(0, num(cfg().maxPerDay, 6))) return
      if (now() < dueAt(st)) return
      runOnce('到点自己看', 'timer').catch((e) => log.error('[看视频的地方] 定时触发失败: ' + (e?.message || e)))
    }

    function start() {
      if (timer) clearInterval(timer)
      timer = null
      scheduleCleanup()
      if (!autoOn()) return null
      // 60 秒一查：比最短的间隔（1 分钟）也够用，每次只是一次 Map 查找，开销可以忽略；
      // 用长间隔会让「到点」偏出好几分钟，反而显得不自然
      timer = setInterval(() => {
        try { tick() } catch (e) { log.error('[看视频的地方] tick 异常: ' + (e?.message || e)) }
      }, 60000)
      timer.unref?.()
      return timer
    }

    function stop() {
      if (timer) clearInterval(timer)
      timer = null
      clearTimeout(cleanupTimer)
      cleanupTimer = null
      nextCleanupAt = 0
    }

    start()
    bot.onDispose?.(() => { try { stop() } catch { /* ignore */ } })

    // 控制台 / 其他插件可以手动触发一次，也能查状态
    bot.shared.videoWanderRunNow = (note) => runOnce(String(note || '手动触发'), 'manual')
    bot.shared.videoWanderStatus = () => {
      const st = state()
      const selfToday = runsToday(st, 'chat')
      const selfCap = Math.max(0, num(cfg().chatMaxPerDay, 6))
      const masterToday = runsToday(st, 'master')
      return {
        ok: true,
        enabled: pluginOn(),
        autoEnabled: autoOn(),
        // 三条通道分开报（2026-10-30）：自己起的占额度，主人叫的不占
        summary: '今天看了 ' + (selfToday + masterToday + runsToday(st, 'timer')) + ' 个：'
          + '自己起的 ' + selfToday + ' 个（额度 ' + selfToday + '/' + selfCap + '）'
          + '，主人叫我 ' + masterToday + ' 个（不占额度）',
        self: { todayCount: selfToday, maxPerDay: selfCap, cooldownMin: Math.max(0, num(cfg().chatCooldownMin, 30)), lastAt: Number(st.chatLastAt) || null },
        master: { todayCount: masterToday, maxPerDay: Math.max(0, num(cfg().masterMaxPerDay, 20)) },
        everyMinutes: num(cfg().everyMinutes, 240),
        // 派生值：外部消费者（旧脚本、日志查询）读的是 everyHours
        everyHours: Math.round(num(cfg().everyMinutes, 240) / 60 * 100) / 100,
        maxPerDay: Math.max(0, num(cfg().maxPerDay, 6)),
        todayCount: runsToday(st, 'timer'),
        lastRunAt: Number(st.lastRunAt) || null,
        nextDueAt: dueAt(st),
        running,
        quiet: { enabled: quietOn(), start: num(cfg().quietStart, 1), end: num(cfg().quietEnd, 8), active: inQuiet() },
        // 清理使用到点定时器，自动观看关闭也按每天北京时间 23:00 执行。
        frames: {
          dir: framesRoot(),
          keepDays: keepDays(),
          pruneEveryHours: 24,
          cleanupTime: '23:00',
          timezone: 'Asia/Shanghai',
          nextCleanupAt,
          lastPrunedAt: Number(st.framesPrunedAt) || 0,
        },
        history: { dir: history.root, keepDays: keepDays(), warning: history.warning() },
        recent: (st.runs || []).slice(-8).reverse(),
      }
    }
    /**
     * 重置视频额度与冷却（2026-10-30，测试用）。
     *
     * 只清两样：**今天「它自己起的念头」的次数** + **上次自己看的冷却时间戳**。
     * 不清 seen（否则会重复看同一条）、不清 runs 的历史（那是流水账）。
     * 主人叫它看的那条路本来就不占额度、不受冷却，所以这里不用管它。
     */
    bot.shared.videoWanderResetQuota = () => {
      const st = state()
      const before = { selfToday: runsToday(st, 'chat'), lastSelfAt: Number(st.chatLastAt) || 0, masterToday: runsToday(st, 'master') }
      const today0 = localDate()
      // 把今天 self 通道的 run 行抹掉（只抹今天；历史留着）
      st.runs = (st.runs || []).filter((r) => {
        const isToday = localDate(Number(r.at) || 0) === today0
        const isSelf = String(r.trigger || '') === 'chat' || String(r.trigger || '') === 'self'
        return !(isToday && isSelf)
      })
      st.chatLastAt = 0
      save(st)
      log.info('[看视频的地方] 额度与冷却已重置：self ' + before.selfToday + ' → 0')
      return {
        ok: true,
        before,
        after: { selfToday: runsToday(state(), 'chat'), lastSelfAt: 0 },
        message: '已重置：自己看的今天 ' + before.selfToday + ' 次 → 0 次，冷却清空。'
          + '（主人叫它看的那 ' + before.masterToday + ' 次本来就不占额度，没动）',
      }
    }
    bot.shared.videoWanderReload = () => { stop(); start() }

    log.info('[看视频的地方] 已装配：' + (autoOn()
      ? '自动看=开（每 ' + gapText(num(cfg().everyMinutes, 240)) + '最多一次，每天 ≤' + num(cfg().maxPerDay, 6) + ' 次）'
      : '自动看=关')
      + '｜它自己起的念头：冷却 ' + Math.max(0, num(cfg().chatCooldownMin, 30)) + ' 分钟，每天 ≤'
      + Math.max(0, num(cfg().chatMaxPerDay, 6)) + ' 次；主人叫的不占额度（每天上限 '
      + Math.max(0, num(cfg().masterMaxPerDay, 20)) + ' 防手滑）')
  },
}
