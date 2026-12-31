import { readJsonFile, writeJsonFileSync } from '../platform/atomic.js'

const changes = [
  [/^(?:以后)?(?:回复|回答|说话)(?:请)?(?:简短|简洁|短)(?:一?点|些)?$/, 'length', 'brief', '好，以后我说短点。'],
  [/^(?:以后)?(?:回复|回答|说话)(?:请)?(?:详细|展开)(?:一?点|些)?$/, 'length', 'detail', '好，以后我多讲点细节。'],
  [/^恢复默认回复长度$/, 'length', '', '好，那就照平常那样聊。'],
  // “这种”“这类”留给主模型结合已分享的作品处理，不能改成整条聊天的总开关。
  [/^(?:以后)?(?:可以)?多(?:给我)?分享视频$/, 'video', 'more', '好，看到有意思的我就多分享。'],
  [/^(?:以后)?(?:别|不要|少)(?:再)?(?:给我)?分享视频(?:了)?$/, 'video', 'off', '好，我先不主动分享视频了。'],
  [/^恢复默认视频分享$/, 'video', '', '好，以后就照平常那样分享。'],
]

// 只记录公开元数据。UP 有稳定编号时优先用编号，避免改名失效或同名串人。
export function videoTopics(video) {
  const owner = String(video?.owner || '').trim().slice(0, 60)
  const mid = String(video?.mid || '')
  return { owner: /^[1-9]\d{0,19}$/.test(mid) ? 'id:' + mid : owner && 'name:' + owner,
    category: String(video?.tname || '').trim().slice(0, 60) }
}

