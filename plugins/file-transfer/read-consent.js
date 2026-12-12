/** 文件读取须本轮原生引用；群聊还须同条原生 @，私聊本身直接唤醒。 */
import fs from 'node:fs'

export function hasQuotedFileRequest(ev, selfId) {
  if (!ev?.replyToId) return false
  if (ev.isGroup !== true && /^private:\d{1,12}$/.test(String(ev.chatKey || ''))) return true
  return Boolean(selfId != null && ev.mentionedSelf === true
    && ev.rawSegments?.some(segment => segment?.type === 'at'
      && String(segment.data?.qq) === String(selfId)))
}

export function fileReadIdentity(file) {
  const real = fs.realpathSync(file), st = fs.statSync(real)
  if (!st.isFile()) throw new Error('读取许可对象必须是普通文件')
  return { path: real, bytes: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs }
}

export function hasCurrentFileGrant(file, turn) {
  if (!turn?.chatKey || turn._finished) return false
  const now = fileReadIdentity(file)
  return Array.isArray(turn.fileReadGrants) && turn.fileReadGrants.some(grant =>
    grant.chatKey === turn.chatKey && grant.messageId != null && grant.replyToId != null
    && (grant.expiresAt == null || grant.expiresAt > Date.now())
    && grant.files?.some(row => row.path === now.path && row.bytes === now.bytes
      && row.mtime === now.mtime && row.ctime === now.ctime))
}
