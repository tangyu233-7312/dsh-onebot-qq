import fs from 'node:fs'
import path from 'node:path'

export function loadPersonaStamp({ personaDir, workspaceDir, label }) {
  let name = String(label || '').trim()
  if (!name) {
    try { name = String(JSON.parse(fs.readFileSync(path.join(workspaceDir, '.persona.json'), 'utf8')).name || '').trim() } catch { /* 无当前人设 */ }
  }
  if (!name || name.includes('/') || name.includes(String.fromCharCode(92)) || name === '.' || name === '..') return { ok: false, reason: '没有合法的当前人设' }
  const file = path.resolve(personaDir, name + '.md')
  if (!file.startsWith(path.resolve(personaDir) + path.sep)) return { ok: false, reason: '人设路径越界' }
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return { ok: false, reason: '当前人设不是普通文件' }
    if (stat.size === 0) return { ok: false, reason: '当前人设为空' }
    return { ok: true, name }
  } catch (e) { return { ok: false, reason: '读取当前人设失败：' + e.message } }
}
