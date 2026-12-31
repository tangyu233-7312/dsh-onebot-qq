/**
 * 私聊好友门禁。pre-gate 只读缓存，避免协议超时阻断收信。
 * 主人与额外许可优先。其他人先检查临时会话，再按好友缓存判定。
 * 定时器和私聊到达触发刷新，缓存不可用时遵循 failOpen。
 */
import { toNumList } from '../../kernel/group-behavior.js'

const STALE_MS = 30 * 60_000  // 失效阈值取 30 分钟与三倍刷新间隔中的较大者
const RETRY_MS = 60_000
const TICK_MS = 60_000
const WARMUP_MS = 20_000

function cacheOf(bot) {
  const st = bot.state
  if (!st || typeof st !== 'object') return null
  return (st.privateFriendGate ||= { at: 0, ids: new Set(), failedAt: 0 })
}

/**
 * 这条私聊是不是"群临时会话 / 讨论组临时会话"。
 * OneBot v11 的私聊 `sub_type`：`friend`（好友）｜`group`（群临时会话）｜`discuss`｜`other`。
 * 空串 = 协议端没给（老版本/事件重建），**不当临时会话**，免得凭空把正常私聊全拦掉。
 */
const isTempSession = (subType) => {
  const s = String(subType || '')
  return Boolean(s) && s !== 'friend'
}

