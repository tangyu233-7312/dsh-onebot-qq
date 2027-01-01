/** 合并转发的文字、图片及短期来源索引；仅在真人唤醒的轮次读取。 */
import { extractText, clipChars, promptSpeakerName, promptMessageBody } from './format.js'
import { renderPromptText } from './prompt-texts.js'
import { loadQuotedMessage } from './quoted-message.js'
import { imageSlots } from './media-cache.js'
import { mediaValue } from './media-settings.js'

function forwardLimits(config, overrides) {
  const value = key => mediaValue(config, key)
  return {
    maxCards: value('forwardMaxCards'), maxItems: value('forwardMaxItems'),
    perItemChars: value('forwardItemChars'), totalChars: value('forwardTotalChars'),
    tailPercent: value('forwardTailPercent'),
    maxDepth: value('forwardDepth'), maxImages: value('forwardImages'),
    maxRequests: value('forwardRequests'), resolveMs: value('forwardResolveSec') * 1000,
    recentMs: value('forwardFollowUpMin') * 60_000, recentUsers: 20, ...overrides,
  }
}

function listOf(value) {
  return Array.isArray(value) ? value
    : Array.isArray(value?.messages) ? value.messages
      : Array.isArray(value?.content) ? value.content : []
}

function parseMessage(message, selfId) {
  let parsed = extractText(message?.message ?? message?.content ?? '', selfId)
  if (!parsed.text && !parsed.images.length && !parsed.forwards.length && message?.raw_message) {
    parsed = extractText(message.raw_message, selfId)
  }
  return parsed
}

function imageIdentity(image) {
  return String(image?.url || image?.file || '')
}

// 条数和总字数各自可能先耗尽。有空间时两头都留，只有一个名额时按占比取舍。
function tailShare(size, percent) {
  const n = Math.round(size * percent / 100)
  return size < 2 || percent === 0 || percent === 100 ? n : Math.min(size - 1, Math.max(1, n))
}

// 图片仍按实际展开的条目处理。文字从两端选，保留完整的来源标记，不能把末条的后半句接到前一人名下。
function excerpt(lines, cap, stats) {
  const budget = cap.totalChars + 1 // 每行计一个换行，最后一行不用
  if (lines.reduce((sum, line) => sum + line.cost, 0) <= budget) return lines.map(line => line.text).join('\n')
  stats.clipped = true
  let first = 0, last = lines.length - 1
  function take(fromEnd, left) {
    const kept = []
    while (first <= last && left > 1) {
      // 两侧相遇时将剩余字数交给开头，避免同一条正文被截取两次。
      if (fromEnd && first === last && tail < budget) break
      const i = fromEnd ? last : first
      const line = lines[i]
      if (left < line.minChars) break
      kept.push(clipChars(line.text, left - 1))
      if (fromEnd) last--
      else first++
      left -= line.cost
    }
    return { kept, unused: Math.max(0, left) }
  }
  let tail = tailShare(budget, cap.tailPercent)
  if (tail && tail < budget) {
    const minHead = lines[0].minChars, minTail = lines.at(-1).minChars
    if (lines.length === 1 || minHead + minTail > budget) tail = cap.tailPercent >= 50 ? budget : 0
    else tail = Math.max(minTail, Math.min(tail, budget - minHead))
  }
  const end = take(true, tail)
  const head = budget - tail
  const start = take(false, head ? head + end.unused : 0)
  return [...start.kept, ...end.kept.reverse()].join('\n')
}

