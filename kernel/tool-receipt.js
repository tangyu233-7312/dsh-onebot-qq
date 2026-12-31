import { AsyncLocalStorage } from 'node:async_hooks'

// 并行工具可共用一轮聊天，回执只归发起这次投递的调用。这里不保留目标和正文。
const receipts = new AsyncLocalStorage()

export function recordDelivery(rec, error) {
  const row = receipts.getStore()
  if (!row || rec.deferredTask) return
  const type = rec.mode === 'media' || rec.mode === 'face' ? rec.mode : 'text'
  if (rec.deliveryOutcome === 'acknowledged' && !error) row[type]++
  else {
    const outcome = error?.deliveryOutcome === 'partial' ? error.cause?.deliveryOutcome : error?.deliveryOutcome
    row[type + 'Failure'] = outcome === 'rejected' ? 'rejected' : 'unknown'
  }
}

function describe(row) {
  const facts = []
  if (row.text) facts.push('文字已确认 ' + row.text + ' 条')
  if (row.face) facts.push('原生表情消息已确认 ' + row.face + ' 条')
  if (row.media) facts.push('媒体已确认 ' + row.media + ' 条')
  for (const [key, label] of [['textFailure', '文字'], ['faceFailure', '原生表情消息'], ['mediaFailure', '媒体']]) {
    if (row[key]) facts.push(label + (row[key] === 'rejected' ? '被拒绝' : '投递未确认'))
  }
  if (row.stickerFailed && !row.mediaFailure) facts.push('附带表情未成功')
  if (row.pending) facts.push('后台已受理，尚未确认成品投递')
  return facts.join('，')
}

export async function withToolReceipt(run) {
  const row = { text: 0, face: 0, media: 0 }
  try {
    const value = await receipts.run(row, run)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    row.stickerFailed = value.sticker?.ok === false
    row.pending = value.accepted === true && Boolean(value.taskId)
    const qqDelivery = describe(row)
    return qqDelivery ? { ...value, qqDelivery } : value
  } catch (error) {
    const facts = describe(row)
    if (facts && error instanceof Error && Object.isExtensible(error)) {
      error.message += '（QQ 回执：' + facts + '。勿重复已确认或未确认的段落。）'
    }
    throw error
  }
}
