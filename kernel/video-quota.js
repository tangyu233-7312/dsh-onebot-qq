// 附件与链接在同一个聊天里共享用量，各自用当前入口的上限判断。
export async function withVideoQuota(bot, ev, blocked, read) {
  const state = bot.state?.get?.(ev.chatKey) ?? {}
  const scratch = state._scratch ||= Object.create(null)
  const slot = scratch['video-read:quota'] ||= { users: new Map(), group: [] }
  const pending = slot.pending ||= new Set()
  const now = Date.now()
  const recent = t => t > now - 3600000
  slot.group = slot.group.filter(recent)
  for (const [id, times] of slot.users) {
    const kept = times.filter(recent)
    if (kept.length) slot.users.set(id, kept)
    else slot.users.delete(id)
  }

  const qq = Number(ev.sender?.qq) || 0
  const userMax = Number(bot.cfg?.perUserHour) || 0
  const groupMax = Number(bot.cfg?.perGroupHour) || 0
  let userUsed = slot.users.get(qq)?.length || 0
  for (const reservation of pending) if (reservation.qq === qq) userUsed++
  const groupUsed = slot.group.length + pending.size
  if (userMax > 0 && userUsed >= userMax) return blocked({ why: 'user', used: userUsed, max: userMax })
  if (groupMax > 0 && groupUsed >= groupMax) return blocked({ why: 'group', used: groupUsed, max: groupMax })

  // 下载期间先占名额，拿到可用帧才记账。保留原来的请求开始时间。
  const reservation = { qq }
  pending.add(reservation)
  try {
    return await read(() => {
      if (!pending.delete(reservation)) return
      const times = slot.users.get(qq) || []
      times.push(now)
      slot.users.set(qq, times)
      slot.group.push(now)
    })
  } finally {
    pending.delete(reservation)
  }
}
