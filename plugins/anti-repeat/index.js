/**
 * anti-repeat — 重复刷屏冷却（id: 'anti-repeat', order: 15）
 *
 * 在 gate-wake 之后，只对已唤醒消息按会话、发送人和指纹计数。
 * 触发后只通知一次，不滑动延长冷却。范围热切换保留每位触发者原来的到期时间。
 */

import { scratchOf } from '../../contracts.js'

/** 指纹归一化：旧版 `norm_text` 的等价实现（比旧版多压连续重复字符）。 */
export function fingerprint(text) {
  let t = String(text ?? '')
  // 去掉 ZeroWidth / BOM 之类肉眼不可见的字符（有人靠这个绕过重复检测）
  t = t.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, '')
  // 全角 → 半角（数字/字母/标点），省得「ａ」和「a」算两句
  t = t.replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
  t = t.toLowerCase()
  // 标点、符号、emoji、空格全去（\p{P} 标点 \p{S} 符号 \p{Z} 分隔）
  t = t.replace(/[\p{P}\p{S}\p{Z}\s]/gu, '')
  // 连续同字压成一个：「好好好」「哈哈哈」「滚滚滚」都归一到单字
  t = t.replace(/(.)\1+/gu, '$1')
  return t
}

export default {
  id: 'anti-repeat',
  title: '重复刷屏冷却',
  order: 15,

  configSchema: {
    enabled: {
      type: 'bool', default: true, group: '唤醒',
      label: '重复刷屏冷却',
      hint: '同一个人在计数窗口内重复提问，超过次数后按下面的范围冷却。',
    },
    cooldownScope: {
      type: 'enum', default: 'chat', group: '唤醒', label: '刷屏冷却范围',
      options: [
        { value: 'chat', label: '当前聊天（原规则）' },
        { value: 'sender', label: '仅当前聊天中的刷屏者' },
      ],
      hint: '原规则只拦可计数的消息。仅刷屏者模式不影响同群其他人，触发者在冷却期内的单字、图片也会被拦。切换范围立即生效。',
    },
    repeatLimit: {
      type: 'int', default: 3, min: 1, max: 50, step: 1, group: '唤醒',
      label: '同一句话问几次算刷屏',
      hint: '旧机器人是 3：第 4 次（>3）才算刷屏。改小更容易拦，但也更容易误伤正常重复。',
    },
    windowMin: {
      type: 'int', default: 10, min: 1, max: 1440, step: 1, unit: '分钟', group: '唤醒',
      label: '计数窗口（分钟）',
      hint: '只统计这段时间内的重复。窗口外的老记录不算，不会"昨天说过一次今天就被拦"。',
    },
    cooldownMin: {
      type: 'int', default: 10, min: 1, max: 1440, step: 1, unit: '分钟', group: '唤醒',
      label: '刷屏后冷却（分钟）',
      hint: '命中刷屏后这段时间内不再回话（默认 10 分钟）。'
        + '别设太长：一直不回他，他会以为机器人坏了 —— 罚一下、让他冷静一下就够了。'
        + '旧机器人是 30 分钟，这里按实际体感调短了。',
    },
    notice: {
      type: 'text',
      default: '哇，怎么一直重复，我不干了！',
      group: '唤醒',
      label: '命中时甩的句子',
      hint: '命中后发这一句然后冷却（零 token，不走模型）。留空 = 干脆不吭声，直接冷却。',
    },
    silent: {
      type: 'bool', default: false, group: '唤醒',
      label: '只冷却、不吭声',
      hint: '开：命中后一句话都不发，安静地不理他（防"回一句反而帮他刷屏"）。',
    },
  },

  setup(bot) {
    const cfg = () => bot.cfg || {}
    const msOf = (min) => Math.max(60_000, (Number(min) || 1) * 60_000)

    bot.on('wake', async (ev) => {
      const c = cfg()
      if (c.enabled === false) return
      // 只处理"真要被唤醒的那一轮"；gate-wake 已决定不回的消息不计数、不打扰
      if (!ev.wake) return
      const qq = Number(ev.sender?.qq)
      if (!Number.isInteger(qq) || qq <= 0) return

      const now = Date.now()
      const scratch = scratchOf(bot, ev.chatKey)
      const senderOnly = c.cooldownScope === 'sender'
      const fp = fingerprint(ev.text)
      // 原整群策略保留短句和纯媒体豁免。按人冷却时仅触发者不能换成短句绕过。
      if (!senderOnly && fp.length < 2) return
      const cooldowns = scratch['anti-repeat:cooldowns']
      const until = senderOnly ? cooldowns?.get(qq) : scratch['anti-repeat:until']
      if (until > now) {
        ev.stopped = true
        ev.stopReason = 'anti-repeat:cooldown'
        return
      }
      if (fp.length < 2) return

      // ── ② 计数（按"同一个人的同一句话"）──
      const limit = Math.max(1, Number(c.repeatLimit) || 3)
      const windowMs = msOf(c.windowMin)
      const key = `${qq}\u0000${fp}`
      const table = (scratch['anti-repeat:hits'] ||= new Map())
      // 固定计数窗口按首次命中顺序排列。遇到未过期的第一条就停，不逐条扫描全群。
      for (const [k, v] of table) {
        if (now - v.firstAt < windowMs) break
        table.delete(k)
      }
      const hit = table.get(key) ?? { count: 0, firstAt: now }
      const count = ++hit.count
      table.set(key, hit)

      if (count <= limit) return

      // ── ③ 超限：记冷却 → 甩一句 → 不再进模型 ──
      table.delete(key)
      const cooldownMs = msOf(c.cooldownMin)
      const blocked = scratch['anti-repeat:cooldowns'] ??= new Map()
      for (const [user, end] of blocked) if (end <= now) blocked.delete(user)
      blocked.set(qq, now + cooldownMs)
      scratch['anti-repeat:until'] = Math.max(scratch['anti-repeat:until'] || 0, now + cooldownMs)
      bot.log.info(`[防刷屏] ${ev.chatKey} user=${qq} 同句第 ${count} 次 → 冷却 ${Math.round(cooldownMs / 60000)} 分钟`)

      if (c.silent !== true) {
        const line = String(c.notice ?? '').trim()
        if (line) {
          // 出站走唯一出口（脱敏 + 留档）；turnCtx 还没建，传 null 是 deliver 明确允许的
          try { await bot.deliver(ev.chatKey, line, { turnCtx: null }) }
          catch (e) { bot.log.warn(`[防刷屏] 甩句子失败（不影响冷却）: ${e.message}`) }
        }
      }
      ev.stopped = true
      ev.stopReason = 'anti-repeat:flood'
    })
  },
}
