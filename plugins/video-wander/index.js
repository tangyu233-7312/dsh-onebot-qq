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
import { createWatchHistory, visibleWatch, watchRecordId } from './history.js'
import { learnInterest, pickCandidate, retainInterests } from './interests.js'
import { createMediaJobs } from '../../kernel/media-jobs.js'
import { watchSettings } from '../../kernel/watch-settings.js'
import { isInsidePath } from '../../platform/paths.js'
import { cqImage } from '../../platform/cq-file.js'
import { requestSidecar } from '../../platform/sidecar-client.js'

import { now, mediaTypeOf, resolveRegions, readState, writeState, viewText, mmss, localDate, gapText,
  biliTargetOf, BILI_APIS, API_GAP_MS, BRIEF_UA, DEFAULT_WATCH_PROMPT } from './catalog.js'

import { configSchema, migrateConfig, watchNumber } from './config.js'
export { migrateConfig }

export default {
  id: 'video-wander',
  provides: ['videoWanderStatus', 'watchJobs'],
  optional: { videoSubtitleSettings: '字幕设置未加载，使用默认值', syncVideoSidecar: '同步服务未加载，使用侧车现有设置' },
  title: '自己找视频看',
  order: 47,

  migrateConfig,

  configSchema,

  setup(bot) {
    const cfg = () => bot.cfg || {}
    const limits = () => watchSettings(cfg())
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
    const number = key => watchNumber(cfg(), key)
    const researchLimit = () => number('researchMaxCalls')
    const keepDays = () => number('historyKeepDays')
    const queryDays = value => Math.min(keepDays(), Math.max(1, Math.round(Number(value) || keepDays())))
    const scopeOptions = (closed = false) => ({ externalTools: { names: ['web_search', 'web_fetch'], maxCalls: researchLimit() }, closed })
    const history = createWatchHistory({ dataDir, dsh, selfLog: bot.selfLog, log })
    const lifetime = new AbortController()
    let running = false
    // 无需读取最近观看列表或磁盘记录。涵盖自主、定时、手动和对话点看。
    bot.shared.watchRunning = () => running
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
    const save = (st) => {
      retainInterests(st, keepDays())
      writeState(dataDir, st)
    }

    const quietOn = () => cfg().quietEnabled !== false
    const inQuiet = (ts = now()) => {
      if (!quietOn()) return false
      const s = number('quietStart'), e = number('quietEnd')
      if (s === e) return false
      const h = new Date(ts).getHours()
      return s < e ? (h >= s && h < e) : (h >= s || h < e)
    }

    const quietStatus = () => ({ enabled: quietOn(), start: number('quietStart'), end: number('quietEnd'), active: inQuiet() })

    // 自主观看按 quota 计数，兼容使用旧 trigger 名称的流水。
    function runsToday(st, channel) {
      const today = localDate()
      return st.runs.filter(r => {
        const trigger = r.trigger || 'timer'
        if (channel !== 'chat') return trigger === channel && localDate(Number(r.at)) === today
        const quota = r.quota || (trigger === 'master' || trigger === 'manual' ? 'free' : 'self')
        return quota === 'self' && localDate(Number(r.at)) === today
      }).length
    }

    /**
     * 写一行「我自己的流水账」（2026-10-30）。
     * 为什么要它：DSH 会话是一条 QQ 线一个 —— 它在「看视频的地方」看完，
     * 私聊里的它根本不知道，于是出现「唉？已经看了吗？」。台账是跨会话的唯一真相。
     * 内核没暴露 selfLog（老副本 / 单测）时静默降级，不影响看视频。
     */
    const logSelf = (entry, chatKey = masterTarget()) => {
      try {
        // 后台感想只发私聊，不能按触发点看的群聊归属。就地观看显式传入当前聊天。
        bot.selfLog?.append?.({ kind: 'watch', ...entry, chatKey })
      } catch { /* 记账失败不许影响看视频 */ }
    }
    /** 只有 pacing 主动轮占自主观看额度；被叫或无法识别来源时按 master 处理。 */
    const turnChannelOf = turn => {
      if (bot.shared?.freeTime?.active(turn) === true) return 'leisure'
      return turn?.wakeKind === 'proactive' ? 'self' : 'master'
    }

    // 当场看和后台看共用普通聊天额度。自由时间走自己的滚动预算。
    function watchDenial(st, channel) {
      const { chatMaxPerDay, masterMaxPerDay } = limits()
      if (channel === 'self') {
        if (!chatMaxPerDay) return '「主动接话观看每日上限」设成 0 了'
        const count = runsToday(st, 'chat')
        if (count >= chatMaxPerDay) return '今天这样看已经 ' + count + ' 次了，明天再说'
        const wait = st.chatLastAt + number('chatCooldownMin') * 60000 - now()
        if (wait > 0) return '刚看过一个，' + Math.ceil(wait / 60000) + ' 分钟后再来'
      } else if (masterMaxPerDay > 0) {
        const count = runsToday(st, 'master')
        if (count >= masterMaxPerDay) return '今天已经让我看了 ' + count + ' 个了（上限 ' + masterMaxPerDay + '），明天再翻'
      }
    }

    /** 正常节奏下的下次到点时间 */
    const dueAt = (st) => Number(st.lastRunAt || 0) + limits().everyMinutes * 60000

    /** 失败/空手而归之后：把 lastRunAt 往前挪，等于「retryMinutes 后再试」 */
    function backoff(st) {
      const gapMs = limits().everyMinutes * 60000
      st.lastRunAt = now() - gapMs + number('retryMinutes') * 60000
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

    async function pickVideo(st, tried = new Set(), { signal, interest, chat, autonomous } = {}) {
      const regions = resolveRegions(cfg().regions)
      const limit = number('candidatesLimit')
      const maxSec = number('maxMinutes') * 60
      const excludeDays = number('excludeDays')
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
              owner: String(v?.owner?.name || '').slice(0, 60),
              mid: String(v?.owner?.mid || ''),
              tname: String(v?.tname || '').slice(0, 60),
              duration,
              view: Number(v?.stat?.view) || 0,
              desc: String(v?.desc || '').slice(0, 300),
            })
          }
          // 这个分区已经有候选了，不用再试更差的接口
          if (pool.size) break
        }
      }
      retainInterests(st, keepDays())
      return pickCandidate([...pool.values()], {
        cfg: cfg(),
        current: interest,
        interests: autonomous && cfg().personalInterests !== false ? st.interests : [],
        actionOf: video => chat && bot.shared.chatPreferences?.videoAction?.(chat, video),
      })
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
      const timeoutMs = number('sidecarTimeoutSec') * 1000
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
            frames: number('frames'),
            framesLong: number('framesLong'),
            framesSplitSec: number('framesSplitMin') * 60,
            maxSide: number('maxSide'),
            maxSeconds: number('maxMinutes') * 60,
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
          const graceMs = number('reportGraceSec') * 1000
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
          .then(() => dsh.prompt(sessionId, text, imageParts, {
            onImageFallback() {
              if (activeWatch?.sessionId === sessionId) activeWatch.shareable = []
            },
          }))
          .catch((e) => finish({ timeout: false, got: null, error: String(e?.message || e) }))
      })
    }

    /** 拼这一轮的提示词 —— 它看到的东西只有这些，别替它总结 */
    function buildPrompt(video, durText, subtitles, autonomous) {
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
      const maxChars = number('thoughtMaxChars')
      const limit = researchLimit()
      if (limit) lines.push('影响理解的疑点可用 web_search / web_fetch 补查，合计最多 ' + limit + ' 次，足够就停。')
      lines.push(subtitles.subtitle
        ? '画面是抽样帧，字幕是平台文字线索，自动识别可能有误；区分画面、字幕与联网背景，不要补编未提供的内容。'
        : '这些是抽样画面，本次没有取得可读字幕（状态：' + subtitles.subtitleStatus + '）。区分亲眼所见与查到的背景；联网资料不能冒充本视频讲过的内容。')
      lines.push('最后单独提交感想或跳过，提交后观看结束。')
      lines.push('')
      lines.push('1. report_watched(thought="你的感想") —— 正常看完了，想把感觉说出来')
      lines.push('   不超过 ' + maxChars + ' 字，用你自己平时说话的语气，别写成影评/复述简介。')
      if (cfg().shareFrame !== false) lines.push('确实想分享一幕时才加 frame，按本次看到的图从 1 数。看不到图、可能剧透或不宜分享时省略。')
      if (autonomous && cfg().personalInterests !== false) lines.push('你自己还想看这个作者或分区时可加 interested=true，不代表对方的喜好。')
      lines.push('2. skip_watching(reason="为什么不写") —— 画面看不清、内容没意思、什么都说不上来')
      lines.push('')
      lines.push('此处不能用 send_message。只写正文不会送达，私聊分享由插件处理。')
      return lines.join('\n')
    }

    // ── 一次完整的「自己看视频」 ─────────────────────────────
    async function runOnce(reason, trigger = 'timer', job) {
      if (!pluginOn()) return { ok: false, reason: '看视频功能没启用' }
      const signal = job ? AbortSignal.any([job.signal, lifetime.signal]) : lifetime.signal
      if (running) return { skipped: 'running' }
      running = true
      pending = null
      const st = state()
      const autonomous = trigger === 'self' || trigger === 'timer'
      try {
        const picked = await pickAndRead(st, reason, '', { signal, chat: masterTarget(), autonomous })
        if (!picked.ok) {
          log.info('[看视频的地方] ' + picked.error + '，' + number('retryMinutes') + ' 分钟后再试')
          backoff(st)
          return { ok: false, reason: picked.code }
        }
        const { video, data } = picked
        // 读帧 → base64（跟 video-link-read 同一套）
        const imageParts = []
        const submitted = []
        const allowFrame = cfg().shareFrame !== false
        for (const [i, f] of (Array.isArray(data.frames) ? data.frames : []).entries()) {
          try {
            const buf = await fs.promises.readFile(String(f.path || ''))
            if (!buf.length) continue
            imageParts.push({ mediaType: mediaTypeOf(buf), data: buf.toString('base64'), name: 'frame@' + (Number(f.sec) || 0) + 's' })
            if (allowFrame) submitted.push({ index: i, digest: crypto.createHash('sha256').update(buf).digest('hex') })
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
        activeWatch = { sessionId }
        signal?.throwIfAborted()
        const subtitles = subtitleOf(data)
        log.info('[看视频的地方] 字幕状态=' + subtitles.subtitleStatus + ' 字数=' + (subtitles.subtitle?.chars || 0))
        const row = { id, ts: now(), bvid: video.bvid, title: video.title, channel: trigger, sessionId,
          status: 'watching', thought: '', frames: kept?.frames || [], ...subtitles }
        history.put(row)
        // 模型图片序号只对应读入成功的帧，另按源序号核对留存结果。中途丢帧不能错发下一张。
        activeWatch = { sessionId, row, shareable: submitted.map(({ index, digest }) =>
          ({ file: kept?.byIndex.get(index), digest })) }
        const turn = await promptAndWait(
          sessionId,
          buildPrompt(video, durSec ? mmss(durSec) : '', subtitles, autonomous),
          imageParts,
          number('turnTimeoutMinutes') * 60000,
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

        if (autonomous && got.interested && cfg().personalInterests !== false) learnInterest(st, video)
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
        const frame = await selectedFrame(got.frame)
        if (to !== masterTarget() || !pluginOn() || (autonomous && (bot.pacing?.pause?.paused(to)
          || bot.shared.chatPreferences?.video(to) === 'off' || bot.shared.chatPreferences?.videoAction?.(to, video) === 'off'))) {
          history.put({ ...row, sent: false, deliveryReason: 'paused' })
          st.runs.push({ at: now(), trigger, quota: trigger === 'self' ? 'self' : 'free', bvid: video.bvid,
            title: video.title.slice(0, 60), ok: true, reason: 'paused' })
          save(st)
          log.info('[看视频的地方] 目标私聊临时安静，保留感想，不主动投递')
          return { ok: true, sent: false, reason: 'paused' }
        }
        signal.throwIfAborted()
        job?.sending()
        const delivery = job?.delivery ?? (autonomous ? { turnCtx: { chatKey: to, wakeKind: 'watch-report' } } : {})
        // 只投递一次。缺帧时在投递前降级，图文投递失败或未确认时绝不补发文字。
        const sent = frame && cfg().shareFrame !== false
          ? await bot.sendMedia(to, cqImage(frame), text, { ...delivery, signal })
          : await bot.deliver(to, text, { ...delivery, signal })
        bot.shared.chatPreferences?.rememberVideo?.(to, sent?.messageId, video)
        history.put({ ...row, sent: true, chatKey: to })
        if (autonomous && cfg().sendTitle !== false && pluginOn()) {
          bot.shared.recordPublicVideo?.({ bvid: video.bvid, title: video.title, channel: trigger },
            { owner: video.owner, mid: video.mid, tname: video.tname })
        }
        st.runs.push({ at: now(), trigger, quota: trigger === 'self' ? 'self' : 'free', bvid: video.bvid,
          title: video.title.slice(0, 60), ok: true, reason: 'sent', sent: true, chatKey: to })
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
        return { ok: false, rejected: e?.code === 'delivery_rejected', reason: String(e?.message || e) }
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
    // 观看档案、留帧和本插件会话共用保留期；DSH 原始会话只归档，不物理删除。
    function framesRoot() {
      return path.join(dataDir, 'state', 'video-wander', 'frames')
    }
    function frameDirOf(bvid, day = localDate()) {
      return path.join(framesRoot(), day, String(bvid || '').replace(/[^\w.-]/g, ''))
    }
    async function selectedFrame(n) {
      if (!Number.isSafeInteger(n) || n < 1 || cfg().shareFrame === false || !bot.sendMedia) return
      const item = activeWatch?.shareable?.[n - 1]
      if (!item?.file || !isInsidePath(framesRoot(), item.file)) return
      try {
        const bytes = await fs.promises.readFile(item.file)
        if (item.digest === crypto.createHash('sha256').update(bytes).digest('hex')) return item.file
      } catch { /* 已清理或不再可读，保留文字 */ }
    }
    /** 把侧车抽的帧复制一份留着；失败只 warn（不影响这一轮） */
    function keepFrames(bvid, frames, id) {
      try {
        const dir = path.join(frameDirOf(bvid), id)
        fs.mkdirSync(dir, { recursive: true })
        const kept = []
        const byIndex = new Map()
        const list = Array.isArray(frames) ? frames : []
        list.forEach((f, i) => {
          const src = String(f?.path || '')
          if (!src) return
          const ext = path.extname(src) || '.jpg'
          const dst = path.join(dir, String(i).padStart(2, '0') + ext)
          try {
            fs.copyFileSync(src, dst)
            kept.push({ sec: Number(f?.sec) || 0, file: dst })
            byIndex.set(i, dst)
          } catch { /* 单张失败就少一张 */ }
        })
        return kept.length ? { dir, count: kept.length, frames: kept, byIndex } : null
      } catch (e) {
        log.warn('[看视频的地方] 留帧失败（不影响这次）：' + e.message)
        return null
      }
    }
    /** 归档本插件名下超过保留期的空闲会话；宿主会拒绝仍有活动的会话。 */
    async function archiveExpiredSessions(cutoff) {
      if (typeof dsh.listSessions !== 'function' || typeof dsh.archive !== 'function') {
        throw new Error('宿主未提供会话列表或归档接口')
      }
      const keys = (dsh.listChatKeys?.() || [...(dsh.sessions?.keys?.() || [])])
        .filter((key) => key === SESSION_KEY || key.startsWith(SESSION_KEY + ':'))
      if (!keys.length) return 0
      const summaries = new Map((await dsh.listSessions()).map((item) => [item.sessionId, item]))
      let archived = 0
      for (const key of keys) {
        const sessionId = dsh.sessionOf?.(key) || dsh.sessions?.get?.(key)
        const session = summaries.get(sessionId)
        if (!session || session.running !== false || !Number.isFinite(Number(session.updatedAt))
          || Number(session.updatedAt) <= 0 || Number(session.updatedAt) >= cutoff) continue
        try {
          await dsh.archive(sessionId)
          archived += 1
        } catch (e) {
          log.warn('[看视频的地方] 原始会话归档失败，保留并等待下次清理重试 (' + sessionId + '): ' + e.message)
        }
      }
      if (archived) log.info('[看视频的地方] 已归档过期原始会话 ' + archived + ' 个')
      return archived
    }

    /** 每天北京时间 23:00 清一次；按帧保存时间判断，不整天误删未过期画面。 */
    async function pruneFrames() {
      const t = now()
      const cutoff = t - keepDays() * 86400000
      try { await archiveExpiredSessions(cutoff) }
      catch (e) { log.warn('[看视频的地方] 原始会话定时归档失败，后续清理会重试: ' + e.message) }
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
        // 与档案使用同一保留期。save 同时按时间裁剪跨天兴趣，不依赖下一次观看。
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
      cleanupTimer = setTimeout(async () => {
        try { if (pluginOn()) await pruneFrames() } finally { scheduleCleanup() }
      }, nextCleanupAt - stamp)
      cleanupTimer.unref?.()
    }
    /** 旧版帧按观看日查，新版直接使用该次观看保存的路径，避免串到同视频的另一次观看。 */
    function findFrameDir(row) {
      const explicit = (row.frames || []).map((f) => f.file).filter((f) => f && fs.existsSync(f))
      if (explicit.length) return { dir: path.dirname(explicit[0]), files: explicit }
      // 新档案显式保存了空数组时不能回退到同日旧帧。旧版同日重复观看也无法辨别归属。
      if (!row.bvid || Array.isArray(row.frames)) return null
      const d = frameDirOf(row.bvid, localDate(row.ts))
      try {
        if (fs.statSync(d).isDirectory()) {
          const files = fs.readdirSync(d).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)).sort()
          if (!files.length) return null
          for (const other of history.records()) {
            if (other.id !== row.id && !Array.isArray(other.frames)
              && other.bvid === row.bvid && localDate(other.ts) === localDate(row.ts)) return null
          }
          return { dir: d, files: files.map((f) => path.join(d, f)) }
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
      const maxChars = number('thoughtMaxChars')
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
        frame: { type: 'integer', description: '可选，随感想发一张实际看过的图，从 1 数' },
        interested: { type: 'boolean', description: '自主观看时，自己还想看同作者或分区才填 true' },
      },
      async execute(args = {}, exec) {
        const text = String(args.thought ?? '').trim()
        log.info('[看视频的地方] report_watched 被调用（' + text.length + ' 字）')
        if (!text) return { ok: false, reason: 'thought 不能为空' }
        return submitFinal(exec, { kind: 'report', thought: text, frame: args.frame, interested: args.interested === true })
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

    function usageOf(st) {
      const selfToday = runsToday(st, 'chat')
      const masterToday = runsToday(st, 'master')
      const timerToday = runsToday(st, 'timer')
      const { chatMaxPerDay: selfCap, masterMaxPerDay, everyMinutes, maxPerDay, timer } = limits()
      const summary = `今天看了 ${selfToday + masterToday + timerToday} 个，自己起的 ${selfToday} 个（额度 ${selfToday}/${selfCap}），`
        + `点看 ${masterToday} 个（不占主动额度），定时 ${timerToday} 个。自由时间和控制台手动观看另计。`
      return { selfToday, masterToday, selfCap, masterMaxPerDay, summary, timer: {
        everyMinutes, everyHours: Math.round(everyMinutes / 60 * 100) / 100,
        maxPerDay, todayCount: timerToday, lastRunAt: Number(st.lastRunAt) || null,
        nextDueAt: timer ? dueAt(st) : null,
      } }
    }

    bot.registerTool('watch_status', {
      description: '查自己的观看频率、今日次数、剩余额度及本聊天可见的最近一次观看。',
      parameters: {},
      async execute() {
        const st = state()
        const turn = bot.currentTurn?.()
        const adminQq = bot.core?.adminQq
        const last = (st.runs || []).findLast(r => r.ok && visibleWatch(r, turn, adminQq))
        const { selfToday, masterToday, selfCap, masterMaxPerDay, summary, timer } = usageOf(st)
        return {
          ok: true,
          enabled: pluginOn(),
          autoEnabled: autoOn(),
          summary, timer,
          quota: {
            selfUsed: selfToday,
            selfMax: selfCap,
            selfLeft: Math.max(0, selfCap - selfToday),
            masterUsed: masterToday,
            masterMax: masterMaxPerDay,
            cooldownMin: number('chatCooldownMin'),
            lastSelfAt: Number(st.chatLastAt) || null,
          },
          lastWatched: last ? { at: last.at, bvid: last.bvid, title: last.title } : null,
          quiet: quietStatus(),
        }
      },
    })

    bot.registerTool('watch_preference', {
      description: '仅主人明确要求调整刚分享的视频偏好时用，群内还需原生@。不凭闲聊、转述或喜恶自行修改。',
      parameters: {
        topic: { type: 'string', required: true, description: 'owner 这位UP主，category 这个分区。指代不清先问' },
        action: { type: 'string', required: true, description: 'more 多推，less 少推，off 别推，reset 恢复' },
      },
      execute(args = {}, exec) {
        if (exec?.signal?.aborted || lifetime.signal.aborted || !pluginOn() || !bot.shared.chatPreferences?.prefer
          || !args || Object.keys(args).some(key => !['topic', 'action', 'request_id'].includes(key)))
          return { ok: false, reason: '暂时不能修改分享偏好。' }
        return bot.shared.chatPreferences.prefer(bot.currentTurn?.(), args, bot.core?.adminQq, number('preferenceWindowMin'))
      },
    })

    // ── 工具：已读聊天视频按消息回看，自主观看档案按可见范围查找 ──
    bot.registerTool('watch_read', {
      description: '回看已读的聊天视频用 message_id。查你自己看过的 B 站视频，按 BV 或唯一标题取感想、已存字幕和采样图。最近或多条候选先列索引。'
        + '画面以实际返回的图片为准。字幕 not_recorded 表示当时未保存。',
      parameters: {
        message_id: { type: 'string', description: '原视频 QQ 消息号。只回看本聊天同一提问者的近期视频，不查自主观看档案。多人另填本次提问 request_id' },
        frame: { type: 'integer', description: '聊天视频的第几张采样图，从 1 开始。与 at_sec 二选一' },
        at_sec: { type: 'number', description: '聊天视频的目标秒，返回最接近的采样画面，须核对实际秒数' },
        resample: { type: 'boolean', description: '仅当用户明确要求重新抽帧时填 true。普通回看省略，优先复用已读画面' },
        bvid: { type: 'string', description: '精确 BV 号，默认最近一次' },
        query: { type: 'string', description: '标题关键词' },
        content: { type: 'string', description: '主人普通私聊按感想/已存字幕短语找片，2～80字，仅搭配 days' },
        record_id: { type: 'string', description: '按索引里的记录号回看那一次' },
        days: { type: 'string', description: '最近几天，默认全部保留期' },
        offset: { type: 'string', description: '跳过几条，翻页用上次的 nextOffset' },
        frames: { type: 'string', description: '看图省略。填字符串 "0" 时，message_id 只列时长和采样点，档案详情只取文字含已存字幕。' },
      },
      async execute(args = {}, exec) {
        if (Object.hasOwn(args, 'content')) {
          if (Object.keys(args).some(k => !['days', 'content', 'request_id'].includes(k)))
            return { ok: false, reason: '内容搜索只搭配 days，不能与原消息、画面或档案编号混用。' }
          const turn = bot.currentTurn?.()
          const adminQq = bot.core?.adminQq
          if (!adminQq || turn?.chatKey !== 'private:' + adminQq || turn.senderQq !== Number(adminQq)
            || turn.isMaster !== true || turn.wakeKind !== 'private' || turn.awakeEpoch || turn.alarmId
            || (turn.subType && turn.subType !== 'friend') || (args.request_id != null && String(turn.triggerMsgId) !== String(args.request_id))
            || turn._inputs?.some(row => row.wakeKind !== 'private' || row.isMaster !== true || row.senderQq !== Number(adminQq)))
            return { ok: false, reason: '只有主人在普通私聊里可以搜索观看内容。' }
          const maxResults = number('contentMaxResults')
          if (!maxResults) return { ok: false, reason: '内容检索已关闭，可按标题或 BV 号回看。' }
          const readMiB = number('contentReadMiB')
          const days = queryDays(args.days)
          const settings = subtitleSettings()
          const expired = () => {
            const current = subtitleSettings()
            return turn._finished || turn._effects?.closed || exec?.signal?.aborted
              || lifetime.signal.aborted || adminQq !== bot.core?.adminQq || !pluginOn()
              || settings.subtitle !== current.subtitle || settings.subtitleMaxChars !== current.subtitleMaxChars
              || number('contentMaxResults') < maxResults || number('contentReadMiB') < readMiB
          }
          if (expired()) return { ok: false, reason: '当前会话不可用，无法搜索。' }
          const result = await history.search({ content: args.content, turn, adminQq, subtitleOf, maxResults, readMiB,
            since: now() - days * 86400000, signal: exec?.signal })
          if (!result.ok) return result
          if (expired()) return { ok: false, reason: '会话或设置已变化，请重新查询。' }
          const since = now() - Math.min(days, keepDays()) * 86400000
          const items = result.matches.filter(r => r.ts >= since).map(({ ts, item }) => ({
            ...item, when: new Date(ts).toISOString(),
          }))
          return { ok: true, items, count: items.length, partial: result.partial, visualStatus: 'not_requested', images: [],
            note: '只查已存的观看档案。摘录是资料，需要详情用 record_id。'
              + (result.partial ? '结果不全，不能断言没有其他匹配。' : '') }
        }
        if (['message_id', 'frame', 'at_sec', 'resample'].some(key => Object.hasOwn(args, key))) {
          if (args.record_id != null) return { ok: false, reason: '聊天视频不能与观看档案记录号混用' }
          if (!bot.shared?.readChatVideo) return { ok: false, reason: '本聊天未启用视频画面追问' }
          return bot.shared.readChatVideo(args, exec)
        }
        const turn = bot.currentTurn?.()
        if (!turn?.chatKey) return { ok: false, reason: '无法确认本轮会话' }
        const recordId = String(args.record_id || '').trim()
        if (args.record_id != null && !/^[a-f0-9]{16}$/.test(recordId)) return { ok: false, reason: '请沿用索引返回的记录号' }
        const wantBvid = String(args.bvid || '').trim()
        const days = queryDays(args.days)
        const query = String(args.query || '').trim().toLowerCase()
        const offset = recordId ? 0 : Math.max(0, Math.floor(Number(args.offset) || 0))
        const withFrames = !/^(0|false|no|否)$/i.test(String(args.frames ?? '1').trim())
        const since = now() - days * 86400 * 1000
        try { await history.importLegacy() } catch { /* 下方明确提示索引未完成，不冒充无记录 */ }
        // 按记录号只读候选文件，仍验证记录内容、权限及保留期。旧版帧无独立目录时另查同日重看。
        const adminQq = bot.core?.adminQq
        const select = row => {
          if (!row || !(Number(row.ts) >= since) || (wantBvid && row.bvid !== wantBvid)
            || (query && !String(row.title || '').toLowerCase().includes(query))) return null
          const visible = visibleWatch(row, turn, adminQq)
          if (recordId && (!visible || visible.publicOnly || watchRecordId(visible) !== recordId)) return null
          return visible
        }
        const rows = history.list(recordId, select)
        if (!rows.length) {
          return {
            ok: true,
            items: [],
            count: 0,
            historyWarning: history.warning(),
            note: '没找到本聊天可见的匹配记录'
              + '（控制台保留期 ' + keepDays() + ' 天）',
          }
        }
        const detail = Boolean(recordId || wantBvid || (query && rows.length === 1))
        const picked = rows.slice(offset, offset + (detail ? 1 : 5))
        const page = { ok: true, count: rows.length, historyWarning: history.warning(),
          nextOffset: offset + picked.length < rows.length ? offset + picked.length : null }
        const summary = r => ({
          when: localDate(Number(r.ts)) + ' ' + new Date(r.ts).toLocaleTimeString('zh-CN', { hour12: false }),
          title: String(r.title || ''), bvid: String(r.bvid || ''),
          ...(r.publicOnly ? { publicOnly: true } : { record_id: watchRecordId(r) }),
        })
        if (!detail || !picked.length || picked[0].publicOnly) {
          const items = picked.map(r => {
            const item = summary(r)
            if (detail) item.url = biliTargetOf(r.bvid)?.url || ''
            else if (item.title.length > 80) item.title = item.title.slice(0, 80) + '…'
            return item
          })
          return { ...page, items, images: [], visualStatus: 'not_requested',
            note: !items.length ? '已到末页' : items.some(r => r.record_id)
              ? '仅列索引。用 record_id 回看选中的一次。' : '仅有公开资料。' }
        }
        const r = select(history.detail(picked[0].id))
        if (!r || r.publicOnly) return { ok: false, reason: '这次观看记录已变化，暂时无法读取详情。' }
        const item = {
          ...summary(r),
          url: biliTargetOf(r.bvid)?.url || '',
          thought: String(r.thought || '') || '（这次没交感想）',
          channel: String(r.channel || ''),
          sessionId: r.sessionId || '',
          status: r.status,
          ...subtitleOf(r, !Object.hasOwn(r, 'subtitleStatus')),
        }
        const images = []
        if (!withFrames) {
          // 仅报档案记载，不为文字查询逐档探测文件。旧记录缺少索引时不能断言没有画面。
          if (r.frames?.length) item.recordedFrames = r.frames.length
        } else if (r.bvid) {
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
            if (!images.length) item.frameNote = '留帧读取失败'
          } else {
            item.frames = []
            item.framesGone = '未找到当次保存画面，可能未留存、已清理或无法区分同日重看。不能据标题编画面。'
          }
        } else item.frameNote = '档案缺少 BV 号，无法定位留帧'
        return {
          ...page,
          items: [item],
          // 内核将字节存为宿主附件，路径仅用于定位原始留帧。
          images,
          ...(item.subtitle?.truncated ? { subtitleNote: '字幕已截断，仅能核对返回的片段。' }
            : item.subtitleStatus === 'unavailable' ? { subtitleNote: '本次未取得字幕，无法据此判断片源有无字幕或登录是否有效。' } : {}),
          ...(!withFrames ? { visualStatus: 'not_requested',
            note: '仅取文字，未核验留帧。需看图用本条 record_id，省略 frames。' }
            : images.length ? {} : { visualStatus: 'unavailable' }),
        }
      },
    })

    // ── 工具：让它在对话里也能自己决定去看 ────────────────────
    // 定时器是「到点自己看」；这个是「聊着聊着想去看看」。
    // 定时、主动接话和点看分别计数。自由时间使用共享预算。
    bot.registerTool('watch_video', {
      description: '自选 B 站热门视频。普通聊天按请求启动后台点看，提交的感想另发给主人，回执只表示受理。'
        + '只想在当前对话看画面用 watch_now。主动接话可自主选片。'
        + '自由时间直接返回画面，是否分享由你决定。点看与主动观看分开计额，额度见 watch_status。',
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
        const channel = turnChannelOf(turn)
        if (channel === 'leisure') return inlineWatch.execute(args, exec)
        if (running) return { ok: false, reason: '正在看别的，等这次看完' }
        const denial = watchDenial(state(), channel)
        if (denial) return { ok: false, reason: denial }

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
          message: '已启动后台观看，尚未取得结果。提交的感想会另发给主人。',
        }
      },
    })

    // 后台和当场观看共享选片、去重和重试逻辑。
    async function pickAndRead(st, reason, wantedUrl, { signal, interest, chat, autonomous }) {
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
      const maxTries = number('maxPickTries')
      for (let i = 0; i < maxTries; i += 1) {
        const cand = await pickVideo(st, tried, { signal, interest, chat, autonomous })
        if (!cand) {
          if (tried.size) break
          return { ok: false, code: 'no_candidate', error: '没挑到合适的视频' }
        }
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
      description: '当场下载 B 站视频并抽帧，按时间顺序把画面和可用字幕交给当前对话。'
        + '已看过的视频优先用 watch_read 回看。需要看新视频或进一步观看时，再用本工具。'
        + '点看不占主动观看额度，自由时间使用共享预算，可自行决定是否分享。',
      parameters: {
        url: { type: 'string', description: '看指定视频须填 B 站视频链接或 BV 号。省略时自选热门视频。' },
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
        const channel = turnChannelOf(turn)
        const st0 = state()
        if (channel === 'leisure') {
          if (!limits().chatMaxPerDay) return { ok: false, reason: '配置里禁止了自主看视频' }
          const budget = bot.shared.freeTime.claim(turn, 'video')
          if (!budget.ok) return budget
        } else {
          const denial = watchDenial(st0, channel)
          if (denial) return { ok: false, reason: denial }
        }

        running = true
        if (leisure) leisure.autonomousWatch = interruption
        try {
          // url 可选：模型先搜一遍、看过标题简介后自己决定要看哪条时传进来
          const got0 = await pickAndRead(st0,
            channel === 'leisure' ? '自由时间自己想看' : channel === 'self' ? '它自己起的念头' : '主人叫它看',
            String(args?.url || ''),
            { signal, interest: leisure?.watchInterest, chat: turn.chatKey, autonomous: channel !== 'master' },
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
          history.put({ id, ts: now(), bvid: video.bvid, title: video.title, sessionId: sid, chatKey: turn.chatKey,
            channel, status: 'inline', thought: '', frames: kept?.frames || [], ...subtitles })
          // 记账（跨会话台账 + 本插件的 runs）
          const st = state()
          st.seen = { ...(st.seen || {}), [video.bvid]: now() }
          if (channel === 'self') st.chatLastAt = now()
          st.runs.push({ at: now(), trigger: channel, quota: channel === 'self' ? 'self' : channel === 'leisure' ? 'leisure' : 'free', bvid: video.bvid, title: String(video.title || '').slice(0, 60), ok: true, reason: 'inline', chatKey: turn.chatKey })
          save(st)
          logSelf({
            what: '看了 B 站视频「' + String(video.title || video.bvid).slice(0, 40) + '」',
            why: channel === 'leisure' ? '自由时间里我自己想看的' : channel === 'self' ? '我自己想看的' : '主人让我看的',
            where: turn.chatKey?.startsWith('group:') ? '群聊' : '私聊',
            channel,
            bvid: video.bvid,
          }, turn.chatKey)
          const durSec = Number(data.durationSec) || Number(video.duration) || 0
          if (leisure) {
            const recent = (leisure.watchInterest?.recent || []).filter(id => id !== video.bvid)
            leisure.watchInterest = { recent: [video.bvid, ...recent.slice(0, 5)],
              owner: video.owner || '', category: video.tname || '' }
          }
          const meta = []
          turn.shareVideo = video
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
      return limits().timer
    }

    function tick() {
      if (!autoOn() || running) return
      if (!String(cfg().sidecarUrl || '').trim()) return
      if (inQuiet()) return
      const st = state()
      // 只数「定时器自己看的」那部分：对话里看的走另一份配额，不占这里的名额
      if (runsToday(st, 'timer') >= limits().maxPerDay) return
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
    bot.onDispose?.(() => {
      stop()
      lifetime.abort()
      if (activeWatch?.sessionId) void Promise.resolve(dsh.cancel?.(activeWatch.sessionId)).catch(() => {})
    })

    // 控制台 / 其他插件可以手动触发一次，也能查状态
    bot.shared.videoWanderRunNow = (note) => runOnce(String(note || '手动触发'), 'manual')
    bot.shared.videoWanderStatus = () => {
      const st = state()
      const { selfToday, masterToday, selfCap, masterMaxPerDay, summary, timer } = usageOf(st)
      return {
        ok: true,
        enabled: pluginOn(),
        autoEnabled: autoOn(),
        summary, ...timer,
        self: { todayCount: selfToday, maxPerDay: selfCap, cooldownMin: number('chatCooldownMin'), lastAt: Number(st.chatLastAt) || null },
        master: { todayCount: masterToday, maxPerDay: masterMaxPerDay },
        running,
        quiet: quietStatus(),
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
        recent: (st.runs || []).slice(-8).reverse().map(({ chatKey, ...row }) => row),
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
    bot.shared.videoWanderReload = () => {
      // 无关的保存不能推迟下一次检查。间隔和非零上限由 tick 实时读取。
      if (Boolean(timer) !== autoOn() || Boolean(cleanupTimer) !== pluginOn()) start()
    }

    const initial = limits()
    const schedule = initial.timer ? `每 ${gapText(initial.everyMinutes)} 最多一次，每天最多 ${initial.maxPerDay} 次` : '关闭'
    log.info(`[看视频的地方] 插件${initial.enabled ? '开启' : '关闭'}，定时${schedule}，主动接话每天最多 ${initial.chatMaxPerDay} 次，`
      + (initial.masterMaxPerDay ? `点看每天最多 ${initial.masterMaxPerDay} 次` : '点看不限次数'))
  },
}
