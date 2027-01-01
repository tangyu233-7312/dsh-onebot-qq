import path from 'node:path'
import { createAlarmService } from './service.js'
import { preparePrivateQuote, verifyPrivateQuote } from './private-quote.js'

const bool = (label, value, hint) => ({ type: 'bool', default: value, group: '闹钟', label, hint })
const num = (label, value, min, max, unit, hint = '') => ({ type: 'int', default: value, min, max, step: 1, unit, group: '闹钟', label, hint })
const time = {
  delaySeconds: { type: 'number', description: '从现在起多少秒；与at二选一，例如五分钟=300' },
  at: { type: 'string', description: '绝对ISO时间，必须带时区偏移或Z；与delaySeconds二选一。先读设备时间，不凭空猜日期。' },
}
export default {
  id: 'alarms', title: '自主闹钟', order: 87,
  provides: ['alarms'],
  configSchema: {
    enabled: bool('启用自主闹钟', true, '模型设置/取消，到点在原会话唤醒。关闭时暂停调度；重新打开只在补响宽限内补响。'),
    allowGroups: bool('允许群聊闹钟', true, '仅向设置时所在群提醒，不允许工具借target串群。'),
    allowPrivate: bool('允许私聊闹钟', true, '仅向设置时所在私聊提醒。'),
    allowAutonomous: bool('允许无人请求时自主设钟', true, '主动轮可给自己设置一次性闹钟；仍受数量与连续唤醒上限约束。'),
    mentionRequester: bool('群内提醒时@请求者', true, '到点回复使用原生@，自主设钟没有请求者时不@。'),
    quotePrivate: bool('私聊提醒引用原消息', true, '仅好友私聊单条原生回复设钟。到点复核原消息，撤回、无法确认或超时就只发文字。'),
    timezone: { type: 'str', default: 'Asia/Shanghai', group: '闹钟', label: '显示时区', hint: 'IANA时区，例如Asia/Shanghai；绝对时间参数仍必须显式携带时区偏移。' },
    minDelaySeconds: num('最短延时', 5, 1, 3600, '秒', '新建或修改闹钟距离当前时间的最短秒数，避免零延时反复自唤醒。'),
    maxDelayDays: num('最远可设置时间', 30, 1, 365, '天', '新建或修改闹钟最多安排到多少天以后；已有闹钟不因调小此值被删除。'),
    maxPerChat: num('每会话待办上限', 20, 1, 200, '个', '每个群或私聊的活动闹钟数量上限，包含已经唤醒但尚未结束的提醒。'),
    maxTotal: num('全实例待办上限', 200, 1, 2000, '个', '所有会话合计的活动闹钟上限，防止大量计时堆积。'),
    overdueGraceMinutes: num('离线/重启补响宽限', 15, 0, 10080, '分钟', '超过宽限的旧钟标为过期，避免上线后刷屏；0表示不补过期钟。'),
    pollSeconds: num('到点检查间隔', 1, 1, 30, '秒', '这是调度精度，不保证网络、模型或QQ响应在这一秒内完成。'),
    wakeWaitSeconds: num('唤醒后等待确认', 180, 15, 3600, '秒', '超过时间没有发送确认则记未知，不自动重复唤醒。'),
    maxConcurrentWake: num('同时唤醒上限', 4, 1, 16, '个', '限制同时等待模型准入的闹钟；同一会话逐个处理，避免到点拥塞。'),
    maxChainDepth: num('连续闹钟自唤醒上限', 3, 0, 20, '层', '防自己反复给自己设钟。新的用户请求从0层开始；0禁止闹钟轮继续设钟。'),
    historyDays: num('已结束闹钟保留', 7, 1, 365, '天', '只整理终态历史，不清理待办。'),
  },
  setup(bot) {
    const service = createAlarmService({ file: path.join(bot.core.dataDir, 'state', 'alarms.json'), config: () => bot.cfg,
      wake: alarm => bot.wakeAlarm(alarm), online: () => bot.onebot.health().linked && bot.onebot.health().qqLoggedIn !== false, log: bot.log })
    bot.shared.alarms = service
    bot.on('before-turn', ev => preparePrivateQuote(ev, bot))
    const run = fn => async (args, exec) => {
      try { return { ok: true, ...await fn(args || {}, bot.currentTurn?.(), exec) } }
      catch (error) { return { ok: false, code: error.code || 'alarm_error', reason: error.message } }
    }
    bot.registerTool('set_alarm', {
      description: '给当前群聊或私聊设置持久一次性闹钟：到点唤醒你，你再用send_message提醒。未来提醒必须本工具成功才可承诺已设好；不要用思考/等待假装计时。可自己决定合理时间；用户反悔时用list_alarms和cancel_alarm。不得跨会话。',
      parameters: { ...time, note: { type: 'string', required: true, description: '届时需要做什么/提醒什么，1—1000字' }, recipientQq: { type: 'string', description: '仅多人合批有歧义时，指定本轮真实请求者；不能任意填别人' } },
      execute: run((args, turn, exec) => ({ alarm: service.create({ ...args, _requestKey: exec?.callId ? String(turn?.sessionId || '') + ':' + String(exec.callId) : '' }, turn) })),
    })
    bot.registerTool('list_alarms', { description: '查看本会话自己可管理的闹钟及其状态。不会列出其它群或私聊；取消前用它核对事项与ID。', parameters: { recipientQq: { type: 'string', description: '多人合批时的实际请求者' } }, execute: run((a, turn) => ({ alarms: service.list(turn, a.recipientQq) })) })
    bot.registerTool('cancel_alarm', { description: '关闭本会话的指定闹钟；用户说不用提醒时立即调用，不能只口头说取消。已取消的排队提醒不再允许发送。',
      parameters: { id: { type: 'string', required: true, description: 'list_alarms或set_alarm返回的ID' }, recipientQq: { type: 'string', description: '多人合批时的实际请求者' } }, execute: run((args, turn) => ({ alarm: service.cancel(args, turn) })) })
    bot.registerTool('update_alarm', { description: '修改本会话闹钟的时间及可选事项；用户改时间时使用，旧排队版本随即失效。',
      parameters: { id: { type: 'string', required: true }, ...time, note: { type: 'string' }, recipientQq: { type: 'string' } }, execute: run((args, turn) => ({ alarm: service.update(args, turn) })) })
    bot.onOutbound(async out => {
      const turn = out.turnCtx
      if (!turn?.alarmId) return
      // 先清掉模型填写的任意号码，即使协议反查异常也不会退回到错误引用。
      out.noForward = true
      out.replyTo = null
      out.autoQuote = false
      if (!service.valid(turn.alarmId, turn.alarmVersion, out.target)) {
        out.blocked = true
        out.blockReason = '闹钟已取消、修改、关闭或过期，停止本次提醒'
        return
      }
      if (service.needsMention(turn)) {
        out.ats = [...new Set([...(out.ats || []), Number(turn.alarmOwnerQq)])]
      } else {
        const quote = service.quoteFor(turn)
        if (quote && out.fromTool && !out.ats?.length) {
          const id = await verifyPrivateQuote(bot, turn, quote)
          if (id && service.quoteFor(turn)?.id === id) out.replyTo = id
        }
      }
      out.mode = out.ats?.length ? 'at' : out.replyTo ? 'reply' : 'plain'
    })
    service.start()
    bot.onDispose(() => { service.close(); if (bot.shared.alarms === service) delete bot.shared.alarms })
  },
}
