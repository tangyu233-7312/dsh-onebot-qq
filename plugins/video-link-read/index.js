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
 *   · 原生视频先取帧，已有视频画面就不再解析第二个链接视频。内核随后补当前图和引用图。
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
import { migrateTimeoutConfig, timeoutField } from '../../kernel/plugin-timeout.js'
import { withVideoQuota } from '../../kernel/video-quota.js'
import { extractText } from '../../kernel/format.js'
import { readVideoSamples, registerVideoReader, videoHostAllowed, videoSubtitleSettings } from '../../kernel/video-samples.js'
import { requestSidecar } from '../../platform/sidecar-client.js'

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

function isBiliUrl(url) {
  return videoHostAllowed(url, ['bilibili.com', 'b23.tv', 'bili2233.cn'])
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

export default {
  id: 'video-link-read',
  provides: ['videoSubtitleSettings'],
  optional: { syncVideoSidecar: '同步服务未加载，使用侧车现有设置' },
  title: '看视频链接',
  order: 45,
  migrateConfig: migrateTimeoutConfig,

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
        + '字幕轨通常需要登录：Cookie 在「侧车运维 → 视频登录与附加内容」填写。无可用字幕时仍会读取画面。',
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
      ...timeoutField, default: 240, group: '文件与图片', section: 'B站链接 · 时长与额度',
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
    if (bot.shared) bot.shared.videoSubtitleSettings = () => videoSubtitleSettings(cfg())
    const urlOf = () => String(cfg().sidecarUrl || '').trim()
    const allowed = () => !Array.isArray(cfg().platforms) || cfg().platforms.includes('bilibili')
    function linkOf(ev) {
      if (!allowed()) return null
      const text = String(ev.rawText ?? ev.text ?? '')
      const candidates = [
        ...extractUrls(text),
        ...(Array.isArray(ev.cards) ? ev.cards.map(String) : []),
        ...urlsFromRawSegments(ev.rawSegments),
      ]
      // 只把正文里独立的 BV 号补为链接，不从其他站点的 URL 中截取视频编号。
      if (cfg().allowBvOnly !== false) candidates.push(...bvLinksOf(text.replace(URL_RE, ' ')))
      const url = candidates.find(isBiliUrl)
      return url ? { url, platform: 'bilibili' } : null
    }
    registerVideoReader(bot, 'link', {
      parse: original => linkOf(extractText(original.message ?? original.raw_message, bot.onebot?.selfId)),
      allowed,
    })

    bot.on('before-turn', async (ev) => {
      if (cfg().enabled === false || !urlOf()) return
      // 已经在别处（比如群文件视频）成功塞过帧 = 这一轮已经"看过东西"了，别再看第二段
      if (Array.isArray(ev.imageParts) && ev.imageParts.length) return
      // 私聊可以直接发链接，群聊主动接话不算被叫到。
      if (cfg().onlyWhenAddressed !== false && ev.isGroup && !ev.mentionedSelf
        && !['at', 'quote', 'keyword', 'followup'].includes(ev.wake?.kind)) return

      const text = String(ev.rawText ?? ev.text ?? '')
      const hit = linkOf(ev)
      if (!hit) return                                   // 不是支持的平台 → 完全不碰
      const src = text.includes(hit.url) ? '正文'
        : ev.cards?.some?.((c) => String(c) === hit.url) ? '卡片'
          : 'BV号'
      bot.log.debug(`[看链接] 命中 ${hit.platform}（来源=${src}）`)

      // 额度（跟 video-read 共用一个槽）
      return withVideoQuota(bot, ev, q => {
        bot.log.info(`[看链接] 额度用完（${q.why}：${q.used}/${q.max}）${ev.chatKey}`)
        if (cfg().tellOnFail !== false) {
          const why = bot.prompt(q.why === 'user' ? 'videoLink.quotaUser' : 'videoLink.quotaGroup')
          ev.hint.push(bot.prompt('videoLink.quotaFail', { why }))
        }
      }, commit => readLink(ev, hit, commit))
    })

    async function readLink(ev, hit, commit) {
      const started = Date.now()
      try {
        await bot.shared?.syncVideoSidecar?.(urlOf())
      } catch {
        bot.log.warn(`[看链接] 同步侧车设置失败（${ev.chatKey}）`)
        if (cfg().tellOnFail !== false) ev.hint.push(bot.prompt('videoLink.sidecarDown'))
        return
      }
      const { data, duration: dur, samples, failure, error } = await readVideoSamples(bot, hit)
      if (error) {
        bot.log.warn(`[看链接] ${ev.chatKey} ${error}`)
        if (cfg().tellOnFail !== false) ev.hint.push(bot.prompt('videoLink.' + (failure || 'sidecarDown'), { reason: error }))
        return
      }
      const pushed = samples.length
      for (const { mediaType, data, sec } of samples) {
        ev.imageParts.push({ sourceMessageId: ev.messageId, mediaType, data, name: `link-frame@${sec}s` })
      }
      commit()
      bot.shared?.offerVideoSamples?.(ev, { kind: 'link', messageId: ev.messageId, author: ev.sender?.qq, duration: dur, samples })
      const mmss = `${Math.floor(dur / 60)}:${String(dur % 60).padStart(2, '0')}`
      const title = String(data.title || '').trim()
      const plat = data.platform === 'bilibili' ? 'B 站' : '视频'
      ev.hint.push(bot.prompt('videoLink.frames', {
        platform: plat,
        title: title ? `「${title.slice(0, 40)}」` : '',
        duration: mmss,
        frames: pushed,
        times: samples.map(f => `${f.sec}s`).join('/'),
      }))
      // 字幕（2026-11-10）：B 站有 UP 字幕 / AI 自动字幕就当文字线索；没有就跳过
      const { subtitle, subtitleMaxChars } = videoSubtitleSettings(cfg())
      const subText = subtitle ? String(data?.subtitle?.text || '').trim().slice(0, subtitleMaxChars) : ''
      bot.log.info(`[看链接] 字幕状态=${data.subtitleStatus || (subText ? 'available' : 'unavailable')} 字数=${subText.length}`)
      if (subText) {
        ev.hint.push(bot.prompt('videoLink.subtitle', { subtitle: subText }))
      }
      // 简介 / 章节 / 评论（2026-11-10）：公开信息，不需要登录；弹幕跟随控制台开关
      try {
        if (cfg().extras !== false) {
          const exRes = await requestSidecar(bot, `${urlOf().replace(/\/+$/, '')}/extras`, {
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
    }
  },
}
