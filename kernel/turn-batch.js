import { buildPromptText, toWellFormedText } from './format.js'
import { batchQuoteText } from './quoted-message.js'

export function buildBatchPrompt(events, { greeted, promptText, toolPolicy }) {
  const history = new Set()
  const hints = new Set()
  const quotes = events.length > 1 ? new Map() : null
  const lastFollowup = events.findLastIndex(event => event.wake?.kind === 'followup')
  const tailIndex = events.findLastIndex(event => event.wake?.kind !== 'followup')
  const items = events.map((event, i) => {
    const historyBlock = history.has(event.historyBlock) ? '' : event.historyBlock
    history.add(event.historyBlock)
    const hint = (event.hint || []).filter(text => {
      if (hints.has(text)) return false
      hints.add(text)
      return true
    })
    const opts = { greeted, promptText, toolPolicy, quoteText: batchQuoteText(event, quotes), fileHint: event._scratch.fileHint }
    if (events.length === 1) return buildPromptText(event, opts)
    return buildPromptText({ ...event, historyBlock, hint }, { ...opts,
      batchItem: true, batchHeader: i === 0,
      batchTail: i === tailIndex || i === lastFollowup,
    })
  })
  return toWellFormedText(items.join('\n\n'))
}

export function collectBatchImages(events) {
  const parts = []
  const byType = new Map()
  for (const event of events) for (const part of event.imageParts || []) {
    if (!part?.data || !part.mediaType) continue
    const messageId = part.sourceMessageId ?? event.messageId
    const source = { messageId, name: part.name }
    // Time-indexed frames are evidence of a timeline, even if pixels match.
    if (events.length === 1 || !(part.name === 'qq-image' || /^qq-forward:(?!.*(?:frame-|gif-))/.test(part.name || ''))) {
      parts.push({ ...part, sourceMessageId: messageId })
      continue
    }
    const byData = byType.get(part.mediaType) || new Map()
    byType.set(part.mediaType, byData)
    let image = byData.get(part.data)
    if (!image) {
      image = { ...part, sourceMessageId: messageId, qqSources: [] }
      byData.set(part.data, image)
      parts.push(image)
    }
    if (!image.qqSources.some(item => String(item.messageId) === String(messageId) && item.name === source.name)) {
      image.qqSources.push(source)
    }
  }
  return parts
}
