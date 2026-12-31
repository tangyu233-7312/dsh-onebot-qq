import { randomUUID } from 'node:crypto'

const REVIEWING = '成品已发，点评中'
const COMMENT_SENDING = '成品已发，点评发送中'

// 远端没有可恢复的轮询 ID。只保留本进程的任务摘要，关闭后禁止补发或重新提交。
export function createMediaJobs(bot, kind) {
  const image = kind === 'draw'
  const label = image ? '生图' : '视频观看'
  const rows = []
  const visible = (row, who) => row.chatKey === who.chatKey && (who.isMaster === true || row.owner === Number(who.senderQq))
  const summary = ({ id, state, at }) => ({ id, state, at, label })
  const snapshot = () => rows.slice(0, 8).map(summary)
  const key = `${kind}Jobs`
  bot.shared[key] = snapshot

  function begin(turn, target, command = false) {
    const controller = new AbortController()
    const row = { id: randomUUID().slice(0, 8), at: Date.now(), state: '进行中', chatKey: turn.chatKey,
      owner: Number(turn.senderQq), controller }
    rows.unshift(row)
    if (rows.length > 32) {
      const oldest = rows.pop()
      if (oldest.state === REVIEWING) oldest.controller.abort()
    }
    const signal = controller.signal
    const turnCtx = { chatKey: turn.chatKey, senderQq: row.owner, subType: turn.subType,
      sessionId: turn.sessionId || bot.dsh?.sessions?.get(turn.chatKey) || '', awakeEpoch: turn.awakeEpoch,
      wakeKind: turn.wakeKind, _mediaJob: { kind, command, signal, target } }
    const delivery = { turnCtx, deferredTask: true, noForward: true }
    return { id: row.id, signal, delivery,
      sending() { signal.throwIfAborted(); row.state = '发送中' },
      // 原图已获确认。点评有独立的时限和结果，允许只取消这次点评，绝不重新生成或补图。
      async review(messageId, timeoutMs, makeText) {
        if (!image || command || signal.aborted || row.state !== '发送中') return
        row.state = REVIEWING
        turnCtx._mediaJob.reviewUntil = Date.now() + timeoutMs
        const timer = setTimeout(() => {
          if (row.state !== REVIEWING) return
          row.state = '成品已发，点评超时'
          controller.abort()
        }, timeoutMs)
        timer.unref?.()
        try {
          const text = await makeText()
          if (signal.aborted) return
          if (!text) { row.state = '成品已发，未点评'; return }
          row.state = COMMENT_SENDING
          await bot.deliver(target, text, { ...delivery, signal, replyTo: messageId })
          row.state = '成品和点评已发'
        } catch (error) {
          if (signal.aborted) return
          row.state = error?.code === 'delivery_unknown' ? '成品已发，点评投递未确认' : '成品已发，未点评'
        } finally { clearTimeout(timer) }
      },
      fail(error) {
        if (signal.aborted) return
        row.state = error?.code === 'delivery_unknown' ? '投递未确认' : error?.code === 'delivery_rejected' ? '投递被拒绝' : '未完成'
      },
      finish(value) {
        if (signal.aborted || turnCtx._mediaJob.reviewUntil) return
        if (value?.ok === false && value.replied === true) { row.state = '生图失败，提示已发送'; return }
        row.state = value?.ok ? (value.sent === false || value.skipped ? '未发送' : '已完成')
          : value?.cancelled ? '已取消' : row.state === '发送中' && !value?.rejected ? '投递未确认' : '未完成'
      } }
  }
  function cancel(who, id) {
    const matches = rows.filter(item => visible(item, who) && (id ? item.id === id : item.owner === Number(who.senderQq)) && !item.controller.signal.aborted
      && ['进行中', '发送中', REVIEWING, COMMENT_SENDING].includes(item.state))
    if (!matches.length) return { ok: false, reason: `本聊天没有可取消的${label}任务` }
    if (matches.length !== 1) return { ok: false, reason: '有多个候选，请先核对任务号' }
    const [row] = matches
    if (row.state === '发送中' || row.state === COMMENT_SENDING) return { ok: false, tooLate: true, reason: '正在发送，无法确认撤销' }
    if (row.state === REVIEWING) {
      row.state = '成品已发，点评已取消'
      row.controller.abort()
      return { ok: true, taskId: row.id, reason: '成品已发，已停止后续点评。' }
    }
    row.state = '已取消'
    row.controller.abort()
    return { ok: true, taskId: row.id, reason: '已停止后续投递，远端可能仍在处理，已产生的费用不会退回。' }
  }
  const service = { cancel, list: who => rows.filter(row => visible(row, who)).map(summary) }
  if (image) service.reviewing = () => rows.some(row => row.state === REVIEWING || row.state === COMMENT_SENDING)
  if (image) service.cancelReviews = chat => {
    for (const row of rows) {
      if ((chat == null || row.chatKey === chat) && [REVIEWING, COMMENT_SENDING].includes(row.state)) {
        row.controller.abort()
        row.state = row.state === REVIEWING ? '成品已发，点评已取消' : '成品已发，点评投递未确认'
      }
    }
  }
  const tasks = (bot.shared.chatTasks ??= {})
  tasks[kind] = service
  if (image) bot.registerCommand?.('draw_jobs', { permission: 'any', description: '查看当前聊天的生图任务',
    async handler(ev) {
      ev.stopped = true
      const text = service.list({ chatKey: ev.chatKey, senderQq: ev.sender.qq, isMaster: ev.sender.isMaster })
        .slice(0, 5).map(row => `${row.id}｜${label}｜${row.state}`).join('\n')
      await bot.deliver(ev.chatKey, text || `本聊天没有可见的${label}任务`, { noForward: true })
    } })
  bot.onDispose?.(() => {
    if (bot.shared[key] === snapshot) delete bot.shared[key]
    if (tasks[kind] === service) delete tasks[kind]
    for (const row of rows) row.controller.abort()
  })
  return { begin }
}

