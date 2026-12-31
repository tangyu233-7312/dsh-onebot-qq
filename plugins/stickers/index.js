/**
 * stickers — 表情包子插件（id: 'stickers'，order: 80）
 *
 * 存储核心在 `./shelf.js`（自己写的：索引读写 / 哈希去重 / 大小闸 / 挑图 / 清单），
 * 本文件只做三件事：① QQ 入站采集；② GIF 按魔数过滤；③ 提醒/工具/失败降级。
 * （2026-10-26 起不再随包携带第三方 vendor；打标/黑名单/画面描述这些用不上的能力一并删了。）
 *
 * 四条纪律（旧代码注释与事故记录，别改）：
 *  ① **判据只看协议字段**：`emoji_id` 有值 或 `sub_type != 0`；**绝不看 summary 字符串** ——
 *     实测有真人照片/截图带 `[文件名]` 式 summary，靠字符串猜会把照片灌进表情库（手册 §21.1）。
 *  ② **单写者**：index.json 只由本插件**进程内这一条串行队列**写（采集/打标/删条目/记使用全排队）。
 *     旧实现靠"人工冻结采集 → 注入 → 再恢复"才没打架（§21.8 双实例实测整份覆盖、日志无痕）——
 *     这次从结构上根治：本文件不存在第二条写索引的路，外部脚本也不该再写它。
 *  ③ **挑不到就明说，不硬塞**：点名 `#N` 没找到 → 如实返回"没合适的"；关键词没命中才随便给一张。
 *  ④ **自我降级**：库初始化失败 / 取图失败 / 库满 → 只记日志，聊天一个字都不能受影响。
 */
import { REPLY_DEFAULTS } from '../../kernel/pacing-defaults.js'
import fs from 'node:fs'
import path from 'node:path'
import { cqImage } from '../../platform/cq-file.js'
// 提示句式在控制台「提示词」页可改：模板一行一个句式，这里随机挑一行
import { pickVariant } from '../../kernel/prompt-texts.js'
import { createShelf, readIndex } from './shelf.js'
import { reserveSticker, stickerCandidate, stickerExists } from './rotation.js'
import { createOriginals } from './originals.js'
import { reservedOriginal } from '../file-transfer/sources.js'

/** 是不是 GIF（GIF87a / GIF89a）。**按内容魔数判，不看扩展名** —— 扩展名改成 .jpg 也拦得住。 */
function isGif(buf) {
  if (!buf || buf.length < 6) return false
  const head = buf.subarray(0, 6).toString('latin1')
  return head === 'GIF87a' || head === 'GIF89a'
}

/**
 * 「这一段是不是一张表情」的**唯一判据**（采集与提示共用）。
 * 判据 = **协议字段**：`emoji_id` 有值 / `sub_type` 非 0（QQ 实测 1=动画表情、7/11=收藏表情类）。
 * 早先的实现只认 `sub_type === '1'`（字符串），7/11 会被静默滤掉 —— 所以判据按数值判。
 * **不看 summary 字符串**：真人照片/截图也带 `[文件名]` 式 summary，靠字符串猜会把照片灌进库。
 */
function isStickerSeg(seg) {
  const d = (seg && seg.data) || seg || {}
  if (d.emoji_id != null && String(d.emoji_id) !== '') return true
  const st = Number(d.sub_type ?? 0)
  return Number.isFinite(st) && st !== 0
}


/**
 * 串行队列 = **单写者**。index.json 整个库只有一份索引 → 队列必须**进程内唯一**
 * （放 ChatState.get(chatKey) 里会变成每群一条 → 又是并发写）。前一个失败不挡后一个。
 */
class AsyncQueue {
  #tail = Promise.resolve()
  push(fn) {
    const run = this.#tail.then(() => fn())
    this.#tail = run.catch(() => {})
    return run
  }
}


