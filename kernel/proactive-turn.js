import { createEvent, createTurnContext } from '../contracts.js'

export function createProactiveTurn({ kernel, conversation, proactiveContext, runTurn, getRuntime }) {
  const { dsh, awake, state, pipeline, log, pacing, replyTrace } = kernel
  // ── 主动接话：没入站也能起一轮候选（走正规管线语义，出站不 @ 不引用由 decorate 钩子硬挡） ──
  return async ({ chatKey, groupId, reason, humanMsgs, isGroup }) => {
    // 群聊 / 私聊都走这里：isGroup 由 pacing 传下来，
    // 缺省时按 chatKey 前缀推断（老的调用点只传 chatKey/groupId）
    const groupChat = isGroup != null ? !!isGroup : String(chatKey).startsWith('group:')
    const isPrivateChat = !groupChat
    const ev = createEvent({
      chatKey,
      isGroup: groupChat,
      groupId: groupChat ? groupId : null,
      messageId: null,
      // 主动轮的触发不是「某个人发的消息」，两种场景都不挂说话人前缀；
      // 私聊仍带上对方 QQ，让门禁 / 人设插件能认出「这是谁」，而不是一个匿名 0
      sender: { qq: isPrivateChat ? (Number(String(chatKey).slice(8)) || 0) : 0, name: '', card: null, isMaster: false },
      text: '', time: Date.now(),
    })
    ev.wake = { kind: 'proactive', reason }
    if (isPrivateChat) ev.wake.chatType = 'private'
    const traceId = replyTrace.begin(ev, ev.time)
    ev._scratch.traceId = traceId
    if (conversation.hasOpen(chatKey) || awake.isActive(chatKey) || pacing.pause.paused(chatKey)
      || (groupChat && !pacing.groupProactiveAllowed(groupId, reason))) {
      replyTrace.mark([traceId], 'suppressed', 'proactive_suppressed')
      return
    }
    replyTrace.mark([traceId], 'preparing', 'preparing')
    ev._scratch.silentFailure = true
    proactiveContext.prepare(ev, kernel.adminQq, humanMsgs)
    // 私聊没有「群上文」可拉（协议端也没有私聊历史接口）：上下文来自 DSH 会话本身，
    // 所以这里只对群拉上文，私聊直接跳过，别去调一个必然失败的接口。
    const runtime = getRuntime()
    const ctxCount = Number(runtime.outbound?.groupContextCount ?? runtime.groupContextCount ?? 5)
    if (groupChat && ctxCount > 0 && typeof dsh.fetchGroupContext === 'function') {
      try {
        const block = await dsh.fetchGroupContext(ev, ctxCount)
        if (block) ev.historyBlock = block.replace(/^\n+/, '')
      } catch (e) { log.warn(`[主动接话] 拉取群上文失败: ${e.message}`) }
    }
    try { await pipeline.prepare(ev) } catch (error) {
      replyTrace.mark([traceId], 'prepareFailed', 'preparation_failed')
      throw error
    }
    if (ev.stopped) {
      replyTrace.mark([traceId], 'skipped', 'skipped')
      return
    }
    replyTrace.mark([traceId], 'prepared', 'prepared')
    ev.turnCtx = createTurnContext(ev)
    // 2026-10-30：给工具留一个"这一轮是谁起的"的标记。
    // watch_video 靠它区分「它自己起的念头（占额度）」和「主人叫的（不占额度）——
    // 不给这个标记，工具只能一律当"对话里自己看"，就会出现
    // 「自己看了 2 个、主人叫了 1 个，可额度显示 3/7」的矛盾。
    ev.turnCtx._wakeKind = ev.wake?.kind || 'proactive'
    log.info('[主动接话] 候选入站 → 交模型判断接不接')
    return state.serialize(ev.chatKey, () => {
      if (pacing.pause.paused(chatKey) || (groupChat && !pacing.groupProactiveAllowed(groupId, reason))) {
        replyTrace.mark([traceId], 'suppressed', 'proactive_suppressed')
        return
      }
      return runTurn(ev)
    })
  }
}
