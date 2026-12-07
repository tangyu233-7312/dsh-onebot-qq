/** 插件内部的可信文件来源账本；路径白名单由调用插件另行执行。 */
import fs from 'node:fs'
import path from 'node:path'
import { readJsonFile, writeJsonFileSync } from '../../platform/atomic.js'
import { isInsidePath } from '../../platform/paths.js'

export function isWithinRealDirectory(file, dir) {
  if (!dir) return false
  try { return isInsidePath(fs.realpathSync(dir), fs.realpathSync(file)) } catch { return false }
}

const CHAT = /^(group|private):\d{1,12}$/
const keyOf = file => process.platform === 'win32' ? file.toLowerCase() : file
const sameFile = (row, st) => row && row.bytes === st.size && row.mtime === st.mtimeMs && row.ctime === st.ctimeMs

export function createSourceAccess(dataDir) {
  const indexFile = dataDir ? path.join(String(dataDir), 'state', 'content-sources.json') : ''
  let cache = null, stamp = ''
  function load(strict = false) {
    if (!indexFile) { if (strict) throw new Error('数据目录不可用，不能登记文件来源'); return { records: {} } }
    try {
      const st = fs.statSync(indexFile)
      const next = [st.size, st.mtimeMs, st.ino].join(':')
      if (cache && next === stamp) return cache
      const value = readJsonFile(indexFile)
      if (value?.version !== 1 || !value.records || typeof value.records !== 'object' || Array.isArray(value.records)) throw new Error('文件来源账本格式不正确')
      cache = value; stamp = next
      return value
    } catch (e) {
      if (e.code !== 'ENOENT' && strict) throw e
      cache = null; stamp = ''
      return { version: 1, records: {} }
    }
  }
  return {
    remember(file, chatKey) {
      if (!CHAT.test(String(chatKey || ''))) throw new Error('缺少可信 QQ 会话，不能登记文件来源')
      const real = fs.realpathSync(file), st = fs.statSync(real)
      if (!st.isFile()) throw new Error('来源对象必须是普通文件')
      const db = load(true), key = keyOf(real), prior = db.records[key]
      const chats = sameFile(prior, st) && Array.isArray(prior.chats) ? prior.chats.filter(x => CHAT.test(x)) : []
      if (chats.includes(chatKey)) return
      db.records[key] = { bytes: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs, chats: [...chats, chatKey] }
      writeJsonFileSync(indexFile, db, { mode: 0o600 })
      cache = null; stamp = ''
    },
    allows(file, turn) {
      if (turn?.isMaster === true) return true
      if (!CHAT.test(String(turn?.chatKey || ''))) return false
      try {
        const real = fs.realpathSync(file), st = fs.statSync(real), row = load().records[keyOf(real)]
        return st.isFile() && sameFile(row, st) && Array.isArray(row.chats) && row.chats.includes(turn.chatKey)
      } catch { return false }
    },
  }
}
