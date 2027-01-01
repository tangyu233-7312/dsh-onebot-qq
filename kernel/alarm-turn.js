import { createEvent, createTurnContext } from '../contracts.js'

export function createAlarmTurns({ ctx, kernel, turns, runTurn, promptText, getRuntime }) {
  const { dsh, awake, state, pipeline, log } = kernel
  const { runningSessions, hasPendingTurn } = turns
  const detachedAlarms = new Map()
  async function runDetachedAlarm(ev, alarm) {
    const created = await ctx.sessionController.create({ cwd: kernel.paths.workspaceDir,
      agentPreset: getRuntime().dsh.agentPreset || 'qq-chat' })
    const sid = String(created.sessionId)
    kernel.scopedSessions.set(sid, { label: '自由时间到期提醒',
      tools: new Set(kernel.shared.alarms.needsText(ev.turnCtx)
        ? ['read_persona', 'send_message'] : ['read_persona', 'send_message', 'speak']),
      external: { names: new Set(), calls: new Set(), inFlight: new Set(), used: 0, maxCalls: 0,
        deniedReason: '提醒会话只允许读取人设及向原会话发送提醒' } })
    ev._scratch.sessionOverride = sid
    let timer
    const off = dsh.onTurnEnd(sid, () => {
      clearTimeout(timer); off(); detachedAlarms.delete(sid)
      const scope = kernel.scopedSessions.get(sid)
      if (scope) scope.closed = true
      const parent = dsh.sessions.get(alarm.chatKey)
      if (parent && awake.isActive(parent)) {
        const note = createEvent({ chatKey: alarm.chatKey, isGroup: ev.isGroup, groupId: ev.groupId,
          sender: { qq: 0, name: '内部闹钟状态', isMaster: false },
          text: '内部状态：闹钟 ' + alarm.id + ' 的独立提醒处理已结束；实际是否发出以闹钟账本为准。' })
        note._scratch.awakeNormalWake = null
        awake.capture(note)
      }
      void dsh.archive(sid).catch(error => log.warn('提醒任务归档失败：' + error.message))
    })
    timer = setTimeout(() => { void dsh.cancel(sid).finally(() => { off(); detachedAlarms.delete(sid)
      const scope = kernel.scopedSessions.get(sid); if (scope) scope.closed = true
      void dsh.archive(sid, { stopActivity: true }).catch(() => {})
    }) }, Math.max(30000, Number(kernel.shared.alarms?.settings().waitMs) || 180000))
    timer.unref?.()
    detachedAlarms.set(sid, { timer, off })
    await runTurn(ev)
  }

  // ── 闹钟：内部事件而非伪造人类入站，不运行旁路采集或命令解析。 ──
  const runAlarmTurn = async (alarm) => state.serialize(alarm.chatKey, async () => {
    const valid = () => kernel.shared.alarms?.valid(alarm.id, alarm.version, alarm.chatKey)
    if (!valid()) return { ok: false, blocked: true, reason: '闹钟已取消、修改或暂停' }
    const sid = dsh.sessions.get(alarm.chatKey)
    const detached = sid && awake.isActive(sid)
    if (!detached && sid && (runningSessions.has(String(sid)) || hasPendingTurn(alarm.chatKey))) {
      return { ok: false, deferred: true, reason: '当前会话正在处理或等待用户消息，稍后再唤醒' }
    }
    const group = alarm.chatKey.startsWith('group:')
    const ev = createEvent({ chatKey: alarm.chatKey, isGroup: group,
      groupId: group ? Number(alarm.chatKey.slice(6)) : null, messageId: null,
      sender: { qq: group ? Number(alarm.ownerQq) : Number(alarm.chatKey.slice(8)), name: '', card: null, isMaster: false },
      text: '', time: Date.now(), subType: group ? 'normal' : 'friend' })
    ev.wake = { kind: 'alarm', reason: '持久闹钟到点' }
    ev._scratch.silentFailure = true
    ev._scratch.turnExtras = { alarmId: alarm.id, alarmVersion: alarm.version,
      alarmOwnerQq: alarm.ownerQq, alarmDepth: Number(alarm.depth || 0) + 1 }
    for (const guard of pipeline.stages.get('pre-gate') || []) {
      try { await guard.fn(ev) } catch (e) { log.warn('[闹钟] 门禁失败：' + e.message); return { ok: false, blocked: true, reason: '门禁校验失败' } }
      if (ev.stopped) return { ok: false, blocked: true, reason: ev.stopReason || '当前门禁拦截' }
    }
    ev.sender.isMaster = false
    const hint = promptText('alarm.wake', { id: alarm.id, due: new Date(alarm.dueAt).toISOString(),
      now: new Date().toISOString(), note: JSON.stringify(alarm.note), owner: alarm.ownerQq })
    if (!hint) return { ok: false, blocked: true, reason: '闹钟唤醒提示词为空' }
    ev.hint.push(hint)
    const reminder = { ...ev._scratch.turnExtras, chatKey: alarm.chatKey }
    if (kernel.shared.alarms.needsMention(reminder)) {
      ev.hint.push('[本群提醒请用 send_message 发送一条完整文字，系统会自动 @ 请求者。]')
    } else if (kernel.shared.alarms.quoteFor(reminder)) {
      ev.hint.push('[用 send_message 发一条能独立看懂的文字提醒。系统会尝试引用原消息，无需填消息号。]')
    }
    await pipeline.prepare(ev)
    if (ev.stopped || !valid()) return { ok: false, blocked: true, reason: '准备期间闹钟已失效或门禁拦截' }
    ev.turnCtx = createTurnContext(ev)
    if (detached) await runDetachedAlarm(ev, alarm)
    else await runTurn(ev)
    return { ok: !ev.turnCtx._submissionFailed, requestId: ev.turnCtx.requestId,
      reason: ev.turnCtx._submissionFailed ? '模型提交未确认，不自动重复唤醒' : '' }
  })

  return { detachedAlarms, runAlarmTurn }
}
