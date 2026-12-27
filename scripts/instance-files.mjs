// 只识别实例数据，不能把 plugins/long-memory 下的源码一起排除。
export function isMemoryFile(name) {
  return /(?:^|\/)(?:memories\.jsonl?(?:[.-][^/]*)?|(?:private|group)_\d+\.jsonl|(?:\.organize-pending|\.revisions|qq_chat)\/.*)$/i.test(name.replaceAll('\\', '/'))
}

// 导出可被任意改名。只检查文件形状，不向诊断信息传递正文。
export function isMemoryExport(text) {
  const body = text.trimStart()
  if (/^# 长期记忆导出\s+共 \d+ 条/m.test(body)) return true
  if (!body.startsWith('[') && !body.startsWith('{')) return false
  if (!body.includes('"sourceMsgIds"') && !body.includes('"memoryType"')) return false
  try {
    const value = JSON.parse(body)
    const rows = Array.isArray(value) ? value : value?.memories
    return Array.isArray(rows) && rows.some(row => typeof row?.text === 'string'
      && /^(private|group):\d+$/.test(row.scope) && (row.memoryType || Array.isArray(row.sourceMsgIds)))
  } catch {
    return false
  }
}
