const amount = (label, value, unit) => ({ type: 'int', default: value, min: 0, max: 1000,
  step: 1, unit, group: '自由时间', label, hint: '所有自由会话共用的滚动额度；0 关闭这一能力，不随重开刷新。' })

export default {
  id: 'free-time', title: '自由时间', order: 88,
  configSchema: {
    enabled: { type: 'bool', default: true, group: '自由时间', label: '允许模型开启自由时间',
      hint: '模型调用工具后才启用当前会话；普通唤醒不自动开启。关闭会结束当前自由时间。' },
    stickerPerMinute: amount('每分钟最多表情', 8, '条'),
    ttsPerMinute: amount('每分钟最多语音', 6, '条'),
    imagePerHour: amount('每小时最多生图', 12, '次'), imagePerDay: amount('24小时最多生图', 40, '次'),
    videoPerHour: amount('每小时最多看视频', 12, '次'), videoPerDay: amount('24小时最多看视频', 40, '次'),
    singPerHour: amount('每小时最多唱歌', 6, '次'), singPerDay: amount('24小时最多唱歌', 20, '次'),
    qzonePerDay: amount('24小时最多空间发布', 3, '次'),
  },
  setup(bot) {
    const ready = () => {
      if (bot.cfg.enabled === false) return { ok: false, blocked: true, reason: '自由时间功能已关闭' }
      if (!bot.shared?.awake) return { ok: false, unavailable: true, reason: '自由时间服务暂不可用' }
      const budget = bot.shared.freeTime?.status?.()
      return budget?.ok === false ? budget : null
    }
    bot.registerTool('start_awake', {
      description: '开启当前会话的自由时间：持续接收本群或本私聊的合规新消息，可随兴趣翻群、阅读、观看、唱歌、创作、发话或等待。没有必须完成的任务或汇报。QQ发送工具不结束自由时间，只有正常最终正文才结束；需要安静观察时用wait_for_events。',
      parameters: {
        minutes: { type: 'number', description: '可选，活动时长 1 至 1440 分钟的整数。例如半小时填 30，两小时填 120。留空不限时，同一活动重复开启不续期。' },
      },
      execute: (args, exec) => ready() || bot.shared.awake.start(bot.currentTurn(), exec, args),
    })
    bot.registerCommand('awake', {
      permission: 'master', description: '查看当前聊天的自由时间，/awake stop 结束本次活动',
      async handler(ev, args = []) {
        ev.stopped = true
        ev.stopReason = 'free-time:command'
        const reply = text => bot.deliver(ev.chatKey, text, { noForward: true })
        if (ev.sender?.isMaster !== true) return reply('这个命令只有主人能用')
        if (args.length > 1 || (args.length && args[0] !== 'stop')) return reply('用法：/awake 或 /awake stop')
        const row = bot.shared.awake.status(ev.chatKey)
        if (!row?.active) return reply('当前聊天没有进行中的自由时间')
        if (args[0] === 'stop') {
          const result = await bot.shared.awake.stop(ev.chatKey, row.epoch)
          return reply(result.ok ? result.message : result.error)
        }
        const limit = row.remainingMinutes == null ? '不限时' : `剩余 ${row.remainingMinutes} 分钟`
        return reply(`自由时间${row.waiting ? '正在等待消息' : '进行中'}，${limit}，缓冲 ${row.queued} 条`)
      },
    })
    bot.registerTool('wait_for_events', {
      description: '在自由时间等待当前会话新消息或自己指定的时间。已有新消息立即提供，否则挂起且不空转。可不填时间一直等；未来必须送达的提醒仍用set_alarm。',
      parameters: {
        seconds: { type: 'number', description: '可选，等待多少秒（1至86400）；新消息会提前结束等待' },
        until: { type: 'string', description: '可选，带时区的ISO时刻，与seconds二选一' },
      },
      execute: (args, exec) => ready() || bot.shared.awake.wait(bot.currentTurn(), args, exec),
    })
  },
}
