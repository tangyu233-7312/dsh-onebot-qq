/**
 * video-link-read — 链接级"点开看看"（id: 'video-link-read', order: 45）
 *
 * 2026-10-29 起支持两种情况：
 *   ① 消息里贴了 B 站链接（正文或分享卡片）；
 *   ② 消息里**只给了 BV 号**（`BV1GJ411x7h7` 这种），自动补成 `https://www.bilibili.com/video/<BV号>`。
 * 命中后走侧车 `/read` → 下载 → ffprobe → ffmpeg 抽 N 帧 → 塞进 `ev.imageParts`，模型于是"真的看过"。
 *
 * 为什么拆成两个插件：
 *   · `video-link-read` 要在 **order 45** 拦链接 —— 那里 `ev.wake` 已经由 gate-wake(10) 判完了，
 *     而且必须**早于** `link-parser`(70)、`persona-voice`(40) 已过，才能干净地把"链接"这条支线截住；
 *   · `video-read` 必须在 **order < 45** 把群文件视频抽成帧塞进 `ev.imageParts` ——
 *     晚了 `kernel:context`(50) 就不认（它只在 imageParts 为空时自己填）。
 *   两个 order 互相咬死，只能拆。
 *
 * 这个插件干的事：消息里有 B 站链接、**并且这条消息是在叫它** →
 *   先问侧车 `/read`，抽几帧塞进 `ev.imageParts`（模型于是"真的看过"这条视频）。
 *   搬不搬视频由 `link-parser`（intercept 阶段，早于本插件）决定 —— 本插件只负责"让模型看见"，
 *   不在这一层 stop（before-turn 拦不住已经在 intercept 发出的媒体，stop 只会把模型回话也吞掉）。
 *
 * 三条纪律：
 *   ① **侧车不可用 = 完全让路**（不 stop、不吭声），链接照旧交给下游，
 *      绝不会因为侧车没起就把消息吞掉。
 *   ② **不叫它就不看**：群里随手贴个链接，不该触发下载 + 多模态。
 *   ③ **不搬媒体**：只抽帧给模型看，不往群里发视频（那是 `link-parser` 的活，它开着就它干）。
 */
import fs from 'node:fs'

const URL_RE = /https?:\/\/[^\s<>"'`，。；、！？（）【】《》「」]+/gi

function extractUrls(text) {
  const out = []
  for (const m of String(text || '').matchAll(URL_RE)) {
    const u = m[0].replace(/[)\]}>.,;:'"!?]+$/, '')
    if (u.length > 10) out.push(u)
  }
  return out
}

/** 裸 BV 号（B 站视频 id）：`BV` + 10 位 base58。群里经常只贴这串，不给链接 */
const BV_RE = /(?<![0-9A-Za-z])[Bb][Vv]([0-9A-Za-z]{10})(?![0-9A-Za-z])/g

/**
 * 从文本里捞裸 BV 号并补成完整链接。
 * 只认"独立的 BV 号"（前后不能是字母数字），避免把 `xxBV1234567890yy` 这种误判。
 * @returns {string[]} 形如 https://www.bilibili.com/video/BV1GJ411x7h7
 */
function bvLinksOf(text) {
  const out = []
  for (const m of String(text || '').matchAll(BV_RE)) {
    const bv = 'BV' + m[1]
    const url = `https://www.bilibili.com/video/${bv}`
    if (!out.includes(url)) out.push(url)
  }
  return out
}

function platformOf(url) {
  const u = String(url || '').toLowerCase()
  if (/bilibili\.com|b23\.tv|bili2233\.cn/.test(u)) return 'bilibili'
  return ''
}

/**
 * 从「原始段」里捞卡片链接（兜底层）。
 * `ev.cards` 已经被内核抽过一遍，但 QQ 小程序卡片的链接埋在 `meta.detail_1.qqdocurl` /
 * `meta.news.jumpUrl` 之类的深层字段里，内核的 `extractCardUrl` 只认它知道的几个路径。
 * 这里把 json 段整段丢进正则再按平台过滤 —— 宁可多找一个，也别整条漏掉。
 */
