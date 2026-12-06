// 账号共用经历不等于聊天原文共用。未知来源的旧记录只在主人家里可读。
export function visibleSelfRows(rows, { chatKey = '', adminQq = 0 } = {}) {
  if (Number(adminQq) > 0 && chatKey === `private:${Number(adminQq)}`) return rows
  return rows.flatMap(row => {
    if (row.chatKey && row.chatKey === chatKey) return [row]
    if (row.kind === 'watch' && ['self', 'timer'].includes(row.channel) && /^BV[0-9A-Za-z]+$/.test(String(row.bvid || ''))) {
      // 自主看过的公开视频可以成为共同自我；私下的感想、原因和人名不外传。
      return [{ ts: row.ts, at: row.at, kind: row.kind, what: row.what, where: '自己的活动', bvid: row.bvid, channel: row.channel }]
    }
    return []
  })
}
