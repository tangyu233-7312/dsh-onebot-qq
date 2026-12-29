import { clipChars } from '../../kernel/format.js'
import { boundedNumber as num, hasTopic, memoryText } from './decay.js'

// 只为有承接关系的追问补线索。新问题本身能召回时仍以本句为准。
const continuation = /^(?:那?[它他她]|那?[这那](?:个|件|种|次|台|款|张|本|部|只|辆|套|份|里|些)|上(?:面|一)|刚才|刚刚|之前|然后呢|还有呢|接着说|继续讲|那怎么办|那能|那可以)/
const newTopic = /^(?:换个话题|另一个问题|说点别的)/

/** 仅保留主人当前普通私聊的有限条已读输入，永不写盘。 */
export function createPrivateRecall(bot, allowed) {
  let recent
  let generation = 0
  const currentSession = key => bot.dsh?.sessionOf?.(key)

  function clearContext(key) {
    if (key && key !== recent?.key && key !== `private:${bot.core.adminQq}`) return
    generation++
    recent = undefined
  }

  function onCompacted(sessionId) {
    // 宿主可能没有保留上次注入的内容；保留用户话题，允许再次检索最新版本。
    if (recent && sessionId === recent.sessionId) for (const row of recent.rows) row.versions = []
  }

  function prepare(ev, lines) {
    const key = ev.chatKey
    if (ev.wake?.kind !== 'private' || ev._scratch.awakeDelta || ev.isGroup || !ev.sender?.isMaster
      || key !== `private:${bot.core.adminQq}` || key !== `private:${ev.sender.qq}`
      || (ev.subType && ev.subType !== 'friend')) return
    const cfg = bot.cfg
    const text = memoryText(ev.rawText ?? ev.text)
    if (text.startsWith('/')) return
    const windowMs = num(cfg.privateRecallMinutes, 10, 0, 1440) * 60000
    const chars = num(cfg.privateRecallChars, 240, 1, 2000)
    const dedup = num(cfg.privateRecallDedup, 3, 0, 20)
    const count = Math.max(lines, dedup)
    const reset = newTopic.test(text)
    const now = Date.now()
    if (recent && (recent.key !== key || recent.sessionId !== currentSession(key))) clearContext()
    if (recent) recent.rows = recent.rows.filter(row => now - row.at < windowMs)
    const rows = reset ? [] : recent?.rows ?? []
    let fallback = ''
    if (ev.replyToId) {
      // 引用不可读或关闭引用检索时，不回退到其它话题。
      const body = memoryText(ev._scratch.quotedBody)
      if (cfg.privateRecallQuote !== false && hasTopic(body)) fallback = clipChars(body, chars)
    } else if (lines && continuation.test(text)) {
      fallback = rows.slice(-lines).map(row => row.text).filter(Boolean).join('\n')
    }
    const input = { fallback, versions: [] }
    if (!windowMs || !count) return input
    if (dedup) input.shown = new Map(rows.slice(-dedup).flatMap(row => row.versions))
    const epoch = generation
    const body = lines && hasTopic(text) ? clipChars(text, chars) : ''
    ;(ev._scratch.onConsumed ??= []).push(sessionId => {
      if (epoch !== generation || !sessionId || sessionId !== currentSession(key)
        || !allowed(key) || bot.cfg.injectEnabled === false) return
      if (reset || recent?.key !== key || recent.sessionId !== sessionId) recent = { key, sessionId, rows: [] }
      recent.rows.push({ at: Date.now(), text: body, versions: input.versions })
      if (recent.rows.length > count) recent.rows.splice(0, recent.rows.length - count)
    })
    return input
  }

  return { prepare, clearContext, onCompacted }
}