function urlsFromRawSegments(segs) {
  const out = []
  for (const seg of Array.isArray(segs) ? segs : []) {
    if (String(seg?.type || '') !== 'json') continue
    const d = seg?.data ?? seg ?? {}
    // QQ 卡片 JSON 里的斜杠是转义过的。段里的 data 既可能是**原始 JSON 串**（`https:\/\/`），
    // 也可能是被内核 JSON.parse 过再 stringify 的（`https:\\/\\/`）。**两种转义都还原**，别只认一种。
    const body = typeof d === 'string' ? d : (d.data ?? '')
    const raw = String(body)
      .replace(/\\\\\//g, '/')   // \\/  → /
      .replace(/\\\//g, '/')     // \/   → /
    if (!raw) continue
    for (const m of raw.matchAll(/https?:\/\/[^\s"'<>]+/gi)) {
      const u = m[0].replace(/[)\]}>.,;:'"!?]+$/, '')
      if (u.length > 10 && !out.includes(u)) out.push(u)
    }
  }
  return out
}

/** 按文件头认图片 MIME：侧车通常给 JPEG，但不硬编码（防止协议漂移） */
function mediaTypeOf(buf) {
  if (!buf?.length) return 'image/jpeg'
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg'
  if (buf.slice(0, 3).toString('latin1') === 'GIF') return 'image/gif'
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return 'image/jpeg'
}

function quotaCheck(bot, chatKey, qq, perUserHour, perGroupHour) {
  const st = bot.state?.get?.(chatKey) ?? {}
  const scratch = (st._scratch ||= Object.create(null))
  const slot = (scratch['video-read:quota'] ||= { users: new Map(), group: [] })
  const now = Date.now()
  const hourAgo = now - 3600_000
  slot.group = slot.group.filter((t) => t > hourAgo)
  for (const [k, arr] of slot.users) {
    const kept = arr.filter((t) => t > hourAgo)
    if (kept.length) slot.users.set(k, kept)
    else slot.users.delete(k)
  }
  const mine = slot.users.get(Number(qq)) ?? []
  if (perUserHour > 0 && mine.length >= perUserHour) return { ok: false, why: 'user', used: mine.length, max: perUserHour }
  if (perGroupHour > 0 && slot.group.length >= perGroupHour) return { ok: false, why: 'group', used: slot.group.length, max: perGroupHour }
  return {
    ok: true,
    commit() { mine.push(now); slot.users.set(Number(qq), mine); slot.group.push(now) },
  }
}

export default {
  id: 'video-link-read',
  title: '看视频链接',
  order: 45,

  configSchema: {
    enabled: {
      type: 'bool', default: true, group: '文件与图片', section: 'B站链接 · 开关',
      label: '点开 B 站链接看视频',
      hint: '开：群里有人**叫它**并贴了 B 站链接时，它会把视频下下来抽帧真看一眼再回话；'
        + '关：链接按普通网页处理（模型只拿得到标题和简介）。需要侧车在跑。',
    },
    sidecarUrl: {
      type: 'str', default: 'http://127.0.0.1:3972', group: '文件与图片', section: 'B站链接 · 开关',
      label: '侧车地址',
      hint: '跟看视频共用一个侧车；留空 = 关闭。',
    },
    onlyWhenAddressed: {
      type: 'bool', default: true, group: '文件与图片', section: 'B站链接 · 开关',
      label: '只在被叫到时点开链接',
      hint: '建议开：只有 @ 它 / 叫唤醒词 / 引用它 / 私聊里贴的链接才下载抽帧；关：群里任何人贴的链接都看（更费钱）。\n'
        + '⚠️ 主动接话轮不在这里面——那是它自己找的话，不会为了它去下载视频。',
    },
    allowBvOnly: {
      type: 'bool', default: true, group: '文件与图片', section: 'B站链接 · 开关',
      label: '只发 BV 号也能看',
      hint: '开：群里只贴一串 BV 号（如 BV1GJ411x7h7）而不贴链接时，也当 B 站视频去下载抽帧。\n'
        + '关：只认完整链接。',
    },
    extras: {
      type: 'bool', default: true, group: '文件与图片', section: 'B站链接 · 读哪些内容',
      label: '连简介和评论一起读',
      hint: '开（推荐）：B 站视频的**简介、分P章节、热门评论前几条**会和抽帧一起交给模型 —— 都是公开信息，不需要登录。'
        + '关：只看画面。',
    },
    extrasDanmaku: {
      type: 'bool', default: false, group: '文件与图片', section: 'B站链接 · 读哪些内容',
      label: '再加上弹幕样本',
      hint: '默认关。弹幕多是「哈哈哈」「笑死」这类反应，对「视频讲了什么」帮助有限，还可能带偏；'
        + '想要热闹感再打开（取前 40 条）。',
    },
    subtitle: {
      type: 'bool', default: true, group: '文件与图片', section: 'B站链接 · 读哪些内容',
      label: '连字幕一起读',
      hint: '开（推荐）：B 站视频有 UP 上传字幕或 AI 自动字幕时，把字幕也交给模型 —— 比只抽 8~11 帧准得多。'
        + '字幕轨通常需要登录：Cookie 在「链接解析 → 看视频（侧车）」填写。无可用字幕时仍会读取画面。',
    },
    subtitleMaxChars: {
      type: 'int', default: 6000, min: 500, max: 20000, step: 500, group: '文件与图片', section: 'B站链接 · 读哪些内容',
      label: '字幕最多带多少字',
      hint: '超长字幕会按时间均匀抽段（保开头—中段—结尾），不会整段塞满上下文。默认 6000 字约 3~4k token。',
    },
    platforms: {
      type: 'group', default: ['bilibili'], group: '文件与图片', section: 'B站链接 · 读哪些内容',
      label: '只点开这些平台',
      hint: '默认 bilibili（2026-11-10 起抖音已下线：它现在强制要 cookie，拿不到画面）。',
    },
    frames: {
      type: 'int', default: 8, min: 1, max: 24, step: 1, group: '文件与图片', section: 'B站链接 · 抽帧与画质',
      label: '短视频抽几帧',
      hint: '跟群文件视频一致即可。',
    },
    framesLong: {
      type: 'int', default: 11, min: 1, max: 24, step: 1, group: '文件与图片', section: 'B站链接 · 抽帧与画质',
      label: '长视频抽几帧',
      hint: '视频超过下面那个"多长算长"的秒数时，改用这个帧数。\n'
        + '为什么分开：10 分钟的片子 8 帧够概括，11 分钟以上开始漏内容，多给几帧能接上"讲了哪几段"；'
        + '而 1 分钟的小视频抽 11 帧纯属浪费（相邻帧几乎一样）。',
    },
    framesSplitSec: {
      type: 'int', default: 600, unit: '秒', group: '文件与图片', section: 'B站链接 · 抽帧与画质',
      min: 30, max: 3600, step: 30,
      label: '多长算"长视频"',
      hint: '默认 600 秒 = 10 分钟。超过就用「长视频抽几帧」。只影响抽帧数量，'
        + '不影响「最长看多久」（那个超了直接不看）。',
    },
    maxSide: {
      type: 'int', default: 1024, min: 256, max: 2048, step: 64, group: '文件与图片', section: 'B站链接 · 抽帧与画质',
      label: '帧的长边像素',
      hint: 'DSH 单图上限 2MB，1024 基本不会超。',
    },
    maxSeconds: {
      type: 'int', default: 600, unit: '秒', group: '文件与图片', section: 'B站链接 · 时长与额度',
      label: '最长看多久的视频',
      hint: '超过就不看。默认 600 秒。',
    },
    timeoutMs: {
      type: 'int', default: 240, unit: '秒', scale: 1000, group: '文件与图片', section: 'B站链接 · 时长与额度',
      label: '等侧车的超时',
      hint: '链接要现下载，比群文件慢，默认 240 秒。超时后链接照旧交给下游。',
    },
    perUserHour: {
      type: 'int', default: 0, min: 0, max: 100, group: '文件与图片', section: 'B站链接 · 时长与额度',
      label: '每人每小时最多看几个（0 = 不限）',
      hint: '默认 **0 = 不限制**（不擅自搬旧机器人的额度）。'
        + '想跟「看视频」统一，就把两处填同一个数：**计数槽本来就是共用的**，这里只决定"拦不拦"。',
    },
    perGroupHour: {
      type: 'int', default: 0, min: 0, max: 500, group: '文件与图片', section: 'B站链接 · 时长与额度',
      label: '每群每小时最多看几个（0 = 不限）',
      hint: '默认 **0 = 不限制**。',
    },
    tellOnFail: {
      type: 'bool', default: true, group: '文件与图片', section: 'B站链接 · 时长与额度',
      label: '没看成时说一句',
      hint: '开：链接打不开/超时长时如实说一句；关：静默交给下游。',
    },
  },

  setup(bot) {
    const cfg = () => bot.cfg || {}
    // 字幕设置只在此处维护，链接搬运下载时读取同一份设置。
    if (bot.shared) bot.shared.videoSubtitleSettings = () => ({
      subtitle: cfg().subtitle !== false,
      subtitleMaxChars: Math.max(500, Math.min(20000, Number(cfg().subtitleMaxChars) || 6000)),
    })
    const urlOf = () => String(cfg().sidecarUrl || '').trim()
    /**
     * 等侧车的超时（毫秒）。
     * ⚠️ 这里必须做兼容：控制台的 timeoutMs 是**子插件项**，
     *    storedOf() 对非 core 项不做 scale 换算，所以配置里存的是**人话单位（秒）**：
     *    schema 写 default: 240，面板显示 240 秒，存进去也是 240。
     *    原代码直接当毫秒用 → Math.max(5000, 240) = 5 秒，比侧车实际耗时（6~12 秒）还短，
     *    于是每次 QQ 短视频都被判「超时」，用户看到的是「看视频的服务没起来」
     *    （2026-10-29 实测：侧车 6.2 秒出帧，插件 5 秒就放弃）。
     *    口径与 gate-wake / imagegen / group-welcome 一致：>= 1000 当毫秒，否则当秒。
     */
    const timeoutMsOf = () => {
      const n = Number(cfg().timeoutMs)
      if (!Number.isFinite(n) || n <= 0) return 240 * 1000
      return n >= 1000 ? Math.round(n) : Math.round(n * 1000)
    }

    // ── 工具：搜 B 站（2026-11-29）──────────────────────────────────
    //
    // 为什么要有它：11-29 群里问「虹曙耳机」，机器人当时只有 web_fetch，只能手爬
    //   `cn.bing.com/search?q=…` 的结果页 —— 生僻品牌被拆成单字，回来全是「虹」字释义和同名的人，
    //   它只能如实说"搜不到"。而 B 站自己的搜索接口**公开、免登录、免 cookie**：
    //   实测评出 20 条，第一条就是对上型号的评测视频。
    //
    // 为什么不复用 free-search 的 platform_search：那是 profile 级插件，QQ 会话的 preset
    //   只放行 preset 里登记过的工具，拿不进来；而 B 站这个接口本来就不需要额外依赖。
    //
    // 纪律：只读（不发消息、不下载、不占看视频额度）；失败如实说，不猜内容。
    const BILI_SEARCH_API = 'https://api.bilibili.com/x/web-interface/search/all/v2'
    const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
    const stripTags = (s) => String(s || '')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
      .replace(/\s+/g, ' ').trim()
    const playText = (n) => {
      const v = Number(n) || 0
      if (v >= 100000000) return `${(v / 100000000).toFixed(1)}亿`
      if (v >= 10000) return `${(v / 10000).toFixed(1)}万`
      return String(v)
    }

    bot.registerTool('search_bilibili', {
      description: '在 B 站搜视频（标题、UP 主、播放量、时长、链接）。'
        + '想知道「B 站上有没有人做过 / 怎么评价某个牌子或型号」、或用户提到一个你不认识的牌子时用它，'
        + '比拿网页搜索去猜准。只看视频标题与元信息，不会下载视频；'
        + '要真的看画面，再把返回里的链接交给 watch_now 或让用户贴出来。',
      parameters: {
        keyword: { type: 'string', required: true, description: '搜索词（品牌 / 型号 / 人名，越具体越好，例如「虹曙 EH1 静电耳机」）' },
        max: { type: 'integer', description: '最多返回几条，默认 8，上限 15' },
      },
      async execute(args = {}) {
        const keyword = String(args.keyword || '').trim()
        if (!keyword) return '要给一个搜索词才能搜 B 站'
        const max = Math.max(1, Math.min(15, Number(args.max) || 8))
        let data
        try {
          const res = await fetch(`${BILI_SEARCH_API}?keyword=${encodeURIComponent(keyword)}`, {
            headers: { 'user-agent': BILI_UA, referer: 'https://www.bilibili.com' },
            signal: AbortSignal.timeout(15000),
          })
          if (!res.ok) return `B 站搜索接口返回 HTTP ${res.status}，这次没搜到东西（过会儿再试）`
          data = await res.json()
        } catch (e) {
          return `B 站搜索没连上（${e?.name === 'TimeoutError' ? '超时' : String(e?.message || e)}），这次没搜到东西`
        }
        if (Number(data?.code) !== 0) {
          return `B 站搜索被挡了（code ${data?.code}${data?.message ? ' ' + data.message : ''}），这次没搜到东西`
        }
        const items = []
        for (const section of data?.data?.result || []) {
          for (const item of section?.data || []) {
            if (!item || !item.arcurl) continue
            const bv = String(item.bvid || '').trim()
            items.push({
              title: stripTags(item.title) || bv || '(无标题)',
              author: stripTags(item.author),
              play: Number(item.play) || 0,
              duration: stripTags(item.duration),
              url: String(item.arcurl).replace(/^http:/, 'https:'),
            })
            if (items.length >= max) break
          }
          if (items.length >= max) break
        }
        if (!items.length) return `B 站搜「${keyword}」没有视频结果（换个词试试，或本来就没这个牌子）`
        const lines = items.map((it, i) => `${i + 1}. ${it.title}${it.author ? ` — UP：${it.author}` : ''}`
          + ` ｜ 播放 ${playText(it.play)}${it.duration ? ` ｜ ${it.duration}` : ''}\n   ${it.url}`)
        return `B 站搜「${keyword}」（${items.length} 条）：\n${lines.join('\n')}\n`
          + '（只有标题和元信息；要真的看画面，把链接发给我或用 watch_now）'
      },
    })

    /**
     * 这条消息是不是"冲它来的"（=「只在被叫到时看」的判据）。
     *
     * 为什么不用 `ev.wake`：内核只在「被叫」（@ / 引用 / 唤醒词 / 接续）时才置 wake，
     * 而**私聊**由 gate-wake 置 `{kind:'private'}`、**主动接话轮**则根本没有 wake 语义。
     * 旧实现一律 `if (!ev.wake) return`，等于"私聊里贴链接永远不看"——现在是按来源判断：
     *   · 私聊（非群）→ 只要对方发了就看
     *   · 群聊 → @它 / 引用它 / 叫了唤醒词 / 接续补发 都算；主动接话轮（proactive）不算
     */
    function isAddressed(ev) {
      if (!ev) return false
      if (!ev.isGroup) return true
      if (ev.mentionedSelf) return true
      const kind = String(ev.wake?.kind || '')
      if (['at', 'quote', 'keyword', 'followup'].includes(kind)) return true
      // 没有 wake（主动接话轮 / 没被叫）→ 不看
      return false
    }

    bot.on('before-turn', async (ev) => {
      if (cfg().enabled === false || !urlOf()) return
      // 已经在别处（比如群文件视频）成功塞过帧 = 这一轮已经"看过东西"了，别再看第二段
      if (Array.isArray(ev.imageParts) && ev.imageParts.length) return
      // 「只在被叫到时看」：判据是这条消息**是不是冲它来的**，不是 ev.wake 有没有值。
      // ⚠️ 内核只在「被叫」时置 ev.wake；主动接话轮（wake.kind=proactive）没有 wake 语义，
      //    但它们也不该触发下载（见 isAddressed 的注释）。
      if (cfg().onlyWhenAddressed !== false && !isAddressed(ev)) return

      // 链接来源有两条，**都要看**：
      //   ① 正文里的链接（用户直接打字贴的）
      //   ② `ev.cards` —— QQ 小程序/分享卡片。⚠️ 内核 format.js:405-407 把卡片里的链接
      //      抽出来单独放 cards，**不塞进 text**（注释：保持"卡片不算文字"的旧行为）。
      //      所以只搜 rawText 会漏掉所有卡片分享 —— 这是踩过的坑，别再改回去。
      const text = String(ev.rawText ?? ev.text ?? '')
      const candidates = [
        ...extractUrls(text),
        ...(Array.isArray(ev.cards) ? ev.cards.map(String) : []),
        ...urlsFromRawSegments(ev.rawSegments),
      ]
      // ③ 裸 BV 号：群里经常只贴一串 BV1xxxxxxxxx，不给链接 —— 补成完整地址再走同一条路
      if (cfg().allowBvOnly !== false) candidates.push(...bvLinksOf(text))
      const allowed = Array.isArray(cfg().platforms) ? cfg().platforms.map(String) : ['bilibili']
      const hit = candidates.map((u) => ({ url: u, platform: platformOf(u) }))
        .find((x) => x.platform && allowed.includes(x.platform))
      if (!hit) return                                   // 不是支持的平台 → 完全不碰
      const src = text.includes(hit.url) ? '正文'
        : ev.cards?.some?.((c) => String(c) === hit.url) ? '卡片'
          : 'BV号'
      bot.log.debug(`[看链接] 命中 ${hit.platform} ${hit.url.slice(0, 80)}（来源=${src}）`)

      // 额度（跟 video-read 共用一个槽）
      const q = quotaCheck(bot, ev.chatKey, ev.sender?.qq,
        Number(cfg().perUserHour ?? 0), Number(cfg().perGroupHour ?? 0))
      if (!q.ok) {
        bot.log.info(`[看链接] 额度用完（${q.why}：${q.used}/${q.max}）${ev.chatKey}`)
        if (cfg().tellOnFail !== false) {
          const why = bot.prompt(q.why === 'user' ? 'videoLink.quotaUser' : 'videoLink.quotaGroup')
          ev.hint.push(bot.prompt('videoLink.quotaFail', { why }))
        }
        return
      }

      const started = Date.now()
      let data = null
      try {
        await bot.shared?.syncVideoSidecar?.(urlOf())
        const res = await fetch(`${urlOf().replace(/\/+$/, '')}/read`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            url: hit.url,
            platform: hit.platform,
            subtitle: cfg().subtitle !== false,
            subtitleMaxChars: Math.max(500, Math.min(20000, Number(cfg().subtitleMaxChars) || 6000)),
            frames: Number(cfg().frames) || 8,
            // 动态抽帧：超过 framesSplitSec 就用 framesLong 帧（侧车按实际时长选）
            framesLong: Number(cfg().framesLong) || 11,
            framesSplitSec: Number(cfg().framesSplitSec) || 600,

            maxSide: Number(cfg().maxSide) || 1024,
            maxSeconds: Number(cfg().maxSeconds) || 600,
          }),
          signal: AbortSignal.timeout(timeoutMsOf()),
        })
        data = await res.json()
      } catch (e) {
        // 侧车不可用 → 完全让路，链接照旧交下游。
        // 但**要说一句**：否则模型只拿到标题简介，会顺着简介编画面（用户看到的就是"它其实没看"）。
        bot.log.warn(`[看链接] 侧车不可用（${ev.chatKey}）: ${e.name === 'TimeoutError' || e.name === 'AbortError' ? '超时' : e.message}`)
        if (cfg().tellOnFail !== false) {
          ev.hint.push(bot.prompt('videoLink.sidecarDown'))
        }
        return
      }
      if (!data?.ok) {
        bot.log.info(`[看链接] 侧车拒绝: ${data?.code} ${data?.error || ''}`)
        if (cfg().tellOnFail !== false) {
          ev.hint.push(bot.prompt('videoLink.rejected', { reason: failText(data) }))
        }
        return    // 让路：link-parser / 模型照常处理这条链接
      }

      let pushed = 0
      for (const f of Array.isArray(data.frames) ? data.frames : []) {
        try {
          const buf = await fs.promises.readFile(String(f.path || ''))
          if (!buf.length) continue
          ev.imageParts.push({
            mediaType: mediaTypeOf(buf),
            data: buf.toString('base64'),
            name: `link-frame@${Number(f.sec) || 0}s`,
          })
          pushed += 1
        } catch (e) {
          bot.log.warn(`[看链接] 读帧失败 ${f.path}: ${e.message}`)
        }
      }
      if (!pushed) {
        if (cfg().tellOnFail !== false) ev.hint.push(bot.prompt('videoLink.noFrames'))
        return
      }

      q.commit()
      const dur = Number(data.durationSec) || 0
      const mmss = `${Math.floor(dur / 60)}:${String(dur % 60).padStart(2, '0')}`
      const title = String(data.title || '').trim()
      const plat = data.platform === 'bilibili' ? 'B 站' : '视频'
      ev.hint.push(bot.prompt('videoLink.frames', {
        platform: plat,
        title: title ? `「${title.slice(0, 40)}」` : '',
        duration: mmss,
        frames: pushed,
        times: (data.frames || []).map((f) => `${f.sec}s`).join('/'),
      }))
      // 字幕（2026-11-10）：B 站有 UP 字幕 / AI 自动字幕就当文字线索；没有就跳过
      const subText = cfg().subtitle === false ? '' : String(data?.subtitle?.text || '').trim().slice(0, Math.max(500, Math.min(20000, Number(cfg().subtitleMaxChars) || 6000)))
      bot.log.info(`[看链接] 字幕状态=${data.subtitleStatus || (subText ? 'available' : 'unavailable')} 字数=${subText.length}`)
      if (subText) {
        ev.hint.push(bot.prompt('videoLink.subtitle', { subtitle: subText }))
      }
      // 简介 / 章节 / 评论（2026-11-10）：公开信息，不需要登录；弹幕跟随控制台开关
      try {
        if (cfg().extras !== false) {
          const exRes = await fetch(`${urlOf().replace(/\/+$/, '')}/extras`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: hit.url }),
            signal: AbortSignal.timeout(20000),
          })
          const ex = exRes.ok ? await exRes.json() : null
          if (ex && ex.ok) {
            const bits = []
            if (ex.desc) bits.push('[简介] ' + String(ex.desc).slice(0, 800))
            if (Array.isArray(ex.chapters) && ex.chapters.length) bits.push('[分P/章节] ' + ex.chapters.join(' / ').slice(0, 600))
            const cs = (ex.comments || []).slice(0, 5)
            if (cs.length) bits.push('[热门评论] ' + cs.map((c) => (c.likes ? `(${c.likes}赞)` : '') + c.text).join(' ｜ ').slice(0, 800))
            if (cfg().extrasDanmaku === true && (ex.danmaku || []).length) bits.push('[弹幕样本] ' + ex.danmaku.join(' / ').slice(0, 600))
            if (bits.length) {
              ev.hint.push(bot.prompt('videoLink.extras', { bits: bits.join('\n') }))
            }
          }
        }
      } catch { /* 拿不到就算了，不影响抽帧 */ }
      // 把"这次看了哪条视频"记下来，供出站装饰/控制台排障（不参与回复内容）
      ev._scratch['video-link-read:last'] = {
        url: hit.url, platform: data.platform || hit.platform, title: title.slice(0, 80),
        durationSec: dur, frames: pushed, at: Date.now(),
      }
      // 不 stop：视频是否搬进群由 link-parser（intercept 阶段，早于本插件）决定；
      // 本插件只负责给模型塞画面，stop 在这里拦不住已经发出的媒体，只会把模型回话也吞掉。
      bot.log.info(`[看链接] ${ev.chatKey} ${data.platform} ${mmss} ${pushed} 帧 (${Date.now() - started}ms)`)
      return


      function failText(d) {
        switch (String(d?.code || '')) {
          case 'too_long': return '这视频太长了，我看不动…'
          case 'too_big': return '这视频太大了，我看不动…'
          case 'busy': return '我这会儿正看着别的视频，等会儿再看~'
          case 'nomatch': return '这链接我打不开…'
          case 'download_failed': return '这链接我打不开（平台可能要求登录）…'
          default: return '这视频我没看成…'
        }
      }
    })
  },
}