/** 元标签：描述的是"图源/场合大类"，不是情绪，拿它点名只会永远发同一张 → 不许用来匹配提示。 */
const META_TAGS = new Set(['群聊', '表情包', '二次元', '搞笑', '可爱', '梗图', '网络', '日常', '图片', '动画表情'])
const sending = { section: '发送与轮换', parentKey: 'stickers.enabled' }
const collection = { section: '图库与采集', parentKey: ['stickers.enabled', 'stickers.collect'] }
const reminders = ['stickers.enabled', 'pacing.reply.style.stickerEnabled']
const groupOffers = { section: '群聊提醒', parentKey: reminders }
const privateOffers = { section: '私聊提醒', parentKey: reminders }
const interval = { type: 'int', default: 20, min: 0, max: 3600, step: 1, unit: '秒',
  hint: '在同一聊天中，两次表情包建议至少相隔多久。0 不限制间隔。' }

export default {
  id: 'stickers',
  title: '表情包',
  order: 80,

  configSchema: {
    enabled: { type: 'bool', default: true, section: '发送与轮换', label: '表情包总开关',
      hint: '关闭后不发 QQ 原生小表情和图库图片，也不采集。仍能看懂对方发来的表情。' },
    nativeFaces: { type: 'bool', default: true, ...sending, label: '允许发送 QQ 原生小表情',
      hint: '每条消息可以带一个小表情，也可单发。无需图片库，遵循本群的表情包发送许可。' },
    groupReactions: { type: 'bool', default: true, ...sending, label: '在群消息上贴表情回应',
      hint: '仅可贴在本轮已读的群友消息上。群友给机器人消息贴回应时，下次交谈才带上反馈，不单独唤醒。遵守本群表情包权限。' },
    reactionCooldownSec: { type: 'int', default: 60, min: 10, max: 600, step: 1, unit: '秒',
      section: '发送与轮换', parentKey: ['stickers.enabled', 'stickers.groupReactions'], label: '同群贴回应间隔',
      hint: '普通群聊与主动接话每轮一次，自由时间每批一次。协议返回不确定也会冷却，不自动补发。' },
    maxPerTurn: { type: 'int', default: 1, min: 1, max: 5, step: 1, ...sending, label: '每轮最多发几张图片表情包',
      hint: '只限制普通回话中的图库图片。自由时间图片表情包、原生表情和贴回应共用额度。' },
    favoriteIds: { type: 'str', default: '', ...sending, label: '常用表情包编号',
      hint: '如 3,12,18，最多 10 个。相同轮换顺序下有双倍随机权重，不影响按标签或编号指定图片。' },

    privateOfferPercent: { type: 'int', default: 35, min: 0, max: 100, step: 1, unit: '%', ...privateOffers, label: '私聊表情包提醒概率',
      hint: '普通私聊符合条件后，按此概率建议模型发图。0 关闭私聊提醒，仍可自主挑图。' },
    privateContextualOffers: { type: 'bool', default: true, ...privateOffers, label: '私聊仅在有语境时提醒',
      hint: '消息匹配具体标签或对方发来图片表情包时才有机会提醒。关闭后可随机提醒，私聊不会在发文字后催发图。' },
    privateOfferCooldownMs: { ...interval, ...privateOffers, label: '私聊提醒间隔' },

    // 旧实例可从此项读取，面板上群聊概率由 pacing.reply.style.stickerProbability 提供。
    offerPercent: { type: 'int', default: Math.round(REPLY_DEFAULTS.style.stickerProbability * 100), min: 0, max: 100, step: 1,
      unit: '%', ...groupOffers, label: '群聊表情包提醒概率' },
    contextualOffers: { type: 'bool', default: true, ...groupOffers, label: '群聊仅在匹配标签时提醒',
      hint: '开启时只提示与聊天内容匹配的标签。关闭后可以随机提醒，并在发信回执中有限提示。' },
    offerCooldownMs: { ...interval, ...groupOffers, label: '群聊提醒间隔' },

    collect: { type: 'bool', default: false, section: '图库与采集', parentKey: 'stickers.enabled', label: '收表情（会写索引）',
      hint: '默认只读图库。开启后采集新图、记录使用次数、清理失效索引。运行期间不要直接改 index.json。' },
    dir: { type: 'str', default: 'qq-stickers', section: '图库与采集', label: '库目录', restartRequired: true,
      hint: '相对路径以数据目录为准。修改后重启生效，图片和索引不会自动迁移。' },
    max: { type: 'int', default: 200, min: 10, max: 2000, step: 10, ...collection, label: '库上限（张）',
      hint: '达到上限后暂停收新图，调低上限不会删除已有图片。' },
    skipGif: { type: 'bool', default: true, ...collection, label: '跳过 GIF',
      hint: '只影响新图采集。按文件内容识别 GIF，即使文件名是 JPG 也能跳过。' },
    collectGroupsOnly: { type: 'bool', default: true, ...collection, label: '只在群里收',
      hint: '关闭后也会收集私聊图片表情包。图库为各聊天共享。' },
    originals: { type: 'bool', default: false, section: '原创表情包', parentKey: 'stickers.enabled', label: '启用原创专属表情包',
      hint: '只收新发到原聊天的纯文生图副本，逐张预览批准后才可在原聊天按标签或编号使用。独立于共享图库，关闭停止收图和使用，保留已有副本。' },
  },

  setup(bot) {
    const cfg = bot.cfg || {}
    const log = bot.log
    const dir = String(cfg.dir || '').trim() || path.join(String(bot.core?.dataDir || '.'), 'qq-stickers')
    // 两个旧键都以秒存储，仅在此处折算一次。
    const cooldownMs = group => Math.max(0, Number(group ? cfg.offerCooldownMs : cfg.privateOfferCooldownMs) || 0) * 1000
    const maxPerTurn = () => Math.max(1, Number(cfg.maxPerTurn) || 1)
    // 「收表情（会写索引）」：默认关 → 库只读。关着时**任何**写索引的路径都不跑
    //（采集 / 打标 / 清理手删条目 / 挑图时记 uses），只保留读：挑图、清单、统计。
    const collectOn = () => cfg.enabled !== false && cfg.collect === true
    const originals = createOriginals(bot, cfg, dir)
    bot.shared.captureStickerOriginal = originals.capture
    bot.shared.manageStickerOriginals = originals.manage
    function withOriginals(items, key, turn) {
      return cfg.originals === true ? items.concat(originals.available(key, turn)) : items
    }

    // 单写者队列。挂到 bot.state 上只是让内核/自检能看见并 await 它；队列本身进程内唯一。
    const queue = new AsyncQueue()
    if (bot.state && typeof bot.state === 'object') bot.state.stickersQueue = queue

    let prunedAt = 0
    const offerAt = new WeakMap() // 随聊天状态释放，只记录时间。
    const counters = () => ({ opportunities: 0, offered: 0, selected: 0, sent: 0 })
    const usage = { group: counters(), private: counters() }
    const counts = key => key.startsWith('group:') ? usage.group : usage.private
    bot.shared.canSendFace = target => cfg.enabled !== false && cfg.nativeFaces !== false
      && bot.allowedInGroup?.(target, 'sticker') !== false

    // 存储核心（自己的实现，见 ./shelf.js）。单写者 = 本插件那条串行队列。
    const shelf = createShelf({
      dir,
      get maxItems() { return cfg.max },
      maxBytes: 2 * 1024 * 1024, // 单张 ≤2MB（表情常见 1~2MB）
      minBytes: 1024, // 挡掉 icon 那种几十字节的垃圾
      log: (...a) => log.info('[表情] ' + a.join(' ')),
    })

    /**
     * 取图字节：① 段里的 file 是现成本地文件就直接读；② 原始 url 直链兜底。
     * 旧实现第二级是 `onebot.get_file` 溯源（老引用图只有 file 哈希名）；新适配器没暴露 getFile
     * （契约只有 groupHistory/memberInfo/recall/fetchAvatar）→ 老图收不到。passive-tap 本来就只收
     * 当轮新消息（url 新鲜），不为这点在适配器上开洞；失败就跳过这一张。
     */
    async function fetchBytes(file, url) {
      const tried = []
      const local = String(file || '')
      if (local && fs.existsSync(local)) {
        if (reservedOriginal(local, bot.core?.dataDir)) return null
        try { if (fs.statSync(local).isFile()) return fs.readFileSync(local) } catch (e) { tried.push(`本地读取失败 ${e.message}`) }
      }
      if (local && !/^https?:\/\//.test(local) && typeof bot.onebot?.getFile === 'function') {
        try {
          const info = await bot.onebot.getFile(local)
          if (info?.file && fs.existsSync(info.file) && fs.statSync(info.file).isFile())
            return reservedOriginal(info.file, bot.core?.dataDir) ? null : fs.readFileSync(info.file)
          if (info?.url && /^https?:\/\//.test(info.url)) {
            const r = await fetch(info.url, { signal: AbortSignal.timeout(15000) })
            if (r.ok) return Buffer.from(await r.arrayBuffer())
            tried.push(`溯源直链 HTTP ${r.status}`)
          }
        } catch (e) { tried.push(`get_file ${e.message}`) }
      }
      const link = /^https?:\/\//.test(String(url || '')) ? url : (/^https?:\/\//.test(local) ? local : '')
      if (link) {
        const res = await fetch(link, { signal: AbortSignal.timeout(15000) })
        if (res.ok) return Buffer.from(await res.arrayBuffer())
        tried.push(`直链 HTTP ${res.status}`)
      }
      throw new Error(tried.join(' / ') || '没有可用的图片来源')
    }

    /** 采集一批表情段（已在队列里跑）。 */
    async function harvest(segs, isGroup) {
      const permitted = () => collectOn() && (isGroup || cfg.collectGroupsOnly === false)
      if (!permitted()) return
      let gifSkipped = 0 // 我们自己挡掉的 gif（shelf 只回总数，扣掉它免得"有表情没入库"重复报一遍）
      const r = await shelf.harvest(segs, async (seg) => {
        if (!permitted()) return null
        const d = (seg && seg.data) || {}
        const bytes = await fetchBytes(d.file, d.url)
        if (!permitted()) return null
        // 返回 null = 按「跳过」计数（不写索引、不报警告、不算错）
        if (cfg.skipGif !== false && isGif(bytes)) { log.debug('[表情] 跳过 gif（设置了不收动图）'); gifSkipped++; return null }
        return bytes
      })
      if (!r.added && !r.seen) {
        // 静默丢弃路径要留声（旧实现踩过：sub_type 7/11 被滤掉、日志一个字都没有）
        const other = r.skipped - gifSkipped
        if (other > 0) log.debug(`[表情] 有表情但没入库：跳过 ${other} 张（取字节失败 / 超出 1KB~2MB 闸 / 格式不认识）`)
        return
      }
      log.info(`[表情] 入库 +${r.added}（已有 ${r.seen}，跳过 ${r.skipped}）`)
    }

    /**
     * 清理「文件被手删」的条目（节流 60s）。索引不查文件是否存在，
     * 留着条目就可能挑中一个磁盘上已经没有的路径 → 挑图会报"没合适的"。
     */
    function pruneLocked() {
      if (!collectOn()) return // 清理=删条目+写索引，只读模式下跳过（条目先留着，不影响挑图）
      const now = Date.now()
      if (now - prunedAt < 60000) return
      prunedAt = now
      const gone = shelf.pruneMissing()
      if (gone) log.info(`[表情] 已清理 ${gone} 条文件缺失的索引`)
    }

    /** 控制台「表情包」页顶部那行实时概况（数量随时变 → 由这里现算，不写进 schema 静态文字）。 */
    bot.shared.stickerStats = () => {
      // 数量必须和磁盘对得上：只算文件真实存在的条目（手删图片后控制台立刻少一张）
      const all = readIndex(dir).items.filter(stickerCandidate)
      const items = shelf.usableItems(all)
      const dead = new Set(all.map(item => item.id)).size - items.length
      const tagged = items.filter((i) => i.tagged)
      const tags = new Set()
      for (const it of tagged) for (const t of (Array.isArray(it.tags) ? it.tags : [])) tags.add(String(t || '').trim())
      tags.delete('')
      return {
        ok: true,
        dir,
        count: items.length,
        tagged: tagged.length,
        tags: tags.size,
        usage: { group: { ...usage.group }, private: { ...usage.private } },
        dead, // 索引里有、磁盘上已没了的条目数（只读模式不会自动清）
        collect: collectOn(),
        max: Math.max(1, Number(cfg.max) || 200),
      }
    }

    /** 从上下文里找一个能对上的表情标签（给"主动想起"的提示用；找不到返回 ''） */
    function matchContextTag(ev, items) {
      // 只拿**真实聊天内容**匹配：先剥掉内核注入的脚手架行（`[群聊上文]`、`[群历史: …]`）。
      // 不剥的话「[群聊上文]」里的「群聊」会命中库里带「群聊」标签的那张，
      // 于是每轮提示都是同一个词、永远发同一张图（2026-10-26 实测 58/64 次点名「群聊」）。
      const strip = (t) => String(t || '').replace(/^\s*\[(?:群聊上文|群历史)[^\]]*\]\s*$/gm, '')
      let ctx = strip(ev?.text)
      if (ev?.historyBlock) ctx += '\n' + strip(ev.historyBlock)
      if (!ctx.trim()) return ''
      const hit = new Set()
      for (const it of items) {
        if (!stickerCandidate(it)) continue
        for (const t of (Array.isArray(it.tags) ? it.tags : [])) {
          const w = String(t || '').trim()
          if (w.length < 2 || w.length > 24 || META_TAGS.has(w) || /[\p{Cc}\[\]"{}\\]/u.test(w)) continue
          if (!hit.has(w) && ctx.includes(w) && stickerExists(dir, it)) hit.add(w)
        }
      }
      if (!hit.size) return ''
      // 取**最长**的那个（更具体：「阴阳怪气」优于「好用」），同长度取字典序靠前的，结果稳定
      return [...hit].sort((a, b) => b.length - a.length || a.localeCompare(b))[0]
    }

    async function pick(target, query, turn) {
      if (cfg.enabled === false) return { ok: false, reason: '表情库没开' }
      return queue.push(async () => {
        try {
          pruneLocked()
          const favorites = new Set(String(cfg.favoriteIds || '').split(/[，,\s]+/).map(x => x.replace(/^#/, ''))
            .map(Number).filter(x => Number.isSafeInteger(x) && x > 0).slice(0, 10))
          return reserveSticker(bot.state.get(target), dir, withOriginals(readIndex(dir).items, target, turn), query, favorites)
        } catch (e) {
          log.warn(`[表情] 挑图失败: ${e.message}`)
          return { ok: false, reason: '挑图出错' }
        }
      })
    }

    // ── 入口 ①：旁路采集（fire-and-forget，任何异常只记日志） ──────────────────
    bot.on('passive-tap', (ev) => {
      if (!collectOn()) return // 收表情开关关着 = 库只读：不采集、不写索引（控制台「表情包 → 收表情」）
      if (cfg.collectGroupsOnly !== false && !ev.isGroup) return
      // 直接从**原始段**读协议字段：这条判据是我们自己钉的，不借道适配器算好的 ev.images[].isSticker（防它改宽）
      const segs = (ev.rawSegments || []).filter((s) => s && s.type === 'image' && isStickerSeg(s))
      if (!segs.length) return
      const isGroup = ev.isGroup
      queue.push(() => harvest(segs, isGroup)).catch((e) => log.warn(`[表情] 采集失败（不影响聊天）: ${e.message}`))
    })

    // ── 入口 ②：主动想起（内核管概率、模型管语境、本插件管挑图） ───────────────
    // 命中只往 hint 加一行短标记；发不发、发什么由模型定 —— 内核不懂语境，绝不替它直发。
    // 按聊天独立冷却，合批只提醒一次。私聊无回执催发，不改变普通文字的提前收尾资格。
    bot.on('before-turn', (ev) => {
      if (cfg.enabled === false || !ev.wake || bot.allowedInGroup?.(ev.chatKey, 'sticker') === false) return
      const batch = ev._scratch.contextBatch
      if (['welcome', 'alarm'].includes(ev.wake.kind) || batch?.stickerChecked) return
      if (!ev.isGroup && (ev.wake.kind !== 'private' || ev._scratch.awakeDelta || (ev.subType && ev.subType !== 'friend'))) return
      const pct = Number(ev.isGroup ? cfg.offerPercent : cfg.privateOfferPercent) || 0
      if (!(pct > 0)) return
      const now = Date.now()
      const cd = cooldownMs(ev.isGroup)
      const state = bot.state.get(ev.chatKey)
      if (cd > 0 && now - (offerAt.get(state) ?? -Infinity) < cd) return
      const items = readIndex(dir).items
      const tag = matchContextTag(ev, withOriginals(items, ev.chatKey, ev))
      const needsTag = ev.isGroup ? cfg.contextualOffers !== false : cfg.privateContextualOffers !== false
      if (needsTag && !tag && (ev.isGroup || !ev.rawSegments?.some(s => s?.type === 'image' && isStickerSeg(s)))) return
      if (!tag && !items.some(item => stickerExists(dir, item))) return
      // 同一批只给一次机会，避免连发放大概率或清空模板后重复尝试。
      if (batch) batch.stickerChecked = true
      const count = counts(ev.chatKey)
      count.opportunities++
      if (Math.random() * 100 >= pct) return
      const offer = tag
        ? pickVariant(bot.prompt('stickers.offerTagged'), { tag })
        : pickVariant(bot.prompt('stickers.offerAny'))
      if (!offer) return
      offerAt.set(state, now)
      if (ev.isGroup && cfg.contextualOffers === false) {
        const base = batch?.events?.at(-1) || ev
        ;(base._scratch.turnExtras ??= {}).stickerOffer = { tag, remind: true }
      }
      ev.hint.push(offer)
      count.offered++
    }, { order: 190 })

    // ── 入口 ③：工具 send_sticker（一轮最多 maxPerTurn 张；target 取当前 TurnContext，不信模型传） ──
    /**
     * 发一张表情包（本插件唯一的发送实现）：工具 send_sticker 与内核 send_message 的 sticker 参数都走这里。
     * target 只认会话键；每轮上限 / 主动接话条数上限都在这里判，避免两套计数。
     */
    const pendingTurns = new WeakMap()
    async function sendStickerTo(target, query = '', turnCtx = null, signal) {
      if (cfg.enabled === false) return { ok: false, reason: '表情包功能未启用' }
      if (bot.allowedInGroup?.(target, 'sticker') === false) return { ok: false, blocked: true, reason: '本群已关闭表情包发送' }
      if (!/^(group|private):\d{1,12}$/.test(String(target || ''))) return { ok: false, reason: `target 格式不对: ${target}` }
      const turn = turnCtx || bot.currentTurn(target)
      const free = bot.shared?.freeTime?.active(turn) === true
      if (signal?.aborted || turn?._finished || (turn?.awakeEpoch && !free)) return { ok: false, cancelled: true, reason: '本次表情发送已取消' }
      const cap = maxPerTurn()
      const pending = pendingTurns.get(turn) || 0
      if (!free && (turn?.stickersSent || 0) + pending >= cap) return { ok: false, reason: `本轮表情名额已用完（每轮上限 ${cap}）` }
      if (turn && !free) pendingTurns.set(turn, pending + 1)
      let hit, sent = false
      try {
        counts(target).selected++
        hit = await pick(target, query, turn)
        if (!hit.ok) return hit
        if (!hit.originalRevision && reservedOriginal(hit.path, bot.core?.dataDir)) return { ok: false, reason: '没合适的' }
        if (cfg.enabled === false || bot.allowedInGroup?.(target, 'sticker') === false || signal?.aborted || turn?._finished || (turn?.awakeEpoch && bot.shared?.freeTime?.active(turn) !== true)) {
          return { ok: false, cancelled: true, reason: '本次表情发送已取消' }
        }
        if (free) {
          const budget = bot.shared.freeTime.claim(turn, 'sticker')
          if (!budget.ok) return budget
        }
        await bot.sendMedia(target, cqImage(hit.path), '', { groupCapability: 'sticker', turnCtx: turn,
          ...(hit.originalRevision && { onSending: () => originals.checkSend(target, turn, hit) }) })
        sent = true
        counts(target).sent++
        if (turn) turn.stickersSent = (turn.stickersSent || 0) + 1
      } finally {
        hit?.finish?.(sent)
        if (turn && !free) pendingTurns.set(turn, pendingTurns.get(turn) - 1)
      }
      if (!hit.originalRevision && collectOn()) await queue.push(() => {
        if (collectOn()) shelf.recordUse(hit.id)
      }).catch(e => log.warn(`[表情] 已发送但记使用失败: ${e.message}`))
      log.info('[表情] 图库图片已确认发送')
      return { ok: true, target, pick: { id: hit.id, tags: hit.tags, untagged: hit.untagged } }
    }
    // 内核 send_message 的 sticker 参数通过这个共享槽拿到"挑图 + 发送"（插件没启用时就没人注册 → 内核如实报）
    bot.shared.stickerSend = ({ target, query, turnCtx, signal }) => sendStickerTo(target, query, turnCtx, signal)

    bot.registerTool('send_sticker', {
      description: '可直接回一张表情包，斗图、接梗不必配字。提示仅供参考。默认轮换，关键词未命中随机选，指定编号可重复，落空不补发。配文字用 send_message 的 sticker。',
      // DSH `defineTool` 的 parameters 是**扁平**的「属性名 → 值 schema」映射（不是 JSON Schema 的
      // `{type:'object',properties}`）；required 写在属性上 `required: true`。
      parameters: {
        query: { type: 'string', description: '心情、标签或 #编号，省略随机' },
        text: { type: 'string', description: '旧参数，省略' },
      },
      async execute(args, exec) {
        const turn = bot.currentTurn()
        const target = turn?.chatKey
        if (!target) return { ok: false, reason: '没有进行中的会话（send_sticker 只能在回话轮里用）' }
        return sendStickerTo(target, args?.query ?? '', turn, exec?.signal)
      },
    })

    // ── 入口 ④：工具 sticker_catalog（先看看有什么，不占每轮 token） ─────────────
    bot.registerTool('sticker_catalog', {
      description: '需要时查表情包编号、标签及图库状态，不必每轮查询。',
      parameters: {
        limit: { type: 'integer', description: '随机列 1～50 张，默认 30' },
      },
      execute: (args) => queue.push(() => {
        try {
          const turn = bot.currentTurn()
          const target = turn?.chatKey
          if (!target || cfg.enabled === false || bot.allowedInGroup?.(target, 'sticker') === false) {
            return { ok: false, reason: '本聊天未启用表情包' }
          }
          const items = shelf.usableItems(withOriginals(readIndex(dir).items, target, turn))
          return {
            ok: true,
            catalog: shelf.catalog(args?.limit, items),
            stats: { usable: items.length, tagged: items.filter(i => i.tagged).length },
          }
        } catch {
          return { ok: false, reason: '暂时无法读取表情包清单' }
        }
      }),
    })
  },
}
