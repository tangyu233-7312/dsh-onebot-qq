import fs from 'node:fs'
import path from 'node:path'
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
export function biliTargetOf(input) {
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
export const BILI_APIS = {
  // 综合热门：不支持指定分区，最像"随便刷刷"
  popular: (limit) => 'https://api.bilibili.com/x/web-interface/popular?ps=' + Math.max(1, Math.min(50, limit)) + '&pn=1',
  // 旧版分区排行榜（支持 rid），风控比 v2 松
  rankingV1: (rid) => 'https://api.bilibili.com/x/web-interface/ranking?rid=' + encodeURIComponent(rid) + '&day=3',
  // 新版分区排行榜：最新、条数最多，但最容易撞 -352
  rankingV2: (rid) => 'https://api.bilibili.com/x/web-interface/ranking/v2?rid=' + encodeURIComponent(rid) + '&type=all',
}

/** 多分区之间至少隔这么久再打下一个请求 —— 连着打是触发 -352 最快的方式 */
export const API_GAP_MS = 900
export const BRIEF_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

/**
 * 看画面之后的默认提示 —— 只是**出厂值**，用户可以在控制台
 * 「自己找视频看 → 看到画面后让它怎么想」整段重写。
 * 放成常量是为了 buildPrompt 里能在「用户清空」时回落。
 */
export const DEFAULT_WATCH_PROMPT = '下面这些图就是这个视频的画面。**只看你看得见的**：画面里有什么、在讲什么、你的感觉。\n'
  + '看不清、看不懂、觉得无聊 —— 都可以直接说，别编画面里没有的东西。\n'
  + '写完感想还可以附带几句想对主人说的话。'

/** 分区表：控制台「从哪些分区挑」用这里；value 是 B 站 rid */
export const BILI_REGIONS = [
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

export const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d)
export const now = () => Date.now()

/**
 * 分钟 → 人话（20 分钟 / 1 小时 / 1.5 小时 / 4 小时）。
 * 2026-11-25：间隔改成分钟口径后，日志和工具回执里再写「每 240 分钟」没人看得懂。
 */
export function gapText(min) {
  const m = Math.max(1, Math.round(Number(min) || 0))
  if (m < 60) return m + ' 分钟'
  const h = m / 60
  return (Number.isInteger(h) ? String(h) : h.toFixed(1)) + ' 小时（' + m + ' 分钟）'
}

/** 本地日期（只用来分天，不做时区运算） */
export function localDate(ts = now()) {
  const d = new Date(ts)
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
}

/** 秒 → mm:ss / h:mm:ss */
export function mmss(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const t = String(s % 60).padStart(2, '0')
  return h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + t : m + ':' + t
}

/** 播放量：12345 → 1.2万 */
export function viewText(n) {
  const v = Number(n) || 0
  if (v >= 1e8) return (v / 1e8).toFixed(1) + '亿'
  if (v >= 1e4) return (v / 1e4).toFixed(1) + '万'
  return String(v)
}

// ── 状态读写（原子写；坏文件不致命）────────────────────────────
export function readState(dataDir) {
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

export function writeState(dataDir, st) {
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
export function resolveRegions(raw) {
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
export function mediaTypeOf(buf) {
  if (!buf?.length) return 'image/jpeg'
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg'
  if (buf.slice(0, 3).toString('latin1') === 'GIF') return 'image/gif'
  if (buf.slice(0, 4).toString('latin1') === 'RIFF') return 'image/webp'
  return 'image/jpeg'
}
