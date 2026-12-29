import { readDeviceTime, beijingTime } from '../../platform/device-time.js'
import { scratchOf } from '../../contracts.js'

const GAP_MINUTES = 30
const LAST = 'device-time:last'

export default {
  id: 'device-time', title: '设备时间', order: 15,
  configSchema: {
    enabled: { type: 'bool', default: true, group: '其他', section: '设备时间', label: '读取当前设备时间',
      hint: '新增只读 get_current_time 工具，读取运行机器人的NAS/PC系统时钟；不联网校时，不修改设备时钟。聊天保留消息时间供对照。' },
    gapMinutes: { type: 'int', default: GAP_MINUTES, min: 0, max: 43200, unit: '分钟', group: '其他', section: '设备时间',
      label: '提示对话间隔', hint: '与本聊天上次已读提问或已送达回复相隔多久才提示。0 关闭。仅当前运行期间记录，不主动发信。' },
  },
  setup(bot) {
    bot.registerTool('get_current_time', {
      description: '读取当前运行设备的准确系统时间，返回北京时间、星期、UTC、设备时区及Unix毫秒时间戳。'
        + '涉及现在几点、今天/昨天、星期、早晚问候或经过多久时应先调用，不要凭聊天节奏猜；'
        + '计算间隔必须对照消息接收时间，不能凭空还原旧消息时间。本工具不联网、不修改设备时钟。',
      parameters: {},
      async execute() {
        if (bot.cfg?.enabled === false) return { ok: false, reason: '设备时间工具已关闭' }
        return readDeviceTime()
      },
    })
    const gapMinutes = () => Number(bot.cfg?.gapMinutes ?? GAP_MINUTES)
    const remember = (chatKey, sessionId, at) => {
      if (!sessionId || bot.dsh.sessionOf(chatKey) !== sessionId || bot.cfg?.enabled === false || !(gapMinutes() > 0)) return
      const row = scratchOf(bot, chatKey)
      if (row[LAST]?.sessionId !== sessionId || at > row[LAST].at) row[LAST] = { sessionId, at }
    }
    bot.shared.noteReplyTime = rec => {
      const turn = rec.turnCtx
      if (turn && rec.conversationReply && turn.chatKey === rec.target && !turn._submissionFailed) {
        remember(rec.target, turn.sessionId, Date.now())
      }
    }
    bot.shared.appendTimeHint = (ev, first = true) => {
      if (bot.cfg?.enabled === false || ev._scratch['device-time:hint']) return
      ev._scratch['device-time:hint'] = true
      const stamp = Number(ev.time) || Date.now()
      // The incremental message envelope already carries its exact receipt time.
      if (ev._scratch.awakeDelta) return
      // 文案在控制台「提示词 → 时间」页（bot.prompt = 内核的提示词渲染器）；清空 = 不注入这行
      const hint = bot.prompt('time.hint', {
        label: ev.messageId == null ? '本轮发起时间' : '本条消息时间',
        time: beijingTime(stamp),
        ms: stamp,
      })
      if (hint) ev.hint.push(hint)
      if (!ev.messageId || !['at','quote','keyword','followup','private'].includes(ev.wake?.kind) || !(gapMinutes() > 0)) return
      const chat = ev.chatKey
      const previous = scratchOf(bot, chat)[LAST]
      ;(ev._scratch.onConsumed ??= []).push(sid => remember(chat, sid, stamp))
      if (!first || !previous || previous.sessionId !== bot.dsh.sessionOf(chat)) return
      const minutes = Math.floor((stamp - previous.at) / 60000)
      if (minutes < gapMinutes()) return
      const changed = beijingTime(stamp).slice(0, 10) !== beijingTime(previous.at).slice(0, 10)
      const gap = bot.prompt('time.gap', { minutes, dateChange: changed ? '，已跨过北京时间零点' : '' })
      if (gap) ev.hint.push(gap)
    }
  },
}
