import { extractText } from '../../kernel/format.js'
import { imageSlots } from '../../kernel/media-cache.js'
import { mediaValue } from '../../kernel/media-settings.js'
import { loadQuotedMessage } from '../../kernel/quoted-message.js'
import { setupVideoReview } from './video-review.js'

const id = value => /^-?[1-9]\d*$/.test(String(value ?? ''))
const names = { own: '本人发图', quote: '引用图', generated: '机器人成品图', video: '视频画面' }
const pictureCue = /(?:第[一二三四五六七八九十\d]+|这|那|上一)张(?:图|截图|照片|呢|里|上|有|是|的|换|改|和|跟|比|[，。？！?!,\s]|$)|(?:刚才|上面|之前|刚刚|最初|最开始).{0,12}(?:图|照片|视频|画面)|(?:你画的|你生成的|我发的|引用的)(?:图|照片|那张)/
const videoCue = /(?:刚才|之前|刚刚|上面|上个|上一[条个段]|这[个段]|那[个段]).{0,12}(?:视频|画面|片段|镜头)|第[零一二三四五六七八九十\d]+帧|(?:视频|画面|镜头).{0,12}(?:开头|结尾|第|秒|分|再看|重抽)|(?:再看|重抽|重新抽).{0,8}(?:帧|画面|视频)/
const editCue = /(?:刚才|之前|上面|最初|最开始|你画的).{0,12}(?:角色|人物|背景|衣服|头发|造型).{0,10}(?:换|改|调|变|加|去掉|删掉)/
const hasLink = /https?:\/\/|BV[0-9a-z]{10}/i
const hasMedia = ev => ev.replyToId || ev.images?.length || ev.files?.length || ev.cards?.length
  || ev._scratch.forwards?.length || ev.imageParts?.length || hasLink.test(ev.text)
  || ev.rawSegments?.some(seg => ['video', 'image', 'record', 'forward'].includes(seg?.type))

function ordinal(n) {
  if (/^\d+$/.test(n)) return Number(n)
  const digits = '零一二三四五六七八九'
  if (n.length === 1 && digits.includes(n)) return digits.indexOf(n)
  if (!/^[一二三四五六七八九]?十[一二三四五六七八九]?$/.test(n)) return -1
  const parts = n.split('十')
  return (parts[0] ? digits.indexOf(parts[0]) : 1) * 10 + digits.indexOf(parts[1])
}

