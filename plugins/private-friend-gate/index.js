/**
 * private-friend-gate — 私聊只回好友 + 是否回临时会话（id: 'private-friend-gate', order: 20）
 *
 * 从旧机器人（`bot.py` 的 `private_ok` / 「群聊行为规范.md」§3.6）移植：
 * **私聊只回好友；临时会话默认不回**（只记日志，连留档都不写）。临时会话要不要回由控制台开关决定。
 *
 * 为什么是独立子插件而不是塞进 `gate-wake`：
 *   · 它自己有一份缓存、一条判定链，跟门禁/唤醒没有共享状态，拆开更容易单独开关与升级；
 *   · 这样它是**纯新增目录**，不用改动作者原有的任何文件 —— 方便整包发给作者评审。
 *
 * 四条纪律（写代码时踩过，别改回去）：
 *
 *   ① **`pre-gate` 里只查表，绝不 await 网络**。
 *      `pre-gate` 是 fail-closed 阶段（`kernel/state-pipeline.js:169-197`：插件抛错 = 这条消息被拦下）。
 *      如果在里面 await `onebot.friendList()`，协议端一超时就抛错 → **全部私聊被一起静默**，
 *      正是旧版特意避免的事故。所以：`passive-tap` 和本插件的定时器负责刷新，`pre-gate` 只做纯查表。
 *
 *   ② **好友列表为空 = 拉取失败，按"不知道"放行**。
 *      `onebot.friendList()` 在异常时 catch 掉了、返回 `[]`（`kernel/onebot-adapter.js:596-606`），
 *      跟"真的没有好友"分不开。空列表一律不拦人 —— 宁可放过，也不因为协议端抖一下就把所有人拉黑。
 *
 *   ③ **缓存必须自己带节拍刷新（2026-11-30 补）**。
 *      原来只在 `passive-tap` 里刷新，于是有两个洞，线上都踩到了：
 *        · 进程刚起来 → 缓存空 → 第一条私聊必判"不知道" → 放行；
 *        · 私聊安静超过 `STALE_MS`（30 分钟）→ 缓存算过期 → **下一个陌生人的第一条私聊直接放行**
 *          （2026-11-29 19:48 那个陌生人的群临时会话就是这么进来的，见
 *          `06-任务/临时会话回复排查-20261130/排查结论.md`）。
 *      现在改成：起来 20 秒后拉一次，之后每分钟 tick 一次（`refresh()` 内部按 `cacheMin` 与失败重试
 *      自己限流，不会把协议端打爆）。定时器走 `bot.onDispose` 注销，否则插件热重载会叠实例。
 *
 *   ④ **临时会话要单独拦，不能只靠好友列表**。
 *      旧机器人第一道闸是私聊事件的 `sub_type !== 'friend'`（临时会话是 `"group"`）。
 *      内核原来不透 `sub_type`，本插件只能做"好友列表"一道，行为差异是**好友从临时会话发来的消息会放行**。
 *      现在 `contracts.js` 的 `ev.subType` 有值了（`kernel/format.js` 填），并且**做成控制台开关**
 *      `replyTempSession`（默认关，见 configSchema）：关 = 从群里戳过来的一律不回（旧版行为）；
 *      开 = 临时会话照常过好友列表。**别把这个开关写死在代码里** —— 用户要能在「其他」页自己拨。
 */

/** 好友列表缓存 TTL：与旧机器人一致（10 分钟） */
const CACHE_TTL_MS = 10 * 60 * 1000
/** 拉取失败后的重试间隔：别把协议端接口打爆 */
const RETRY_MS = 60 * 1000
/** 缓存"彻底过期"的上限：超过 3 个 TTL 还没刷新成功，就当不知道（放行） */
const STALE_MS = CACHE_TTL_MS * 3
/** 定时器节拍：只负责"到点催一下"，真正隔多久拉一次由 refresh() 按 cacheMin 决定 */
const TICK_MS = 60 * 1000
/** 首次预热延迟：等 OneBot 连上再打接口 */
const WARMUP_MS = 20 * 1000