export default {
  id: 'private-friend-gate',
  title: '私聊只回好友',
  order: 20,

  configSchema: {
    enabled: {
      type: 'bool', default: true, group: '门禁',
      label: '私聊只回好友',
      hint: '开启后检查好友关系和临时会话。主人和额外放行的 QQ 豁免本层检查。关闭后仍受全局门禁限制。',
    },
    replyTempSession: {
      type: 'bool', default: false, group: '门禁',
      label: '回复临时会话',
      hint: '默认拦截群临时会话等非好友通道，包括从临时会话发来的好友消息。开启后仍检查好友关系。',
    },
    allowList: {
      type: 'group', default: [], group: '门禁',
      label: '额外放行的 QQ（不是好友也让聊）',
      hint: 'QQ 号列表（逗号分隔）。比如自己的小号、还没通过好友验证的人。'
        + '主人私聊本来就永远放行，不用写在这里。写在这里的 QQ 连临时会话也放行。',
    },
    failOpen: {
      type: 'bool', default: true, group: '门禁',
      label: '好友列表拉不到时放行',
      hint: '仅在好友缓存未就绪或过期时生效。开启时允许继续，关闭时拦截至刷新成功。已识别的陌生人仍被拦截。',
    },
    cacheMin: {
      type: 'int', default: 10, min: 1, max: 120, step: 1, unit: '分钟', group: '门禁',
      label: '好友列表缓存（分钟）',
      hint: '隔多久重新拉一次协议端的好友列表（本插件自带定时刷新，不依赖有没有人说话）。'
        + '太短会给协议端添压力，太长则刚加的好友要等一会儿才认。',
    },
  },

  setup(bot) {
    const cfg = () => bot.cfg || {}
    const ttl = () => Math.max(60_000, (Number(cfg().cacheMin) || 10) * 60_000)

    /** 只查缓存，**不发请求**（给 fail-closed 的 pre-gate 用）。 */
    function verdict(qq) {
      const slot = cacheOf(bot)
      if (!slot?.at || (slot.self != null && slot.self !== bot.selfId)) return 'unknown'
      if (Date.now() - slot.at > Math.max(STALE_MS, ttl() * 3)) return 'unknown'   // 太久没刷新
      return slot.ids.has(Number(qq)) ? 'friend' : 'stranger'
    }

    // 主动戳人必须有当前登录账号的好友缓存，不沿用主人、陌生人或查询失败时的放行例外。
    if (bot.shared) bot.shared.confirmedFriend = qq =>
      cacheOf(bot)?.self === bot.selfId && verdict(qq) === 'friend'

    // 拉取失败时保留上次成功结果，一分钟内不重复请求。
    async function refresh() {
      const slot = cacheOf(bot)
      if (!slot) return
      const self = bot.selfId
      if (slot.self != null && slot.self !== self) {
        slot.at = slot.failedAt = 0
        slot.ids.clear()
        slot.self = self
      }
      const now = Date.now()
      if (slot.at && now - slot.at < ttl()) return
      if (slot.failedAt && now - slot.failedAt < RETRY_MS) return
      try {
        const list = await bot.onebot?.friendList?.()
        if (self !== bot.selfId) return
        const ids = new Set((Array.isArray(list) ? list : [])
          .map((f) => Number(f?.qq ?? f?.user_id))
          .filter((n) => Number.isInteger(n) && n > 0))
        if (!ids.size) {
          slot.failedAt = now
          bot.log.debug('[私聊门禁] 好友列表为空或拉取失败，保留原缓存')
          return
        }
        slot.ids = ids
        slot.self = self
        slot.at = now
        slot.failedAt = 0
        bot.log.debug(`[私聊门禁] 好友列表已刷新：${ids.size} 人`)
      } catch (e) {
        if (self !== bot.selfId) return
        slot.failedAt = now
        bot.log.warn(`[私聊门禁] 好友列表刷新失败，保留原缓存。 ${e.message}`)
      }
    }

    /** 定时器里的"催一下"：关掉插件就不打接口 */
    const tick = () => {
      if (cfg().enabled === false) return
      refresh().catch(() => {})
    }

    bot.on('passive-tap', ev => { if (!ev.isGroup) tick() })

    // 静默期间也要刷新。重载时注销定时器，避免叠加。
    const warmup = setTimeout(tick, WARMUP_MS)
    const beat = setInterval(tick, TICK_MS)
    warmup.unref?.()
    beat.unref?.()
    bot.onDispose?.(() => {
      clearTimeout(warmup)
      clearInterval(beat)
    })

    // ── ③ pre-gate：纯查表判定（fail-closed 阶段，所以这里不许有 await） ──
    bot.on('pre-gate', (ev) => {
      if (cfg().enabled === false) return
      if (ev.isGroup) return
      if (ev._scratch?.notice) return                  // 通知事件不是"某个人发的消息"
      const qq = Number(ev.sender?.qq)
      if (!Number.isInteger(qq) || qq <= 0) return
      if (ev.sender?.isMaster === true) return          // 主人永远放行
      if (toNumList(cfg().allowList).includes(qq)) return

      // 临时会话：好友列表再准也不该回（旧版第一道闸；2026-11-29 事故后补上）
      // 控制台开关 = `replyTempSession`（默认关）。关 = 一律不回；开 = 落到下面的好友列表判定。
      if (cfg().replyTempSession !== true && isTempSession(ev.subType)) {
        return stop(ev, `临时会话(${ev.subType}) ${qq}（未开启「回复临时会话」）`, 'temp-session')
      }

      const v = verdict(qq)
      if (v === 'friend') return
      if (v === 'unknown') {
        if (cfg().failOpen !== false) {
          bot.log.debug(`[私聊门禁] 好友列表未就绪，${qq} 本轮放行`)
          return
        }
        return stop(ev, `好友列表未就绪，按配置拦下 ${qq}`)
      }
      return stop(ev, `私聊非好友 ${qq}（只回好友）`)
    })

    /**
     * 拦下：不回、不进模型、不写留档（pre-gate 的 stopped 语义）。
     * `reason` 只进 stopReason，方便自检/排障一眼分清是「非好友」还是「临时会话」。
     */
    function stop(ev, why, reason = 'not-friend') {
      bot.log.info(`[私聊门禁] ${why}`)
      ev.stopped = true
      ev.stopReason = `private-friend-gate:${reason}`
    }
  },
}