/** 保留条目归属；正文裁剪不能把图片引用一起裁掉，嵌套及接口调用均有上限。 */
export async function collectForwardMaterial(items, { onebot, sourceId = '-', limits, config, now = Date.now } = {}) {
  const cap = forwardLimits(config, limits)
  const stats = { items: 0, omittedItems: 0, clipped: false, images: 0,
    omittedImages: 0, missingImages: 0, unavailable: 0, depthLimited: 0, omittedCards: 0 }
  const lines = [], images = [], seenImages = new Map(), fetched = new Map()
  const deadline = now() + cap.resolveMs
  let requests = 0
  async function readCard(id) {
    let timer
    try {
      return await Promise.race([
        onebot.getForwardMsg(id),
        new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - now()), null) }),
      ])
    } catch { return null } finally { clearTimeout(timer) }
  }
  async function resolveList(item) {
    let list = listOf(item)
    if (!list.length && item?.id && onebot?.getForwardMsg) {
      const id = String(item.id)
      if (!fetched.has(id)) {
        if (requests >= cap.maxRequests || now() >= deadline) { stats.unavailable++; return [] }
        requests++
        fetched.set(id, readCard(id))
      }
      list = listOf(await fetched.get(id))
    }
    if (!list.length) stats.unavailable++
    return list
  }
  async function expand(item, label, depth, ancestors, reserved, list) {
    if (depth > cap.maxDepth || ancestors.has(item) || (item?.id && ancestors.has(String(item.id)))) {
      stats.depthLimited++; return
    }
    if (stats.items + reserved >= cap.maxItems && !list && !listOf(item).length) { stats.omittedCards++; return }
    list ??= await resolveList(item)
    if (!list.length) return
    const next = new Set(ancestors).add(item)
    if (item?.id) next.add(String(item.id))
    // 保留外层结尾的名额，避免开头一份很长的嵌套转发吃完整批额度。跳过的条目不解析、不取图。
    const count = Math.min(list.length, cap.maxItems - stats.items - reserved)
    const tail = tailShare(count, cap.tailPercent)
    stats.omittedItems += list.length - count
    for (let j = 0; j < count; j++) {
      const keep = reserved + Math.min(tail, count - j - 1)
      if (stats.items + keep >= cap.maxItems) { stats.omittedItems++; continue }
      const i = j < count - tail ? j : list.length - count + j
      const entry = list[i], at = `${label}/第${i + 1}条`
      stats.items++
      const parsed = parseMessage(entry, null)
      const uid = Number(entry?.sender?.user_id ?? entry?.user_id) || ''
      const name = promptSpeakerName(entry?.sender?.card || entry?.sender?.nickname || uid || '?')
      const rawText = parsed.text || '[非文字]'
      const clipped = clipChars(rawText, cap.perItemChars)
      if (rawText.length > clipped.length) stats.clipped = true
      const body = promptMessageBody(clipped.replace(/\s+/g, ' '))
      const prefix = `[${at}][${name}${uid ? `(QQ:${uid})` : ''}]: `
      const prefixChars = Array.from(prefix).length
      lines.push({ text: prefix + body, cost: prefixChars + Array.from(body).length + 1, minChars: prefixChars + 2 })
      // 图片标记与文字摘录分开记录；即使文字总预算已满，仍能正确关联已加载图片。
      const slots = imageSlots(parsed.rawSegments)
      for (let j = 0; j < parsed.images.length; j++) {
        const image = parsed.images[j], key = imageIdentity(image)
        const imageLabel = `${at}/图${slots.positions[j]}`
        const previous = seenImages.get(key)
        if (previous) { if (previous._forwardLabels) previous._forwardLabels.push(imageLabel); continue }
        stats.images++
        if (images.length >= cap.maxImages) {
          stats.omittedImages++; seenImages.set(key, {}); continue
        }
        const kept = { ...image, _forwardLabels: [imageLabel] }
        images.push(kept); seenImages.set(key, kept)
      }
      stats.images += slots.missing.length; stats.missingImages += slots.missing.length
      for (let n = 0; n < parsed.forwards.length; n++) {
        await expand(parsed.forwards[n], `${at}/嵌套${n + 1}`, depth + 1, next, keep)
      }
    }
  }
  const cards = Array.isArray(items) ? items : []
  const count = Math.min(cards.length, cap.maxCards, cap.maxItems)
  stats.omittedCards = cards.length - count
  // 多卡先取顶层。按实际长度给后面的卡片留名额，短卡用不完的份额归长卡。
  const lists = []
  if (count > 1 && cap.tailPercent) {
    for (let i = 0; i < count; i++) lists.push(await resolveList(cards[i]))
  }
  for (let i = 0; i < count; i++) {
    const share = Math.floor((cap.maxItems - stats.items) / (count - i))
    const reserved = lists.slice(i + 1).reduce((n, list) => n + Math.min(share, list.length), 0)
    await expand(cards[i], `消息${sourceId}/转发${i + 1}`, 1, new Set(), reserved, lists[i])
  }
  return { text: excerpt(lines, cap, stats), images, stats }
}

const FOLLOWUP = /转发|(?:这|那|刚才|上面|前面|第[一二三四五六七八九十\d]+).{0,20}(?:张|图)|(?:图片|图).{0,15}(?:看不|看得|能看|里面|上面)|看不见|看不到/
const SYNTHETIC = new Set(['proactive', 'welcome', 'alarm'])

