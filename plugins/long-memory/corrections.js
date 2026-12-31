import { randomBytes } from 'node:crypto'
import { boundedNumber, userMentionsMemory } from './decay.js'

const proposalPattern = /^(?:你记错了|记忆纠错|更正记忆)[，,：:\s]+(.+)$/u
const confirmPattern = /^(确认|取消)更正\s+([a-f0-9]{6})$/i
export function isMemoryControl(text) {
  return /^\/memory(?:\s|$)/i.test(text) || proposalPattern.test(text) || confirmPattern.test(text) || text.startsWith('记忆更正预览 ')
}
const signature = m => JSON.stringify([m.scope, m.text, m.updatedAt, m.state, m.dueAt, m.memoryType, m.forgottenAt])

export function createCorrections({ bot, store, allowed }) {
  const pending = new Map()
  const visible = (ev, m) => m && m.scope === ev.chatKey && !m.forgottenAt && allowed(ev.chatKey)
  const done = ev => { ev.stopped = true; ev.stopReason = 'long-memory:correction' }

  async function handle(ev, action, value) {
    done(ev)
    const reply = text => bot.deliver(ev.chatKey, text, { noForward: true })
    const owner = String(bot.core?.adminQq || '')
    if (!owner || ev.sender?.isMaster !== true || String(ev.sender.qq) !== owner) return reply('这个命令只有主人能用')
    const key = ev.chatKey
    const now = Date.now()
    for (const [chat, row] of pending) if (now >= row.expires) pending.delete(chat)
    if (action === 'confirm' || action === 'cancel') {
      const row = pending.get(key)
      if (!row || row.owner !== owner || row.code !== value.toLowerCase()) return reply('没有匹配的更正，或确认码已过期')
      pending.delete(key)
      if (action === 'cancel') return reply('已取消这次记忆更正')
      const old = store.get(row.id)
      if (!visible(ev, old) || signature(old) !== row.signature) return reply('原记忆已变化或不可用，请重新核对')
      if (store.all().some(m => m.id !== row.id && visible(ev, m) && m.text === row.text)) return reply('同一聊天已有这条记忆，未写入重复内容')
      try { store.edit(row.id, { text: row.text }, { correctionMessageId: row.messageId }) }
      catch { return reply('记忆写入未确认，请先到控制台核对') }
      return reply(`已更正记忆 ${row.id}`)
    }

    pending.delete(key)
    const matches = store.all().filter(m => visible(ev, m) && userMentionsMemory(m, value))
    if (matches.length !== 1) return reply('无法唯一确定要更正的记忆。请说清原来的具体内容，或到控制台「记忆」核对。')
    const old = matches[0]
    const text = `主人说“${value}”`
    if (text.length > 500) return reply('更正内容过长，请缩短到 500 字以内')
    if (old.text === text) return reply('内容没有变化')
    const code = randomBytes(3).toString('hex')
    const seconds = Math.trunc(boundedNumber(bot.cfg.correctionConfirmSeconds, 120, 1, 3600))
    const row = { id: old.id, owner, text, code, messageId: ev.messageId, signature: signature(old), expires: now + seconds * 1000 }
    pending.set(key, row)
    if (pending.size > 64) pending.delete(pending.keys().next().value)
    try {
      const mention = ev.isGroup ? '并原生 @ 我' : ''
      return await reply(`记忆更正预览 ${old.id}\n原文 ${old.text}\n改为 ${text}\n${seconds} 秒内在这里发送「确认更正 ${code}」或「取消更正 ${code}」${mention}。`)
    } catch (error) {
      if (pending.get(key) === row) pending.delete(key)
      throw error
    }
  }

  bot.on('wake', async ev => {
    if (ev.stopped || !ev.wake || !ev.sender?.isMaster || (ev.isGroup && !ev.mentionedSelf)) return
    if (bot.cfg.chatCorrections !== true) return
    const text = String(ev.text || '').trim()
    const confirm = confirmPattern.exec(text)
    if (confirm) return handle(ev, confirm[1] === '确认' ? 'confirm' : 'cancel', confirm[2])
    const proposal = proposalPattern.exec(text)
    if (proposal && allowed(ev.chatKey)) return handle(ev, 'natural', proposal[1].trim())
  }, { order: 20 })
  return key => key == null ? pending.clear() : pending.delete(key)
}