export function createChatPreferences(file, log) {
  let data = {}
  let unavailable = false
  const recent = new Map()
  try {
    const saved = readJsonFile(file)
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('格式无效')
    data = saved
  } catch (error) {
    unavailable = error.code !== 'ENOENT'
    if (unavailable) log.warn('聊天偏好无法加载，暂停修改与主动视频分享')
  }
  function update(chat, key, value) {
    const row = { ...data[chat] }
    // 明确恢复整体默认也清空本聊天的细分规则，无需再找到原分享。
    if (key === 'video' && !value) delete row.videoTopics
    if (value) row[key] = value
    else delete row[key]
    const next = { ...data, [chat]: row }
    if (!Object.keys(row).length) delete next[chat]
    try {
      if (unavailable) throw new Error('不可写')
      writeJsonFileSync(file, next, { mode: 0o600 })
      data = next
      return true
    } catch { return false }
  }
  function change(ev) {
    if (!ev.wake || !ev.sender?.isMaster || (ev.isGroup && !ev.mentionedSelf)) return
    const text = String(ev.text || '').trim().replace(/[。！!]+$/, '')
    const entry = changes.find(([pattern]) => pattern.test(text))
    if (!entry) return
    const [, key, value, ack] = entry
    return update(ev.chatKey, key, value) ? ack : '这次没记住，先照原来那样。'
  }
  const video = chatKey => unavailable ? 'off' : data[chatKey]?.video
  const rules = chat => Array.isArray(data[chat]?.videoTopics) ? data[chat].videoTopics : []
  function videoAction(chat, item) {
    const ids = videoTopics(item)
    const matches = rules(chat).filter(r => r?.value && ids[r.topic] === r.value)
    if (matches.some(r => r.action === 'off')) return 'off'
    return (matches.find(r => r.topic === 'owner') || matches[0])?.action
  }
  // 引用最长有效两小时。未引用时只认主人发出请求前、设置窗口内唯一一次已确认分享。
  function rememberVideo(chat, messageId, item) {
    if (!/^-?[1-9]\d*$/.test(String(messageId)) || !item?.bvid) return
    const rows = recent.get(chat) || []
    const entry = { id: String(messageId), at: Date.now(), topics: videoTopics(item) }
    recent.delete(chat)
    recent.set(chat, [...rows.filter(r => r.id !== entry.id), entry].slice(-8))
    if (recent.size > 64) recent.delete(recent.keys().next().value)
  }
  function noteSent(rec) {
    const item = rec.turnCtx?.shareVideo
    if (!item || rec.target !== rec.turnCtx.chatKey || rec.deliveryOutcome !== 'acknowledged') return
    // 主模型可以不分享。发过别的话或只在内部看过，不据此建立偏好来源。
    if (rec.text?.includes(item.bvid) || (item.title?.length >= 4 && rec.text?.includes(item.title))) {
      rememberVideo(rec.target, rec.messageId, item)
    }
  }
  function prefer(turn, { topic, action, request_id }, adminQq, windowMin) {
    const key = turn?.chatKey
    const source = turn?.videoPreferenceSource
    if (!source || !adminQq || turn.isMaster !== true || Number(turn.senderQq) !== Number(adminQq)
      || turn.alarmId || turn.awakeEpoch || turn._finished || turn._effects?.closed || !source.id
      || (!turn.isGroup && turn.subType && turn.subType !== 'friend')
      || turn.participants?.some(qq => Number(qq) !== Number(adminQq))
      || turn._inputs?.some(row => row.isMaster !== true || row.senderQq !== Number(adminQq) || !row._hasAnchor)
      || !['at', 'private', 'quote', 'keyword', 'followup'].includes(turn.wakeKind)
      || (key !== 'private:' + adminQq && !/^group:[1-9]\d*$/.test(key))
      || source.chatKey !== key || source.id !== turn.triggerMsgId
      || (request_id != null && String(turn.triggerMsgId) !== String(request_id)))
      return { ok: false, reason: '只按主人在当前私聊或群中明确提及我的请求调整分享。' }
    if (!['owner', 'category'].includes(topic) || !['more', 'less', 'off', 'reset'].includes(action))
      return { ok: false, reason: '请核对要调整的范围和方向。' }
    const rows = (recent.get(key) || []).filter(r => r.at <= source.at && Date.now() - r.at < 2 * 3600000
      && (source.reply ? r.id === source.reply : source.at - r.at < windowMin * 60000))
    if (rows.length !== 1) return { ok: false, reason: '无法确定哪条分享，请对方引用我刚刚分享的视频。' }
    const value = rows[0].topics[topic]
    if (!value) return { ok: false, reason: '这条视频没有可靠的对应信息，偏好没变。' }
    const next = rules(key).filter(r => r && !(r.topic === topic && r.value === value))
    if (action !== 'reset') next.push({ topic, value, action })
    if (next.length > 64) return { ok: false, reason: '已经记了很多偏好，先恢复不需要的几项吧。' }
    return update(key, 'videoTopics', next.length ? next : null)
      ? { ok: true, topic, action, paused: video(key) === 'off' }
      : { ok: false, reason: '这次没记住，偏好没变。' }
  }
  function apply(ev, promptText, allowUpdate = true) {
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
    if (allowUpdate && text && ev.sender?.isMaster && (!ev.isGroup || ev.mentionedSelf) && !ev._scratch.awakeDelta) {
      const extras = ev._scratch.turnExtras ??= {}
      extras.videoPreferenceSource = { chatKey: ev.chatKey, id: ev.messageId, at: ev._scratch.receivedAt || Date.now(),
        reply: String(ev.replyToId || '') }
    }
    const length = data[ev.chatKey]?.length
    if (/详细说|展开讲|具体步骤|仔细分析/.test(text)) add('detail')
    else if (/简单说|简短回答|一句话概括/.test(text)) add('brief')
    else if (['brief', 'detail'].includes(length)) add(length)
    if (/^(换个话题|另一个问题|说点别的)/.test(text)) add('newTopic')
    else if (/^(然后呢|还有呢|接着说|继续讲|刚才那个|上面那个|那怎么办)/.test(text)) add('continue')
  }
  return { change, apply, video, rememberVideo, noteSent, prefer, videoAction }
}
