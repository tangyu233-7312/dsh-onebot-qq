import fs from 'node:fs'
import path from 'node:path'
import { hashOf } from './state.js'

// 人格核心由主人维护；学习器没有写入入口，也不接受聊天中的替换指令。
export function loadCore({ personaDir, workspaceDir, label, maxChars = 2400 }) {
  let name = String(label || '').trim()
  if (!name) {
    try { name = String(JSON.parse(fs.readFileSync(path.join(workspaceDir, '.persona.json'), 'utf8')).name || '').trim() } catch { /* 无当前人设 */ }
  }
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') return { ok: false, reason: '没有合法的当前人设' }
  const file = path.resolve(personaDir, name + '.md')
  if (!file.startsWith(path.resolve(personaDir) + path.sep)) return { ok: false, reason: '人设路径越界' }
  try {
    if (fs.statSync(file).size > 120000) return { ok: false, reason: '人设超过 120 KB，需主人整理' }
    const full = fs.readFileSync(file, 'utf8').trim()
    const match = /<!-- self-core:begin -->([\s\S]*?)<!-- self-core:end -->/.exec(full)
    const selected = match?.[1]?.trim()
    // 未维护核心的角色沿用完整正文；绝不把正文前几行当作人格摘要。
    const compact = Boolean(selected && selected.length <= maxChars)
    const text = compact ? selected : full
    if (!text) return { ok: false, reason: '当前人设为空' }
    return { ok: true, name, text, hash: hashOf(text), mode: compact ? 'core' : 'full',
      warning: compact ? '' : '未找到合规核心区，使用完整人设；可由主人维护 self-core 标记降低用量' }
  } catch (e) { return { ok: false, reason: '读取当前人设失败：' + e.message } }
}
