import fs from 'node:fs/promises'
import path from 'node:path'

// 从末尾逐块读到最新有效行。保留跨块的 UTF-8 字节，损坏的末行不能抹掉已知时间。
async function lastTimestamp(file) {
  const handle = await fs.open(file, 'r')
  try {
    let end = (await handle.stat()).size
    const block = Buffer.alloc(32768)
    let rest = [], lineBytes = 0
    while (end > 0) {
      const length = Math.min(block.length, end)
      end -= length
      const { bytesRead } = await handle.read(block, 0, length, end)
      let stop = bytesRead
      for (let i = bytesRead - 1; i >= -1; i--) {
        if (i >= 0 && block[i] !== 10) continue
        // 与留档队列的上限一致，损坏的超长行不整行载入内存。
        lineBytes += stop - i - 1
        if (lineBytes > 8 * 1024 * 1024) rest = []
        else if (stop > i + 1) rest.push(Buffer.from(block.subarray(i + 1, stop)))
        stop = i
        if (i === -1 && end > 0) continue
        lineBytes = 0
        if (!rest.length) continue
        const line = Buffer.concat(rest.reverse()).toString('utf8').trim()
        rest = []
        if (!line) continue
        try {
          const ts = Number(JSON.parse(line)?.ts)
          if (Number.isFinite(ts) && ts > 0) return ts
        } catch { /* 跳过截断行 */ }
      }
    }
    return 0
  } finally { await handle.close() }
}

export async function seedGroups({ pacing, state, onebot, log }) {
  for (const gid of pacing.allowedGroupIds?.() ?? []) {
    try {
      const messages = await onebot.groupHistory(gid, 1)
      const last = Array.isArray(messages) && messages.at(-1)
      if (!last) continue
      const chat = state.get(`group:${gid}`)
      const ts = Number(last.time) * 1000 || Date.now()
      chat.lastInboundAt = Math.max(chat.lastInboundAt || 0, ts)
      log.info(`[主动接话] 播种 ${gid}：最后一条消息 ${Math.round((Date.now() - chat.lastInboundAt) / 60000)} 分钟前`)
    } catch (e) { log.debug(`[主动接话] 播种失败 ${gid}: ${e.message}`) }
  }
}

export async function seedPrivate({ pacing, state, archive, archiveDir, log }) {
  const privateQqs = pacing.allowedPrivateQqs?.() ?? []
  if (!privateQqs.length) return
  await archive.flush()
  const names = await fs.readdir(archiveDir).catch(() => [])
  const files = new Map()
  for (const name of names) {
    const match = /^private_(\d+)\.jsonl(?:\.\d+)?$/.exec(name)
    if (!match) continue
    if (!files.has(match[1])) files.set(match[1], [])
    files.get(match[1]).push(name)
  }
  for (const qq of privateQqs) {
    let latest = 0
    for (const name of files.get(String(qq)) || []) {
      try { latest = Math.max(latest, await lastTimestamp(path.join(archiveDir, name))) }
      catch (error) { log.debug(`[主动接话] 私聊留档读取失败：${error.code || '未知原因'}`) }
    }
    const chat = state.get(`private:${qq}`)
    const old = chat.lastInboundAt
    if (!old) chat.lastInboundAt = latest || Date.now()
    const age = ts => ts ? `${Math.round((Date.now() - ts) / 60000)} 分钟前` : '空'
    log.info(`[主动接话] 播种 private:${qq}：${latest ? '留档' : '无历史，按开机起算'}`
      + `｜计划 ${age(latest)}｜旧 inbound ${age(old)}｜生效 inbound ${age(chat.lastInboundAt)}｜lastSendAt ${age(chat.lastSendAt)}`)
  }
}
