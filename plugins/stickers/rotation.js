import fs from 'node:fs'
import path from 'node:path'

const RECENT_LIMIT = 30

// 只保留本聊天最近确认发送的编号。并行挑选时先避开还在发送的图。
export function reserveSticker(state, dir, items, query) {
  const scratch = state._scratch ||= Object.create(null)
  const { recent, pending } = scratch['stickers:rotation'] ||= { recent: [], pending: new Set() }
  const q = String(query || '').trim()
  const pointed = /^#?(\d{1,4})$/.exec(q)
  const available = items.filter(item => item?.file && !item.blocked && Number.isSafeInteger(item.id))
  let pool = available
  if (pointed) pool = available.filter(item => item.id === Number(pointed[1]))
  else if (q && q !== '随机' && q !== '随便') {
    const tagged = available.filter(item => Array.isArray(item.tags) && item.tags.includes(q))
    if (tagged.length) pool = tagged
  }

  const busy = new Set(Array.from(pending, entry => entry.id))
  // 尚未使用的图随机挑。小图库全部用过后优先上次发送时间最早的。
  const rank = id => busy.has(id) ? -1 : (recent.indexOf(id) + 1 || RECENT_LIMIT + 1)
  const candidates = pool.map(item => ({ item, priority: rank(item.id), tie: Math.random() }))
  candidates.sort((a, b) => b.priority - a.priority || a.tie - b.tie)
  for (const { item } of candidates) {
    const file = path.join(dir, item.file)
    if (!fs.existsSync(file)) continue
    const reservation = { id: item.id }
    pending.add(reservation)
    return {
      ok: true, id: item.id, path: file, tags: item.tags || [], untagged: !item.tagged,
      finish(sent) {
        if (!pending.delete(reservation) || !sent) return
        const last = recent.indexOf(item.id)
        if (last >= 0) recent.splice(last, 1)
        recent.unshift(item.id)
        if (recent.length > RECENT_LIMIT) recent.pop()
      },
    }
  }
  return { ok: false, reason: '没合适的' }
}
