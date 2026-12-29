// 只识别实例数据，不能把 plugins/long-memory 下的源码一起排除。
function isMemoryFile(name) {
  return /(?:^|\/)(?:memories\.jsonl?(?:[.-][^/]*)?|(?:private|group)_\d+\.jsonl|(?:\.organize-pending|\.revisions|qq_chat)\/.*)$/i.test(name.replaceAll('\\', '/'))
}

// 路径检查必须先于扩展名过滤和 Git 内容去重。实例文件即使为空也不能发布。
export function instanceFileRule(name) {
  const file = name.replaceAll('\\', '/')
  if (/(?:^|\/)config-profiles\.json(?:$|\.)/i.test(file)) {
    return ['private:config-profiles', '个人方案及备份不能发布']
  }
  if (isMemoryFile(file)) return ['private:memory-file', '记忆库、修订、待提交批次和聊天留档不得发布']
  if (/^sidecar\/cookies[^/]*\.txt$/i.test(file)) return ['credential:cookie-file', '侧车 Cookie 文件属于实例数据']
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
