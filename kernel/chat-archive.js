import fs from 'node:fs/promises'
import path from 'node:path'
import { setImmediate } from 'node:timers/promises'

// Only chat archives use this best-effort queue. Budgets, alarms and memory commits stay synchronous.
export function createChatArchive(config, log = console, { maxRows = 4096, maxBytes = 8 * 1024 * 1024 } = {}) {
  let closed = false, pending = null, tail = Promise.resolve(), lastWarning = 0
  const stats = { queued: 0, bytes: 0, written: 0, failed: 0, refused: 0 }

  function warn(reason) {
    const now = Date.now()
    if (lastWarning && now - lastWarning < 60000) return
    lastWarning = now
    log.warn?.(`[聊天留档] ${reason}，本次运行写入失败 ${stats.failed} 条，未入队 ${stats.refused} 条`)
  }

  async function writeBatch(batch) {
    pending = null
    const files = batch.files.entries()
    async function writeFiles() {
      for (const [file, lines] of files) {
        try {
          await fs.mkdir(path.dirname(file), { recursive: true })
          await fs.appendFile(file, lines.join(''), { mode: 0o600 })
          stats.written += lines.length
        } catch {
          // A partial write is possible. Repeating the whole batch would duplicate prior lines.
          stats.failed += lines.length
          warn('写入未确认，请检查留档目录权限和磁盘空间')
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, batch.files.size) }, writeFiles))
    stats.queued -= batch.count
    stats.bytes -= batch.bytes
  }

  function archive(chatKey, record) {
    if (!config.enabled || !config.dir) return false
    const key = String(chatKey)
    if (closed || !/^(group|private):\d+$/.test(key)) {
      stats.refused++
      warn(closed ? '服务已关闭' : '聊天标识无效')
      return false
    }
    let line
    try { line = JSON.stringify(record) + '\n' } catch {
      stats.failed++
      warn('记录无法序列化')
      return false
    }
    const size = Buffer.byteLength(line)
    if (stats.queued >= maxRows || stats.bytes + size > maxBytes) {
      stats.refused++
      warn('留档积压或单条记录超限')
      return false
    }
    // Capture both the destination and the serialized event before any hot reload or mutation.
    const file = path.join(String(config.dir), key.replace(':', '_') + '.jsonl')
    if (!pending) {
      const batch = pending = { files: new Map(), count: 0, bytes: 0 }
      tail = tail.then(() => setImmediate()).then(() => writeBatch(batch))
    }
    if (!pending.files.has(file)) pending.files.set(file, [])
    pending.files.get(file).push(line)
    pending.count++
    pending.bytes += size
    stats.queued++
    stats.bytes += size
    return true
  }

  // A reader waits for its own watermark. Continuous later traffic cannot starve it.
  archive.flush = () => tail
  archive.close = () => { closed = true; return tail }
  archive.status = () => ({ enabled: Boolean(config.enabled), ...stats })
  return archive
}