/**
 * 缓存放 `bot.state`（所有子插件共享的那一个对象），**不开模块级 Map**：
 * 契约纪律是"插件不自己开全局状态"；放 state 上控制台/排障脚本也看得到。
 * 键名带插件前缀，避免跟 gate-wake 的 `runtimeIgnore` 之类撞车。
 */
function cacheOf(bot) {
  const st = bot.state
  if (!st || typeof st !== 'object') return null
  return (st.privateFriendGate ||= { at: 0, ids: new Set(), failedAt: 0 })
}

const toNumList = (v) => {
  if (Array.isArray(v)) return v.map(Number).filter((n) => Number.isInteger(n) && n > 0)
  return String(v ?? '')
    .split(/[,，\s]+/)
    .map((s) => Number(s))
    .filter((n) => Number.isInteger(n) && n > 0)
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
      hint: '开：私聊只回好友列表里的人，陌生人一律不回（只记日志，连上下文都不写）。关：谁私聊都回。'
        + '注意：「临时会话」由下面单独一项控制，和这里无关。',
    },
    replyTempSession: {
      type: 'bool', default: false, group: '门禁',
      label: '回复临时会话',
      hint: '临时会话 = 从群里戳过来的一对一私聊（私聊 sub_type=group）。'
        + '**关（默认）：临时会话一律不回**，对方是不是好友都不回，和旧机器人一致。'
        + '开：临时会话也回话，但仍要过下面的好友列表（只有好友 / 额外放行的 QQ 会得到回应）。'
        + '注意：「私聊只回好友」总开关关掉时，本项不生效（那时谁私聊都回）。',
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
      hint: '建议保持开。关掉的话，协议端一卡住、好友列表拉不到，**所有私聊都会被静默**——'
        + '那是最难排查的故障。',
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
      if (!slot || !slot.at) return 'unknown'                 // 还没成功拉过 → 不知道
      if (Date.now() - slot.at > Math.max(STALE_MS, ttl() * 3)) return 'unknown'   // 太久没刷新
      return slot.ids.has(Number(qq)) ? 'friend' : 'stranger'
    }

    /**
     * 刷新好友列表（fail-open）。**绝不抛**：失败只记日志 + 负缓存。
     */
    async function refresh() {
      const slot = cacheOf(bot)
      if (!slot) return
      const now = Date.now()
      if (slot.at && now - slot.at < ttl()) return
      if (slot.failedAt && now - slot.failedAt < RETRY_MS) return
      try {
        const list = await bot.onebot?.friendList?.()
        const ids = new Set((Array.isArray(list) ? list : [])
          .map((f) => Number(f?.qq ?? f?.user_id))
          .filter((n) => Number.isInteger(n) && n > 0))
        if (!ids.size) {
          // 空 = 拉取失败（adapter 把异常吞成 []）或真没好友 —— 两种都别拦人
          slot.failedAt = now
          bot.log.debug('[私聊门禁] 好友列表为空（或拉取失败）→ 本轮放行')
          return
        }
        slot.ids = ids
        slot.at = now
        slot.failedAt = 0
        bot.log.debug(`[私聊门禁] 好友列表已刷新：${ids.size} 人`)
      } catch (e) {
        slot.failedAt = now
        bot.log.warn(`[私聊门禁] 好友列表刷新失败（本轮放行）: ${e.message}`)
      }
    }

    /** 定时器里的"催一下"：关掉插件就不打接口 */
    const tick = () => {
      if (cfg().enabled === false) return
      refresh().catch(() => {})
    }

    // ── ① passive-tap：有私聊就顺手刷新（fail-open，绝不阻塞主链） ──
    bot.on('passive-tap', (ev) => {
      if (cfg().enabled === false) return
      if (ev.isGroup) return
      refresh().catch(() => {})
    })

    // ── ② 定时预热（纪律 ③）：不依赖有没有人说话 ──
    // 首次等 OneBot 连上；之后每分钟 tick，refresh() 内部按 cacheMin / RETRY_MS 自己限流。
    // `unref()` 只为"别为了一个门禁缓存拖住进程退出"（裸跑脚本/测试时）。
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
