// 每个目标只接受本人私聊或指定群中的一个成员。称呼不替代真实身份。
export function addressBook(raw) {
  if (typeof raw !== 'string' || raw.length > 64000) throw new Error('称呼格式不正确或内容过长')
  const book = new Map()
  for (const [i, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    const row = /^(private|group:[1-9]\d{3,11}) ([1-9]\d{3,11}) (.+)$/u.exec(line)
    if (!row || row[3].trim() !== row[3] || [...row[3]].length > 24
        || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]【】<>@{}]/u.test(row[3])) {
      throw new Error(`第 ${i + 1} 条称呼无效，请核对号码和称呼（最多 24 字，不能包含换行或指令标记）`)
    }
    const key = row[1] + ' ' + row[2]
    if (book.has(key)) throw new Error(`第 ${i + 1} 条与已有对象重复，请直接修改原称呼`)
    book.set(key, row[3])
  }
  return book
}

export function installAddresses(bot) {
  let previous, book
  bot.on('before-turn', ev => {
    if (bot.cfg.enabled === false || !ev.sender?.qq || !ev.wake
        || ['proactive', 'alarm', 'welcome'].includes(ev.wake.kind)) return
    const raw = bot.cfg.addresses
    if (raw !== previous) {
      previous = raw
      book = null
      try { if (raw) book = addressBook(raw) }
      catch { bot.log.warn('称呼列表无效，已停用。请在控制台核对称呼。') }
    }
    if (!book) return
    const user = String(ev.sender.qq)
    if (ev.isGroup ? ev.chatKey !== 'group:' + ev.groupId
      : ev.chatKey !== 'private:' + user || (ev.subType && ev.subType !== 'friend')) return
    const name = book.get((ev.isGroup ? ev.chatKey : 'private') + ' ' + user)
    if (name) ev.hint.push(`本聊天可称${ev.isGroup ? user : '对方'}为${JSON.stringify(name)}。`)
  }, { order: 90 })
}
