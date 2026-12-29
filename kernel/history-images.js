import { extractText } from './format.js'
import { loadIncomingImages } from './incoming-images.js'
import { renderPromptText } from './prompt-texts.js'
import { mediaValue } from './media-settings.js'

/** 图片每轮从最近窗口重选；文字仍可沿用增量水位，不要求模型翻旧图。 */
export async function appendHistoryImages(ev, { config = {}, messages, count = 10, cache, onebot, tmp, shrink, readGif, log, now = Date.now,
  // 提示词渲染器（控制台「提示词」页可改）；不传就按出厂文案
  promptText = renderPromptText } = {}) {
  // 明确追问某份素材时，不能再用背景图改变“第几张”的含义，尤其在原图取回失败时。
  if (!ev.isGroup || ev._scratch.mediaFollowup || config.enabled === false || !(count > 0)) return null
  if (ev.wake?.kind === 'proactive' ? config.proactiveEnabled === false : config.groupEnabled === false) return null
  const since = now() - mediaValue(config, 'historyMaxAgeMin') * 60000
  let images = []
  if (Array.isArray(messages)) {
    for (const msg of messages.slice(-count).reverse()) {
      if (String(msg.message_id) === String(ev.messageId) || Number(msg.time) * 1000 < since) continue
      const sender = msg.sender || {}, parsed = extractText(msg.message ?? msg.raw_message, onebot?.selfId)
      images.push(...parsed.images.map((image, index) => ({ ...image, _mediaSource: {
        chatKey: ev.chatKey, messageId: String(msg.message_id), at: Number(msg.time) * 1000,
        who: String(sender.card || sender.nickname || sender.user_id || '未知'), qq: String(sender.user_id || ''), index,
      } })))
    }
  } else images = cache?.recent(ev.chatKey, count, since) || []
  const excluded = ev._scratch['media:excludedMessages']
  if (excluded) images = images.filter(image => !excluded.has(String(image._mediaSource?.messageId)))
  const maxFrames = Math.min(Math.max(1, Math.min(16, Number(config.maxFrames) || 4)),
    Math.max(0, (Number(config.turnMaxFrames) || 12) - ev.imageParts.length))
  const history = { maxMedia: Math.max(1, Math.min(8, Number(config.maxMedia) || 2)),
    gifFrames: Math.max(2, Math.min(8, Number(config.gifFrames) || 2)), maxFrames }
  if (!images.length) return { candidates: 0, media: 0, frames: 0, skipped: 0 }
  if (!maxFrames) {
    ev.hint.push(promptText('historyImages.overBudget'))
    return { candidates: images.length, media: 0, frames: 0, skipped: images.length }
  }
  ev.hint.push(promptText('historyImages.announce'))
  // 为判定重复图可多检查少量候选，但不能因一条刷屏消息下载数百个文件。
  const selected = images.slice(0, history.maxMedia * 3)
  const result = await loadIncomingImages(ev, { images: selected, history, cache, onebot, tmp, shrink, readGif, log,
    promptText, now, config })
  result.candidates = images.length
  result.skipped += images.length - selected.length
  ev.hint.push(promptText('historyImages.status', {
    candidates: result.candidates, media: result.media, frames: result.frames, skipped: result.skipped,
  }))
  log?.info?.('[历史看图] ' + ev.chatKey + ' → ' + result.media + ' 个媒体/' + result.frames + ' 张画面，未读 ' + result.skipped)
  return result
}
