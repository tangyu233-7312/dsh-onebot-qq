import { randomUUID } from 'node:crypto'

// 远端没有可恢复的轮询 ID。只保留本进程的任务摘要，关闭后禁止补发或重新提交。
export function createMediaJobs(bot, kind) {
  const image = kind === 'draw'
  const label = image ? '生图' : '视频观看'
  const cancelWords = image ? /^(不用画了|别画了|停止生图|取消生图)[！!。]?$/ : /^(不用看了|别看了|停止看视频|取消观看)[！!。]?$/
  const rows = []
  const visible = (row, ev) => row.chatKey === ev.chatKey && (ev.sender?.isMaster || row.owner === Number(ev.sender?.qq))
  const summary = ({ id, state, at }) => ({ id, state, at, label })
  const snapshot = () => rows.slice(0, 8).map(summary)
  const key = `${kind}Jobs`
  bot.shared[key] = snapshot

  function begin(turn, target, command = false) {
    const controller = new AbortController()
    const row = { id: randomUUID().slice(0, 8), at: Date.now(), state: '进行中', chatKey: turn.chatKey,
      owner: Number(turn.senderQq), controller }
    rows.unshift(row)
    if (rows.length > 32) rows.pop()
    const signal = controller.signal
    const turnCtx = { chatKey: turn.chatKey, senderQq: row.owner, subType: turn.subType,
      sessionId: turn.sessionId || bot.dsh?.sessions?.get(turn.chatKey) || '', awakeEpoch: turn.awakeEpoch,
      wakeKind: turn.wakeKind, _mediaJob: { kind, command, signal, target } }
    const delivery = { turnCtx, deferredTask: true, noForward: true }
    return { id: row.id, signal, delivery,
      sending() { signal.throwIfAborted(); row.state = '发送中' },
      fail(error) {
        if (signal.aborted) return
        row.state = error?.code === 'delivery_unknown' ? '投递未确认' : error?.code === 'delivery_rejected' ? '投递被拒绝' : '未完成'
      },
      finish(value) {
        if (signal.aborted) return
        row.state = value?.ok ? (value.sent === false || value.skipped ? '未发送' : '已完成')
          : value?.cancelled ? '已取消' : row.state === '发送中' && !value?.rejected ? '投递未确认' : '未完成'
      } }
  }
  async function cancel(ev, id, natural = false) {
    const row = rows.find(item => visible(item, ev) && (!id || item.id === id) && item.controller && !item.controller.signal.aborted
      && ['进行中', '发送中'].includes(item.state))
    if (!row && natural) return
    ev.stopped = true
    ev.stopReason = `${kind}:cancel`
    let text = `本聊天没有可取消的${label}任务`
    if (row?.state === '发送中') text = '正在发送，无法确认撤销'
    else if (row) {
      row.state = '已取消'
      row.controller.abort()
      text = `已取消${label}任务 ${row.id} 的后续投递。远端可能仍在处理，已产生的费用不会退回。`
    }
    await bot.deliver(ev.chatKey, text, { noForward: true })
  }
  bot.registerCommand?.(`cancel_${kind}`, { permission: 'any', description: `取消当前聊天的${label}任务`,
    handler: (ev, args) => cancel(ev, args?.[0]) })
  bot.registerCommand?.(`${kind}_jobs`, { permission: 'any', description: `查看当前聊天的${label}任务`,
    async handler(ev) {
      ev.stopped = true
      const text = rows.filter(row => visible(row, ev)).slice(0, 5).map(row => `${row.id}｜${label}｜${row.state}`).join('\n')
      await bot.deliver(ev.chatKey, text || `本聊天没有可见的${label}任务`, { noForward: true })
    } })
  bot.on?.('before-turn', ev => {
    if (ev.wake && cancelWords.test(String(ev.text || '').trim())) return cancel(ev, '', true)
  })
  bot.onDispose?.(() => {
    if (bot.shared[key] === snapshot) delete bot.shared[key]
    for (const row of rows) row.controller.abort()
  })
  return { begin }
}