/** 只认本轮实际读到的用户输入。自然语言由模型判断，不由正文匹配触发操作。 */
export function registerChatTasks(kernel, currentTurn) {
  const requester = () => {
    const turn = currentTurn()
    if (!turn?.chatKey || !(turn.senderQq > 0) || turn.alarmId ||
        !['at', 'private', 'quote', 'keyword', 'followup'].includes(turn.wakeKind)) {
      throw new Error('请绑定当前聊天中已读取的用户请求')
    }
    return turn
  }
  kernel.toolDefs.set('chat_tasks', {
    pluginId: 'kernel',
    description: '对方在等图、视频或歌，想知道进展时查这里。只读当前聊天本人可见的任务，空列表不能证明已送达，询问进度不授权取消。',
    parameters: {},
    execute() {
      const turn = requester()
      const tasks = Object.values(kernel.shared.chatTasks ?? {}).flatMap(service => service.list(turn))
      return { ok: true, tasks: tasks.sort((a, b) => b.at - a.at) }
    },
  })
  kernel.toolDefs.set('cancel_media_task', {
    pluginId: 'kernel',
    description: '用户明确要求停止生图或后台点看才调用。否定、假设、引述和查询不可取消。目标不明先调 chat_tasks 再询问。唱歌请用 cancel_song。',
    parameters: {
      kind: { type: 'string', required: true, description: 'draw 生图，watch 后台点看' },
      taskId: { type: 'string', description: '任务号，有多个候选时必填' },
    },
    execute({ kind, taskId } = {}) {
      const turn = requester()
      const service = ['draw', 'watch'].includes(kind) && kernel.shared.chatTasks?.[kind]
      if (!service) return { ok: false, reason: '请选已启用的 draw 或 watch 任务' }
      return service.cancel(turn, taskId)
    },
  })
}
