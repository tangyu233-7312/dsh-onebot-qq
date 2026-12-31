// /history 交给普通聊天模型，/tone test 单独试判。
import { groupHistoryWindow, historyNumber, historySchema } from '../../kernel/group-history.js'
import { promptMessageBody } from '../../kernel/format.js'

/**
 * 命令后面的参数文本（例：/history 25 看看 → "25 看看"）。
 * 内核可能把整条命令留在 ev.text，也可能剥掉命令只给 args —— 两种都认，
 * 别让"命令后面的正题"被吃掉（线上实测踩过）。
 */
function tailText(ev, args, cmd) {
  const text = String(ev.text || '')
  const at = text.toLowerCase().indexOf(cmd)
  const tail = at >= 0 ? text.slice(at + cmd.length).trim() : ''
  const argText = Array.isArray(args) ? args.join(' ').trim() : String(args ?? '').trim()
  return tail || argText || (at < 0 ? text.trim() : '')
}

export default {
  id: 'commands',
  title: '基础命令',
  order: 20,
  configSchema: {
    enabled: { type: 'bool', default: true, group: '群聊', label: '基础命令', hint: '支持 /help 等基础命令，管理操作仅主人可用。' },
    ...historySchema,
  },

  setup(bot) {
    /** 命令回执统一出口：deliver 之后这条消息到此为止（除 /history 外都不进模型） */
    async function reply(ev, text, name) {
      ev.stopped = true
      ev.stopReason = `commands:${name}`
      await bot.deliver(ev.chatKey, text, { noForward: true })
    }

    function define(name, { permission, description, run }) {
      bot.registerCommand(name, {
        permission,
        description,
        async handler(ev, args) {
          try {
            // 内核统一拦截，直接调用插件处理器时也遵守同一权限声明。
            if (permission !== 'any' && ev.sender?.isMaster !== true) {
              return await reply(ev, '🙅 这个命令只有主人能用', name)
            }
            await run(ev, args)
          } catch {
            bot.log.warn(`命令 /${name} 失败`)
            if (!ev.stopped) await reply(ev, '命令执行失败，请稍后再试', name)
          }
        },
      })
    }

    /** 重置会话映射和群历史水位。其余短期状态由 cancelPendingReplies 统一清理。 */
    function forgetLine(chatKey) {
      bot.dsh.forgetSession(chatKey)
      bot.state.get(chatKey).lastContextId = null
    }

    // ── /help（任意人） ──────────────────────────────────────────
    define('help', {
      permission: 'any',
      description: '本帮助',
      async run(ev) {
        const lines = ['📖 可用命令:']
        for (const [name, def] of bot.commands) {
          if (def.permission !== 'any' && !ev.sender?.isMaster) continue
          if (def.visible?.(ev) === false) continue
          const mark = def.permission !== 'any' && !def.description?.includes('仅主人') ? '（仅主人）' : ''
          lines.push(`/${name} - ${def.description}${mark}`)
        }
        lines.push('', '私聊直接说就行。群里可 @ 我、引用我或叫我的名字。')
        await reply(ev, lines.join('\n'), 'help')
      },
    })

    async function quiet(ev, args = [], conversational = false) {
      ev.stopped = true
      ev.stopReason = 'commands:quiet'
      const pause = bot.pacing.pause
      const value = String(args[0] ?? '').toLowerCase()
      const duration = /^\d+$/.test(value) ? Number(value) : value
      if (args.length > 1 || (value && !['off', 'today'].includes(value) && !(Number.isInteger(duration) && duration >= 1 && duration <= 10080))) {
        return reply(ev, conversational ? '我可以安静一分钟到一周，想停多久？' : '用法 /quiet [1至10080分钟 | today | off]', 'quiet')
      }
      let until
      try {
        if (pause.status().unavailable) throw new Error('临时安静状态不可用，主动接话已暂停')
        until = value ? pause.set(ev.chatKey, duration) : pause.until(ev.chatKey)
      } catch (error) { return reply(ev, conversational ? '刚才没能改好，先按原来的来。' : error.message, 'quiet') }
      const time = until && new Date(until).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
      if (conversational) return reply(ev, time ? `好，到${time}之前我就不主动打扰了。有事叫我。` : '好，之后有想聊的再来找你。', 'quiet')
      return reply(ev, time ? `本聊天暂停主动接话至北京时间 ${time}，直接叫我仍会回复` : '本聊天未设置临时安静，遵循原主动接话设置', 'quiet')
    }
    define('quiet', { permission: 'master', description: '临时暂停当前聊天的主动接话，支持分钟数、today 或 off', run: quiet })
    bot.on('wake', (ev) => {
      if (bot.cfg?.enabled === false || ev.stopped || !ev.wake || ev.sender?.isMaster !== true || (ev.isGroup && !ev.mentionedSelf)) return
      const preference = bot.shared?.chatPreferences?.change(ev)
      if (preference) return reply(ev, preference, 'preference')
      const text = String(ev.text || '').trim().replace(/[。！!]+$/, '')
      if (/^今天(?:先)?(?:别|不要)主动(?:找我|接话|说话|搭话)(?:了)?$/.test(text)) return quiet(ev, ['today'], true)
      if (/^恢复主动(?:接话|说话|搭话)$/.test(text)) return quiet(ev, ['off'], true)
      const match = /^(?:先)?(?:安静|暂停主动接话)\s*(\d{1,5})\s*(分钟|小时)$/.exec(text)
      if (match) return quiet(ev, [Number(match[1]) * (match[2] === '小时' ? 60 : 1)], true)
    }, { order: 20 })

    // ── /reset（主人）：**先归档旧会话、再删映射** ────────────────
    define('reset', {
      permission: 'master',
      description: '清空本聊天上下文（重新开始）',
      async run(ev) {
        bot.shared.cancelPendingReplies(ev.chatKey, { reset: true })
        bot.conversation.clear(ev.chatKey)
        // 与控制台重置一致，归档失败也要断开旧会话映射。
        const oldSid = bot.dsh.sessionOf(ev.chatKey)
        let archived = false
        if (oldSid && typeof bot.dsh?.archive === 'function') {
          try {
            await bot.dsh.archive(oldSid, { stopActivity: true })
            archived = true
          } catch (e) {
            bot.log.warn(`归档旧会话失败 (${oldSid}): ${e.message}`)
          }
        }
        forgetLine(ev.chatKey)
        bot.log.info(`命令重置单条会话: ${ev.chatKey}（旧会话 ${oldSid || '无'}，已归档=${archived}）`)
        await reply(ev, oldSid
          ? `✅ 已清空上下文, 下次消息将开启全新会话${archived ? '（旧会话已归档）' : '（⚠️ 旧会话归档失败，仍留在侧栏）'}`
          : '✅ 已清空上下文, 下次消息将开启全新会话', 'reset')
      },
    })

    // ── /resetall（主人）：破坏性操作，必须显式 confirm ───────────
    define('resetall', {
      permission: 'master',
      description: '清空**所有** QQ 线（群+私聊）的对话；要带 confirm',
      async run(ev, args) {
        // 打字成本很低、误触代价很大：不带 confirm 只回提示，不动任何会话
        if (!/^(?:confirm|yes|确认|确定|是)$/i.test(tailText(ev, args, 'resetall'))) {
          await reply(ev, [
            '⚠️ 这会清空**所有** QQ 线的对话（群 + 私聊），旧会话在 GUI 里归档、可恢复。',
            '确定就发: /resetall confirm',
          ].join('\n'), 'resetall')
          return
        }
        // 首批等待中的聊天还没有会话映射，也要一并停止。
        bot.shared.cancelPendingReplies(undefined, { reset: true })
        bot.conversation.clear()
        const keys = bot.dsh.listChatKeys().filter(key => /^(group|private):/.test(key))
        const sids = [...new Set(keys.map(key => bot.dsh.sessionOf(key)).filter(Boolean))]
        let archived = 0
        if (typeof bot.dsh?.archive === 'function') {
          for (const sid of sids) {
            try {
              await bot.dsh.archive(sid, { stopActivity: true })
              archived += 1
            } catch (e) {
              bot.log.warn(`归档旧会话失败 (${sid}): ${e.message}`)
            }
          }
        }
        for (const key of keys) forgetLine(key)
        bot.log.info(`一键清空 QQ 线: ${keys.length} 条映射 / 归档 ${archived} 个会话`)
        await reply(ev, [
          `✅ 已清空 ${keys.length} 条 QQ 线（群 + 私聊）`,
          `旧会话已归档 ${archived} 个；下次消息开启全新对话`,
        ].join('\n'), 'resetall')
      },
    })

    // ── /cancel（主人）：中止本线正在进行的回复 ──────────────────
    define('cancel', {
      permission: 'master',
      description: '取消本聊天待答消息，并中止当前回复',
      async run(ev) {
        const count = bot.shared.cancelPendingReplies(ev.chatKey)
        const local = count ? `已取消 ${count} 条待答消息` : ''
        const sid = bot.dsh.sessionOf(ev.chatKey)
        if (!sid) {
          await reply(ev, local || '当前没有进行中的回复，先前仍在核对的提问也不会提交', 'cancel')
          return
        }
        const ok = await bot.dsh.cancel?.(sid)
        const result = ok ? '⏹️ 已中止当前回复' : '⚠️ 未确认中止当前回复，可能已结束'
        await reply(ev, [local, result].filter(Boolean).join('\n'), 'cancel')
      },
    })

    // ── /history（主人）：**不是纯回复** —— 群历史进 ev.historyBlock，放行给模型 ──
    define('history', {
      permission: 'master',
      description: '/history [条数] [问题] 总结本群近期聊天或回答问题',
      async run(ev, args) {
        if (!ev.isGroup) {
          await reply(ev, '这个命令要在群里发（拉的就是那个群最近的记录）', 'history')
          return
        }
        const tail = tailText(ev, args, 'history')
        // 只有首个独立数值表示条数。保留“今天3点”“3点的讨论”“12月”等完整问题。
        const prefix = /^(\d+)(?:\s+|$)/.exec(tail)
        const asked = Number(prefix?.[1]) || historyNumber(bot.cfg, 'historyDefaultCount')
        const n = Math.min(asked, historyNumber(bot.cfg, 'historyMaxCount'))
        const extra = tail.slice(prefix?.[0].length || 0).trim()
        const list = await bot.onebot.groupHistory(ev.groupId, n + 2)
        if (!Array.isArray(list) || !list.length) {
          await reply(ev, '⚠️ 取群记录失败（协议端没回数据），过会儿再试', 'history')
          return
        }
        const { lines, messages } = groupHistoryWindow(list, {
          groupId: ev.groupId, exclude: new Set([String(ev.messageId)]), count: n, cfg: bot.cfg, manual: true,
        })
        const block = lines.join('\n')
        if (!block) {
          await reply(ev, '这一段里没有能读的文字消息', 'history')
          return
        }
        // 抬头与口径都在控制台「提示词 → 命令」页可改
        const context = { n: lines.length, extra: promptMessageBody(extra) }
        const historyHeader = bot.prompt('commands.historyHeader', context).trim()
        ev.historyBlock = historyHeader ? `${historyHeader}\n${block}` : block
        ev._scratch['media:historyMessages'] = messages
        ev.text = extra // 正题交回正文，命令本身别再进 prompt
        ev.hint.push(bot.prompt(extra ? 'commands.historyExtra' : 'commands.historyDefault', context))
        // 命令早于 wake，群里不带 @ 的 /history 也要把问题交给模型。
        ev.wake ||= { kind: 'at' }
        bot.log.info(`/history ${n} 取到 ${lines.length} 条，交给模型回答`)
      },
    })
    // ── /tone（主人）：语气守卫的观察窗 ──────────────────────────
    // 手动试判始终走一次判定接口，不写入正式计数。
    define('tone', {
      permission: 'master',
      description: '语气守卫：/tone status 看谁被记账；/tone test <一句话> 试判；/tone clear [all] 清记录',
      async run(ev, args) {
        const guard = bot.shared && bot.shared.toneGuard
        if (!guard) {
          await reply(ev, '⚠️ 语气守卫没启用（控制台「子插件」页确认 tone-guard 是开着的）', 'tone')
          return
        }
        const list = Array.isArray(args) ? args : []
        const sub = String(list[0] || 'status').toLowerCase()
        const info = guard.judgeInfo()

        if (sub === 'test') {
          // 正题要整段拿（带标点/空格的辱骂话不能被按空格切碎）
          const m = /^\/tone\s+test\s*([\s\S]*)$/i.exec(String(ev.text || '').trim())
          const text = String(m ? m[1] : list.slice(1).join(' ')).trim()
          if (!text) {
            await reply(ev, '用法 /tone test 要试判的句子。请勿包含口令。', 'tone')
            return
          }
          if (!info.ready) {
            await reply(ev, '⚠️ 判定接口没配（缺 ' + ((info.missing && info.missing.join(' / ')) || '地址 / 模型') + '） —— 语气守卫现在没启用，不会误判。去控制台「语气守卫」页填上，改完下一句话就生效。', 'tone')
            return
          }
          const r = await guard.judge({
            text,
            chatKey: ev.chatKey,
            qq: Number(ev.sender && ev.sender.qq),
            name: (ev.sender && (ev.sender.card || ev.sender.name)) || '主人',
            isGroup: ev.isGroup,
            mentionedSelf: true,
            hasQuote: false,
            excludeMessageId: ev.messageId,
          })
          const v = r && r.verdict
          const conf = v ? Number(v.confidence || 0) : 0
          const minConf = info.minConfidence
          const head = v
            ? '判定：' + v.intent + '（把握 ' + conf.toFixed(2) + '，target=' + (v.target || '未给') + '）' + (v.reason ? '\n理由：' + v.reason : '')
            : '未判出结论，请检查判定服务'
          const tailLine = !v ? '本次仅试判，未记账'
            : conf < minConf ? `把握不够（低于 ${minConf}），不记账`
              : v.intent === 'spam' || (v.intent === 'insult' && v.target !== 'other')
                ? '符合自动判定条件时会记一次账，本次仅试判'
                : '未命中针对机器人的辱骂或垃圾消息，不记账'
          const foot = '\n（' + ((r && r.ms) || 0) + 'ms，走 ' + ((r && r.source) === 'host' ? '宿主默认模型' : '你填的接口') + '）'
          await reply(ev, head + '\n' + tailLine + foot, 'tone')
          return
        }

        if (sub === 'clear') {
          const what = String(list[1] || '').toLowerCase()
          if (list.length > 2 || (list.length === 2 && what !== 'all')) {
            return reply(ev, '用法 /tone clear 清除当前聊天的语气记录，/tone clear all 清除全部语气记录。此次未清除。', 'tone')
          }
          if (what === 'all') {
            const n = guard.clear('', 0)
            await reply(ev, '🧹 已清掉全部 ' + n + ' 条记录（屏蔽 / 攻击态一并解除）', 'tone')
            return
          }
          const n = guard.clear(ev.chatKey, 0)
          await reply(ev, '🧹 本会话已清掉 ' + n + ' 条记录', 'tone')
          return
        }

        // 默认 = status
        const lines = []
        lines.push(info.mode === 'host'
          ? '判定接口：宿主默认模型'
          : (info.ready
            ? '判定接口：已配置独立接口'
            : '判定接口：未配置（缺 ' + ((info.missing && info.missing.join(' / ')) || '地址 / 模型') + '）→ 语气守卫未启用，机器人行为和以前一样'))
        lines.push(info.keywordOnly ? `命中关键词后才进行自动判定（${info.keywordCount} 个词），手动试判不限关键词。`
          : '自动判定不筛关键词。')
        if (info.enabled === false) lines.push('总开关：已关（控制台「语气守卫」页打开）')
        const mine = guard.rows(ev.chatKey)
        lines.push('本会话被记账：' + mine.length + ' 人')
        for (const r of mine.slice(0, 10)) lines.push('· ' + r.label)
        const all = guard.rows('')
        if (all.length > mine.length) lines.push('（全机器共 ' + all.length + ' 条，/tone clear all 可全清）')
        await reply(ev, lines.join('\n'), 'tone')
      },
    })
  },
}
