import { createTurnContext } from '../contracts.js'
import { collectBatchImages } from './turn-batch.js'

// 仅供私聊观察。消息在解析引用、定时合批或准备媒体时，还未进入 pendingTurns。
// 序号跟随到达顺序，不依赖秒级时间戳、消息号或慢引用完成顺序。
export function beginPrivateInput(ev, line) {
  const tracker = line.privateIngress ??= { seq: 0, pending: 0 }
  tracker.pending++
  ev._scratch.privateInput = { tracker, seq: ++tracker.seq, epoch: line.replyEpoch }
}

export function finishPrivateInput(ev) {
  const input = ev._scratch.privateInput
  if (!input) return
  delete ev._scratch.privateInput
  input.tracker.pending--
}

export function privateInputSettled(turn, line) {
  const input = turn._privateInput
  return !!input && input.tracker === line.privateIngress && input.epoch === line.replyEpoch
    && input.seq === input.tracker.seq && input.tracker.pending === 0
}

export const sourceSnapshots = events => events.map(event => ({ messageId: event.messageId, sender: { ...event.sender },
  text: event.text, rawText: event.rawText, wake: event._scratch?.awakeNormalWake ?? event.wake,
  _scratch: { awakeNormalWake: event._scratch?.awakeNormalWake,
    turnExtras: { fileReadGrants: [...(event._scratch?.turnExtras?.fileReadGrants || [])],
      awakeRecallShown: event._scratch?.turnExtras?.awakeRecallShown,
      awakeRecallReinforced: event._scratch?.turnExtras?.awakeRecallReinforced } } }))

export function createBatchSubmitter({ state, getAwake, replyTrace, conversation, pacing, pipeline, appendHistory, runTurn }) {
  // 只持有已唤醒、还未提交的批次。排在同会话串行队列里的下一批也能取消。
  const preparing = new Set()
  const skip = item => replyTrace.mark([item._scratch.traceId], 'skipped', 'skipped')
  function cancelPending(chat) {
    // 引用反查早于唤醒，图片降级晚于首次提交。只在取消时更新会话标记。
    for (const key of chat == null ? state.keys() : [chat]) {
      const line = state.get(key)
      line.replyEpoch = (line.replyEpoch ?? 0) + 1
    }
    const waiting = pacing.takePending(chat).concat(conversation.takePending(chat))
    for (const batch of preparing) {
      if (chat != null && batch[0].chatKey !== chat) continue
      preparing.delete(batch)
      waiting.push(...batch)
    }
    for (const item of waiting) {
      item.stopped = true
      finishPrivateInput(item)
      skip(item)
    }
    return waiting.length
  }

  function submit(events) {
    preparing.add(events)
    return state.serialize(events[0].chatKey, () => prepare(events)).finally(() => {
      preparing.delete(events)
      for (const item of events) finishPrivateInput(item)
    })
  }

  async function prepare(events) {
    if (!preparing.has(events)) return
    const awake = getAwake()
    if (awake?.isActive(events[0].chatKey)) {
      for (const event of events) if (!event.stopped) {
        replyTrace.mark([event._scratch.traceId], 'awakeBuffered', 'awake_buffered')
        awake.capture(event)
      }
      return
    }
    replyTrace.mark(events.map(event => event._scratch.traceId), 'preparing', 'preparing')
    const current = item => !item.stopped && (item.wake.kind !== 'followup' || conversation.current(item))
    const candidates = events.filter(current)
    const prepared = []
    const contextBatch = candidates.length > 1
      ? { events: candidates, quotes: new Map(), recallShown: new Map(), snapshot: { ...candidates[0], _scratch: {} } } : null
    if (contextBatch) for (const item of candidates) {
      if (item.replyToId && item._scratch.quotedMessage) contextBatch.quotes.set(String(item.replyToId), item._scratch.quotedMessage)
    }
    for (const item of candidates) {
      if (!current(item)) continue
      if (contextBatch) item._scratch.contextBatch = contextBatch
      try { await pipeline.prepare(item) } finally { delete item._scratch.contextBatch }
      if (current(item)) prepared.push(item)
    }
    if (events.length !== prepared.length) {
      const kept = new Set(prepared)
      for (const item of events) if (!kept.has(item)) skip(item)
    }
    if (!prepared.length) return
    // Reset/reload may occur while preparing a later item.
    if (prepared.some(item => !current(item))) { prepared.forEach(skip); return }
    const base = prepared.at(-1)
    const images = collectBatchImages(prepared)
    if (contextBatch && base.isGroup) {
      const scratch = contextBatch.snapshot._scratch
      const stillIncluded = prepared.length === candidates.length
      if (stillIncluded) base._scratch.commitGroupContext = scratch.commitGroupContext
      const media = { ...base, imageParts: [...images], imagePaths: [], hint: [], _scratch: {
        mediaFollowup: prepared.every(item => item._scratch.mediaFollowup),
        'media:historyMessages': scratch['media:historyMessages'],
        'media:excludedMessages': new Set(candidates.map(item => String(item.messageId))),
        'media:currentHashes': new Set(prepared.flatMap(item => [...(item._scratch['media:currentHashes'] || [])])),
      } }
      await appendHistory(media)
      if (prepared.some(item => !current(item))) { prepared.forEach(skip); return }
      base.hint.push(...media.hint)
      base.imagePaths.push(...media.imagePaths)
      images.push(...media.imageParts.slice(images.length))
    }
    base._scratch.batchEvents = prepared
    base._scratch.awakeSourceEvents = sourceSnapshots(prepared)
    base.imageParts = images
    // ⚠️ 顺序：先按合批结果归一 sender.isMaster，再建 turnCtx —— createTurnContext 会把它
    //    写进 turnCtx.isMaster（2026-12-01，供 imagegen 判定主人免冷却）。反过来就会拿到
    //    "唤醒者一个人是主人"的错误身份，混合批次会被误当成主人轮。
    base.sender = { ...base.sender, isMaster: prepared.every((e) => e.sender?.isMaster === true) }
    // 只合并各条已由文件插件校验的显式授权，不让合批中的普通接续替别人借权。
    const fileReadGrants = prepared.flatMap(e => e._scratch?.turnExtras?.fileReadGrants || [])
    if (fileReadGrants.length) {
      const extras = base._scratch.turnExtras || (base._scratch.turnExtras = {})
      extras.fileReadGrants = fileReadGrants
    }
    base.turnCtx = createTurnContext(base)
    replyTrace.mark(prepared.map(item => item._scratch.traceId), 'prepared', 'prepared')
    const line = state.get(base.chatKey)
    const epoch = line.replyEpoch
    await runTurn(base, {
      onSubmitting: () => preparing.delete(events),
      cancelled: () => base.stopped || line.replyEpoch !== epoch,
    })
  }
  return { submit, cancelPending }
}
