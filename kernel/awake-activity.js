const ACTIVITIES = new Map([
  ['watch_video', '观看视频'], ['watch_now', '观看视频'], ['watch_read', '回看视频'],
  ['generate_image', '生成图片'], ['sing', '唱歌'], ['speak', '发送语音'], ['send_sticker', '发送表情'],
  ['send_message', '发送消息'], ['post_qzone', '发布空间'], ['read_file', '读取文件'],
  ['browse_groups', '浏览群聊'], ['read_persona', '读取人设'],
])

// Keep only fixed activity labels and counters. A completed tool need not mean QQ received a message.
export function createAwakeActivity() {
  const running = new Map()
  const history = []
  function record(chatKey, action, result) {
    history.unshift({ at: Date.now(), chatKey, action, result })
    if (history.length > 30) history.pop()
  }
  function finish(entry, reason) {
    running.delete(entry.epoch)
    record(entry.chatKey, '自由时间', reason)
  }
  async function trackTool(turn, name, execute) {
    if (!turn?.awakeEpoch || ['start_awake', 'wait_for_events', 'end_awake'].includes(name)) return execute()
    const { awakeEpoch: epoch, chatKey } = turn
    const tools = running.get(epoch) || new Set()
    const item = { label: ACTIVITIES.get(name) || '使用工具' }
    tools.add(item)
    running.set(epoch, tools)
    let result = 'failed'
    try {
      const value = await execute()
      if (value?.cancelled) result = 'cancelled'
      else if (value?.ok !== false && !value?.isError) result = value?.accepted ? 'accepted' : 'completed'
      return value
    } finally {
      if (running.get(epoch) === tools) {
        tools.delete(item)
        if (!tools.size) running.delete(epoch)
        record(chatKey, item.label, result)
      }
    }
  }
  function dashboard(rows, budget) {
    const active = rows.filter(row => row.active).map(row => {
      const { chatKey, epoch, startedAt, expiresAt, queued, admitted, consumed, waiting } = row
      const labels = [...new Set(Array.from(running.get(epoch) || [], tool => tool.label))]
      return { chatKey, epoch, startedAt, expiresAt, remainingMinutes: row.remainingMinutes, queued, admitted, consumed,
        idleWakeAt: row.idleWakeAt, activity: labels.join('、') || (row.idleWakeAt ? '休息中' : waiting ? '等待消息' : '活动中') }
    })
    return { active, budget, history: history.map(row => ({ ...row })) }
  }
  return { finish, trackTool, dashboard }
}
