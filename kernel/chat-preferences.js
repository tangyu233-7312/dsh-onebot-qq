import { readJsonFile, writeJsonFileSync } from '../platform/atomic.js'

const changes = [
  [/^(?:以后)?(?:回复|回答|说话)(?:请)?(?:简短|简洁|短)(?:一?点|些)?$/, 'length', 'brief', '闲聊简短'],
  [/^(?:以后)?(?:回复|回答|说话)(?:请)?(?:详细|展开)(?:一?点|些)?$/, 'length', 'detail', '详细回答'],
  [/^恢复默认回复长度$/, 'length', '', '默认回复长度'],
  [/^(?:以后)?(?:可以)?多(?:给我)?分享(?:这种|这类)?视频$/, 'video', 'more', '有合适话题时优先分享视频'],
  [/^(?:以后)?(?:别|不要|少)(?:再)?(?:给我)?分享(?:这种|这类)?视频(?:了)?$/, 'video', 'off', '暂停主动分享视频'],
  [/^恢复默认视频分享$/, 'video', '', '默认视频分享'],
]

export function createChatPreferences(file, log) {
  let data = {}
  let unavailable = false
  try {
    const saved = readJsonFile(file)
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('格式无效')
    data = saved
  } catch (error) {
    unavailable = error.code !== 'ENOENT'
    if (unavailable) log.warn('聊天偏好无法加载，暂停修改与主动视频分享')
  }
  function change(ev) {
    if (!ev.wake || !ev.sender?.isMaster || (ev.isGroup && !ev.mentionedSelf)) return
    const text = String(ev.text || '').trim().replace(/[。！!]+$/, '')
    const entry = changes.find(([pattern]) => pattern.test(text))
    if (!entry) return
    const [, key, value, label] = entry
    const row = { ...data[ev.chatKey] }
    if (value) row[key] = value
    else delete row[key]
    const next = { ...data, [ev.chatKey]: row }
    if (!Object.keys(row).length) delete next[ev.chatKey]
    try {
      if (unavailable) throw new Error('不可写')
      writeJsonFileSync(file, next, { mode: 0o600 })
      data = next
      return `本聊天已设置为${label}`
    } catch { return '聊天偏好未能保存，原设置保持不变' }
  }
  const video = chatKey => unavailable ? 'off' : data[chatKey]?.video
  function apply(ev, promptText) {
    const add = id => {
      const hint = promptText(`chat.preference.${id}`).trim()
      if (hint) ev.hint.push(hint)
    }
    if (ev.wake?.kind === 'proactive') {
      if (video(ev.chatKey) === 'more') add('share')
      if (video(ev.chatKey) === 'off') add('quietVideo')
      return
    }
    if (!['at', 'quote', 'keyword', 'private', 'followup'].includes(ev.wake?.kind)) return
    const text = String(ev.text || '').trim()
    const length = data[ev.chatKey]?.length
    if (/详细说|展开讲|具体步骤|仔细分析/.test(text)) add('detail')
    else if (/简单说|简短回答|一句话概括/.test(text)) add('brief')
    else if (['brief', 'detail'].includes(length)) add(length)
    if (/^(换个话题|另一个问题|说点别的)/.test(text)) add('newTopic')
    else if (/^(然后呢|还有呢|接着说|继续讲|刚才那个|上面那个|那怎么办)/.test(text)) add('continue')
  }
  return { change, apply, video }
}