// 图片只登记消息归属和张数。视频保留临时采样索引，不复制媒体或写入观看档案。
export function setupImageFollowup(bot) {
  const ttl = () => mediaValue(bot.cfg, 'imageFollowUpMin') * 60000
  const allowed = chat => bot.cfg.enabled !== false
    && (!chat.startsWith('group:') || (bot.cfg.groupEnabled !== false && bot.allowedInGroup(chat, 'historyImages')))
  const enabled = chat => allowed(chat) && ttl() > 0
  const stateFor = chat => (bot.state.get(chat)._scratch ??= Object.create(null))
  const recent = (chat, qq) => (stateFor(chat)['media-context:recent']?.get(qq) || []).filter(row =>
    row.video ? review.valid(chat, row) : Date.now() - row.at < ttl())
  const review = setupVideoReview(bot, { allowed, remember, recent })
  function remember(chat, qq, kind, messageId, author, count, video) {
    if (!(video ? allowed(chat) : enabled(chat)) || !qq || !id(messageId) || !author || !count) return
    const scratch = stateFor(chat)
    const records = scratch['media-context:recent'] ??= new Map()
    const rows = recent(chat, qq)
    const index = rows.findIndex(r => r.messageId === String(messageId) && (r.kind === 'video') === (kind === 'video'))
    const prior = index < 0 ? null : rows.splice(index, 1)[0]
    // 引用自己先前发的图，不丢失“我发的”或“你画的”归属。视频与同条图片分别保留。
    const quoted = kind === 'quote'
    if (quoted && prior?.author === String(author)) kind = prior.kind
    rows.push({ kind, quoted, messageId: String(messageId), author: String(author), at: Date.now(), count, video })
    records.delete(qq)
    records.set(qq, rows.slice(-8))
    while (records.size > 20) records.delete(records.keys().next().value)
  }

  bot.shared.rememberGeneratedImage = (turn, target, messageId) => {
    if (!turn || turn.chatKey !== target || !turn.senderQq || turn.awakeEpoch || turn.alarmId || turn.wakeKind === 'proactive') return
    if ((turn._inputs || [turn]).some(t => t.senderQq !== turn.senderQq || t.participants?.length > 1)) return
    remember(target, String(turn.senderQq), 'generated', messageId, bot.onebot.selfId, 1)
  }

  const normal = ev => !ev._scratch.awakeDelta && ['at', 'quote', 'keyword', 'private', 'followup'].includes(ev.wake?.kind)
    && ev.sender?.qq && allowed(ev.chatKey)

  bot.on('before-turn', async ev => {
    if (hasMedia(ev)) return
    const text = String(ev.text || '').trim()
    const video = videoCue.test(text)
    if ((!video && !pictureCue.test(text) && !editCue.test(text)) || /转发/.test(text) || !normal(ev)) return
    if (video ? !review.ttl() : !ttl()) return
    const scratch = stateFor(ev.chatKey), qq = String(ev.sender.qq)
    const kind = video ? 'video' : /你.{0,8}(?:画|生成)|生成的图/.test(text) ? 'generated'
      : /我.{0,8}发/.test(text) ? 'own' : /引用/.test(text) ? 'quote' : ''
    const rows = recent(ev.chatKey, qq).filter(row => !kind || kind === row.kind || (kind === 'quote' && row.quoted))
    if (!rows.length && (!kind || video)) return
    const note = source => {
      const hint = bot.prompt(video ? 'incoming.videoFollowup' : 'incoming.followup', { source })
      if (hint) ev.hint.push(hint)
    }
    // 不覆盖同批新素材，不把不明确的指代自动指向别人发的群历史图。
    if (ev._scratch.contextBatch?.events.some(e => e !== ev && e.sender?.qq === ev.sender.qq && hasMedia(e))) return
    ev._scratch.mediaFollowup = true
    if (/(?:他|她|别人|群友|其他人|@\d+)\s*(?:刚才|刚刚|之前)?发的/.test(text)) return note('问的是他人的素材，请对方引用原消息。')
    if (!rows.length) return note('近期没有可核实的' + names[kind] + '，需要查看时请对方引用或重发。')
    const hasForward = scratch['kernel:recent-forwards']?.get(qq)?.some(row =>
      Date.now() - row.at < mediaValue(bot.cfg, 'forwardFollowUpMin') * 60000)
    if ((!kind && hasForward) || (rows.length > 1 && !/最初|最开始|上一张|上一个视频|上一段视频|最后一个视频/.test(text))) {
      return note('同一人有多份候选素材，请对方引用具体消息，不要猜。')
    }
    const row = /最初|最开始/.test(text) ? rows[0] : rows.at(-1)
    const source = names[row.kind] + '消息' + row.messageId
    if (row.kind === 'video') {
      if (!video) return note('最近的是视频。若问的是图片，请确认具体来源。')
      return note(source + '，上下文缺画面时用 watch_read，message_id="' + row.messageId
        + '"，默认带图。可按序号填 frame 或按秒填 at_sec，以实际采样为准。')
    }
    const selected = new Set(Array.from(text.matchAll(/第([一二三四五六七八九十\d]+)张/g), m => ordinal(m[1])))
    if (!selected.size && row.count === 1) selected.add(1)
    if (!selected.size || [...selected].some(n => !(n >= 1 && n <= row.count))) {
      return note(source + '有' + row.count + '张图，请确认具体序号。')
    }
    const original = await loadQuotedMessage({ ...ev, replyToId: row.messageId,
      _scratch: { ...ev._scratch, quotedMessage: undefined } }, bot.onebot).catch(() => null)
    const author = original?.sender?.user_id ?? original?.user_id
    const body = original?.message?.message ?? original?.message
    const parsed = original && extractText(body?.length ? body : original.raw_message, bot.onebot.selfId)
    const slots = imageSlots(parsed?.rawSegments)
    if (!original || String(author) !== row.author || row.count !== slots.count || !enabled(ev.chatKey)) {
      return note(source + '未能重新核实，请重新引用或发送。')
    }
    for (const n of selected) {
      const index = slots.positions.indexOf(n)
      if (index < 0) { note(source + '第' + n + '张缺少地址，未读。'); continue }
      ev.images.push({ ...parsed.images[index], _followupLabel: source + '第' + n + '张',
        _mediaSource: { messageId: row.messageId, index, at: Number(original.time) * 1000 || row.at, qq: author,
          who: original.sender?.card || original.sender?.nickname || String(author) } })
    }
  }, { order: 48 })

  bot.on('before-turn', ev => {
    if (ev._scratch.mediaFollowup || !(ev.images?.length || ev.rawSegments?.some(seg => seg?.type === 'image')) || !normal(ev)) return
    const { chatKey, messageId } = ev
    const qq = String(ev.sender.qq)
    const rows = []
    const direct = imageSlots(ev.rawSegments)
    if (direct.count) rows.push(['own', messageId, qq, direct.count])
    const quote = imageSlots(ev._scratch.replyRawSegments)
    const from = ev.images.find(im => im._mediaSource)?._mediaSource
    if (quote.count && from) rows.push(['quote', ev.replyToId, from.qq, quote.count])
    if (!rows.length) return
    const epoch = bot.state.get(chatKey).replyEpoch
    const effects = ev._scratch.onConsumed ??= []
    effects.push(() => {
      if (bot.state.get(chatKey).replyEpoch !== epoch) return
      for (const row of rows) remember(chatKey, qq, ...row)
    })
  }, { order: 51 })
}
