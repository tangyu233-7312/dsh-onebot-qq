/** 按群和 QQ 独立计时。没有新消息就不发起对话。 */
export function createConversationWindow({ config, clock = Date.now, log = console }) {
  const windows = new Map()
  const buffers = new Map()
  const epochs = new Map()
  let generation = Symbol()
  const epochOf = chat => epochs.get(chat) ?? generation
  let stopped = false
  const keyOf = (chat, user) => `${chat}/${user}`
  const settings = () => config?.() || {}
  // groupFollowUpMs 历史上以毫秒存储，gate-wake.migrateConfig 已统一为秒。
  const duration = () => {
    const c = settings()
    if (c.enabled === false) return 0
    const sec = Number(c.groupFollowUpMs ?? 60)
    if (!Number.isFinite(sec) || sec <= 0) return 0
    return Math.round(Math.min(sec, 600) * 1000)
  }
  function activeWindow(key, now = clock()) {
    const window = windows.get(key)
    if (window && window.until <= now) windows.delete(key)
    else return window
  }

  // 按群限频，普通未唤醒消息不写日志。
  const LOG_GAP_MS = 30000
  const lastLogAt = new Map()
  function diag(chatKey, msg) {
    try {
      const k = String(chatKey || '')
      const t = clock()
      const last = lastLogAt.get(k) || 0
      if (t - last < LOG_GAP_MS) return
      lastLogAt.set(k, t)
      log.info(`[接话窗口] ${msg}`)
    } catch { /* 日志失败绝不影响主流程 */ }
  }

  function open(chat, user, cached = {}) {
    const ms = duration()
    if (stopped || !ms || !String(chat).startsWith('group:') || !/^\d+$/.test(String(user))) return
    const key = keyOf(chat, user)
    // 刷新移到队尾，触及上限时先移除过期项，再淘汰最久未刷新的窗口。
    windows.delete(key)
    windows.set(key, { until: clock() + ms, ...cached })
    if (windows.size > 2000) {
      const now = clock()
      for (const k of windows.keys()) activeWindow(k, now)
      if (windows.size > 2000) windows.delete(windows.keys().next().value)
    }
    diag(chat, `开窗口 ${key} ${Math.round(ms / 1000)}s`)
  }
  function capture(ev) {
    if (stopped || !duration() || !ev?.isGroup || ev.wake || ev.stopped) return false
    const key = keyOf(ev.chatKey, ev.sender?.qq)
    const window = activeWindow(key)
    if (!window) return false
    ev.wake = { kind: 'followup' }
    ev._scratch.followUpEpoch = epochOf(ev.chatKey)
    if (!ev.replyToId && window.replyToId) ev.replyToId = window.replyToId
    if (window.images?.length) ev.images.push(...window.images)
    // 纯呼名携带的引用和图片只传给第一条补充。
    delete window.replyToId
    delete window.images
    const left = Math.max(0, Math.round((window.until - clock()) / 1000))
    diag(ev.chatKey, `命中 ${key}（剩 ${left}s）→ 进模型由它判断是否接话`)
    return true
  }
  function current(ev) {
    if (stopped || !duration()) return false
    // 资格按收到时判定。准备期间自然过期仍可提交，重置或重载才失效。
    return ev?._scratch?.followUpEpoch === epochOf(ev?.chatKey)
  }
  async function flush(chat, user) {
    const key = keyOf(chat, user)
    const slot = buffers.get(key)
    if (!slot) return
    buffers.delete(key)
    clearTimeout(slot.timer)
    const events = slot.events.filter(current)
    if (events.length) await slot.run(events)
  }
  function submit(ev, run) {
    if (!current(ev)) return
    const key = keyOf(ev.chatKey, ev.sender.qq)
    const slot = buffers.get(key) || { events: [], firstAt: clock(), run, timer: null }
    slot.events.push(ev)
    slot.run = run
    clearTimeout(slot.timer)
    const cfg = settings()
    const configured = Number(cfg.followUpDebounceMs ?? 1000)
    const limit = Number(cfg.followUpMaxWaitMs ?? 3000)
    const max = Number.isFinite(limit) ? Math.min(15000, Math.max(0, limit)) : 3000
    const wait = Math.min(Number.isFinite(configured) ? configured : 1000, max - (clock() - slot.firstAt))
    buffers.set(key, slot)
    if (wait <= 0) return flush(ev.chatKey, ev.sender.qq)
    slot.timer = setTimeout(() => {
      flush(ev.chatKey, ev.sender.qq).catch((e) => log.error(`[接话窗口] ${e.stack || e.message}`))
    }, wait)
    slot.timer.unref?.()
  }
  function hasOpen(chat, user) {
    if (stopped || !duration()) return false
    if (user != null) return !!activeWindow(keyOf(chat, user))
    const prefix = `${chat}/`
    for (const key of buffers.keys()) if (key.startsWith(prefix)) return true
    const now = clock()
    for (const key of windows.keys()) if (key.startsWith(prefix) && activeWindow(key, now)) return true
    return false
  }
  // 叫停待答的补充保留接话窗口，重置才关闭。
  function takePending(chat) {
    const prefix = chat == null ? '' : `${chat}/`
    const events = []
    for (const [key, slot] of buffers) if (key.startsWith(prefix)) {
      clearTimeout(slot.timer)
      events.push(...slot.events)
      buffers.delete(key)
    }
    return events
  }
  function clear(chat) {
    if (chat != null) epochs.set(chat, Symbol())
    else { generation = Symbol(); epochs.clear(); lastLogAt.clear() }
    const prefix = chat == null ? '' : `${chat}/`
    for (const key of windows.keys()) if (key.startsWith(prefix)) windows.delete(key)
    takePending(chat)
  }
  function noteWake(ev) {
    if (!ev.isGroup || settings().followUpRefresh === 'reply') return
    const kind = ev.wake?.kind
    // 宽松群里没 @ 的普通消息也可能被标成 at，不能把这类消息当成明确唤醒。
    if ((kind === 'at' && ev.mentionedSelf) || kind === 'keyword' || kind === 'quote') {
      open(ev.chatKey, ev.sender?.qq)
    }
  }
  function noteReply(rec) {
    if (!['reply', 'both'].includes(settings().followUpRefresh)) return
    const turn = rec.turnCtx
    const skip = (why) => {
      const where = rec.target || turn?.chatKey || '-'
      diag(where, `未续期（${why}）`)
    }
    if (!rec.conversationReply) return skip('这条不是对话回复（可能是内部 [不发] 或媒体）')
    if (!turn) return skip('拿不到本轮上下文 turnCtx')
    if (turn._submissionFailed) return skip('本轮提交失败')
    if (!turn.isGroup) return undefined // 私聊没有窗口，静默即可
    if (!['at', 'quote', 'keyword', 'followup'].includes(turn.wakeKind)) return skip(`wakeKind=${turn.wakeKind} 不在可续期范围`)
    if (!duration()) return skip('窗口已关闭（groupFollowUpMs=0 或插件停用）')
    if (!Array.isArray(turn.participants) || !turn.participants.length) return skip('本轮没有可识别的参与者')
    // 选择按回复续期时，只有已送达的对话回复有效。
    if (turn.chatKey && rec.target !== turn.chatKey) return
    const focus = rec.replyTo != null ? turn._replyAuthors?.get(String(rec.replyTo)) : null
    for (const qq of focus ? [focus] : turn.participants) open(rec.target, qq)
    return undefined
  }
  return { open, capture, current, submit, flush, takePending, hasOpen, clear, noteWake, noteReply,
    pendingBatches: () => buffers.size,
    stop() { stopped = true; clear() },
  }
}