/** 索引归 ChatState 所有，不保存图像字节/转发全文，也不跨群或跨发送者查找。 */
export async function appendForwardContext(ev, { onebot, state, limits, config, now = Date.now,
  // 提示词渲染器（控制台「提示词」页可改）；不传就按出厂文案
  promptText = renderPromptText } = {}) {
  if (!ev.wake || ev.stopped || SYNTHETIC.has(ev.wake.kind)) return null
  if (ev._scratch.forwardContext) return ev._scratch.forwardContext
  const chat = state?.get?.(ev.chatKey)
  if (!ev._scratch.forwards?.length && !ev.replyToId && !chat?._scratch?.['kernel:recent-forwards']?.size) return null
  const cap = forwardLimits(config, limits)
  const scratch = chat ? (chat._scratch ||= Object.create(null)) : {}
  const recent = scratch['kernel:recent-forwards'] ||= new Map()
  for (const [user, records] of recent) {
    const kept = records.filter((r) => now() - r.at < cap.recentMs)
    if (kept.length) recent.set(user, kept); else recent.delete(user)
  }
  let items = ev._scratch.forwards || [], sourceId = ev.messageId, fromRecent = false
  if (!items.length && ev.replyToId) {
    sourceId = ev.replyToId
    if (Array.isArray(ev._scratch.replyForwards)) items = ev._scratch.replyForwards
    else {
      try { items = parseMessage(await loadQuotedMessage(ev, onebot), onebot.selfId).forwards } catch { /* 降级 */ }
    }
  }
  const user = String(ev.sender?.qq || '')
  if (!items.length && !ev.replyToId && !ev.images?.length && !ev.files?.length && !ev.cards?.length
      && !ev._scratch.mediaFollowup && cap.recentMs > 0 && user && FOLLOWUP.test(String(ev.text || ''))) {
    const candidates = recent.get(user) || []
    if (candidates.length > 1) {
      ev.hint.push(promptText('forward.ambiguous'))
      return null
    }
    if (candidates.length === 1) {
      const saved = candidates[0]
      sourceId = saved.messageId; fromRecent = true
      try { items = parseMessage(await loadQuotedMessage({ ...ev, replyToId: sourceId, _scratch: {} }, onebot), onebot.selfId).forwards } catch { /* 用已知句柄重试 */ }
      if (!items.length) items = saved.ids.map((id) => ({ id }))
      ev.hint.push(promptText('forward.followupMatch', { messageId: sourceId, minutes: cap.recentMs / 60_000 }))
    }
  }
  if (!items.length) {
    if (fromRecent) ev.hint.push(promptText('forward.gone'))
    return null
  }
  if (cap.recentMs > 0 && !fromRecent && user && sourceId != null) {
    const record = { messageId: sourceId, at: now(), ids: items.slice(0, cap.maxCards).map((it) => it.id).filter(Boolean) }
    const prior = (recent.get(user) || []).filter((r) => String(r.messageId) !== String(sourceId))
    recent.delete(user); recent.set(user, [...prior.slice(-1), record])
    while (recent.size > cap.recentUsers) recent.delete(recent.keys().next().value)
  }
  const material = await collectForwardMaterial(items, { onebot, sourceId, limits: cap, now })
  ev._scratch.forwardContext = material
  ev.images ||= []
  for (const [index, image] of material.images.entries()) {
    const existing = ev.images.find((im) => imageIdentity(im) === imageIdentity(image))
    if (existing) {
      existing._forwardLabels = [...new Set([...(existing._forwardLabels || []), ...image._forwardLabels])]
      // 下载阶段和状态统计引用同一个对象。
      material.images[index] = existing
    } else ev.images.push(image)
  }
  ev.hint.push(promptText('forward.excerpt', { text: material.text || '（内容未能展开）' }))
  return material
}

/** 加载后再报状态，避免把“发现图片”说成“已看到图片”。 */
export function appendForwardStatus(ev, promptText = renderPromptText) {
  const material = ev._scratch.forwardContext
  if (!material || material.reported) return
  material.reported = true
  const s = material.stats
  const loaded = material.images.filter((im) => im._forwardResult?.ok).length
  const notes = [`已展开${s.items}条`, `已解析范围发现${s.images}张图片`, `本轮成功加载${loaded}张`]
  if (s.clipped) notes.push('文字已截断，并非全文')
  if (s.omittedItems) notes.push(`另有${s.omittedItems}条未展开`)
  if (s.omittedItems || s.clipped) notes.push('保留原序号，跳号处有省略')
  if (s.omittedCards) notes.push(`另有${s.omittedCards}份转发未展开`)
  if (s.omittedImages) notes.push(`${s.omittedImages}张因图片数量上限未加载`)
  if (s.missingImages) notes.push(`${s.missingImages}张缺少图片地址`)
  if (s.depthLimited) notes.push(`${s.depthLimited}处嵌套超过层数限制或出现循环，未展开`)
  if (s.unavailable) notes.push(`${s.unavailable}处转发内容未取回（接口失败、超时或请求次数上限）`)
  for (const im of material.images) {
    notes.push(`${im._forwardLabels.join('、')}：${im._forwardResult?.ok ? '已加载' : (im._forwardResult?.reason || '未加载')}`)
  }
  ev.hint.push(promptText('forward.status', { notes: notes.join('；') }))
}
