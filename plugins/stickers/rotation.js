import fs from 'node:fs'
import path from 'node:path'

const RECENT_LIMIT = 30
// 只有独立库核准后生成的内存候选带这个标记。固定库 JSON 不能指定第二个读取目录。
export const ORIGINAL = Symbol('approved-original')

// 清单、提示和实际发送使用同一份候选定义。先按内存字段过滤，再按需检查磁盘。
export function stickerCandidate(item) {
  return ((Number.isSafeInteger(item?.id) && item.id > 0) || !!item?.[ORIGINAL]) && !item.blocked
    && typeof item.file === 'string' && item.file.length > 0 && !/[\\/\0]/.test(item.file)
}

export function stickerExists(dir, item) {
  if (!stickerCandidate(item)) return false
  try { return fs.lstatSync(path.join(item[ORIGINAL] || dir, item.file), { throwIfNoEntry: false })?.isFile() === true }
  catch { return false }
}

// 只保留本聊天最近确认发送的编号。并行挑选时先避开还在发送的图。
export function reserveSticker(state, dir, items, query, favorites = new Set()) {
  const scratch = state._scratch ||= Object.create(null)
  const { recent, pending } = scratch['stickers:rotation'] ||= { recent: [], pending: new Set() }
  const q = String(query || '').trim()
  const pointed = /^#?(\d+|A[0-9A-F]{8})$/i.exec(q)
  // 原创图只参加明确点名或标签命中的挑选，随机兜底仍然只从固定库出。
  const available = items.filter(item => stickerCandidate(item) && (!item[ORIGINAL] || pointed || item.tags.includes(q)))
  let pool = available
  if (pointed) {
    const id = /^a/i.test(pointed[1]) ? pointed[1].toUpperCase() : Number(pointed[1])
    pool = available.filter(item => item.id === id)
  } else if (q && q !== '随机' && q !== '随便') {
    const tagged = available.filter(item => Array.isArray(item.tags) && item.tags.some(tag => String(tag).trim() === q))
    if (tagged.some(item => stickerExists(dir, item))) pool = tagged
  }

  const busy = new Set(Array.from(pending, entry => entry.id))
  // 尚未使用的图随机挑。小图库全部用过后优先上次发送时间最早的。
  const rank = id => busy.has(id) ? -1 : (recent.indexOf(id) + 1 || RECENT_LIMIT + 1)
  // 每张常用图相当于拿两个签。只影响同优先级的随机选择，不突破轮换、点名和在途保护。
  const candidates = pool.map(item => {
    const weight = item[ORIGINAL] ? item.weight : favorites.has(item.id) ? 2 : 1
    const draw = Math.random()
    return { item, priority: rank(item.id), tie: weight === 1 ? draw : 1 - (1 - draw) ** (1 / weight) }
  })
  candidates.sort((a, b) => b.priority - a.priority || a.tie - b.tie)
  for (const { item } of candidates) {
    if (!stickerExists(dir, item)) continue
    const file = path.join(item[ORIGINAL] || dir, item.file)
    const reservation = { id: item.id }
    pending.add(reservation)
    return {
      ok: true, id: item.id, path: file, tags: item.tags || [], untagged: !item.tagged,
      ...(item[ORIGINAL] ? { originalRevision: item.revision } : {}),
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
