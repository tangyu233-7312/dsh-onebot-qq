/** 插件内部的可信文件来源账本；路径白名单由调用插件另行执行。 */
import fs from 'node:fs'
import path from 'node:path'
import { readJsonFile, writeJsonFileSync } from '../../platform/atomic.js'
import { isInsidePath } from '../../platform/paths.js'

export function isWithinRealDirectory(file, dir) {
  if (!dir) return false
  try { return isInsidePath(fs.realpathSync(dir), fs.realpathSync(file)) } catch { return false }
}

export const originalsDir = dataDir => dataDir && path.join(String(dataDir), 'qq-original-stickers')

// 独立库只走逐图审批、原会话和投递前校验。普通工具、共享目录和主人身份均不授予其使用权。
export function reservedOriginal(file, dataDir) {
  const dir = originalsDir(dataDir)
  if (!dir || !fs.existsSync(dir)) return false
  try {
    if (isInsidePath(dir, file)) return true
    const st = fs.statSync(file)
    if (st.nlink <= 1) return false
    // 仅当外部候选是硬链接时核实文件身份，不因图库里其他合法硬链接误伤。
    const entries = fs.readdirSync(dir)
    if (entries.length > 128) return true
    return entries.some(name => {
      const entry = fs.lstatSync(path.join(dir, name))
      return entry.dev === st.dev && entry.ino === st.ino
    })
  } catch { return true }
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
    allows(file, turn, shared = false) {
      if (reservedOriginal(file, dataDir)) return false
      if (shared === true || turn?.isMaster === true) return true
      if (!CHAT.test(String(turn?.chatKey || ''))) return false
      try {
        const real = fs.realpathSync(file), st = fs.statSync(real), row = load().records[keyOf(real)]
        return st.isFile() && sameFile(row, st) && Array.isArray(row.chats) && row.chats.includes(turn.chatKey)
      } catch { return false }
    },
  }
}
