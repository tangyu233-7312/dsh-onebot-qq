import { defineTool } from '@deepseek-ai/dsh-tools'
import { isMasterPrivate } from '../contracts.js'
import { turnStore } from './state-pipeline.js'
import { withToolReceipt } from './tool-receipt.js'
import { createQQWebLookupPolicy } from './web-lookup-policy.js'
import { compactQQSystemPrompt } from './system-prompt-policy.js'
import { admitVideoToolImages, renderVideoToolOutput } from './video-tool-output.js'

function promptTools(ctx, context) {
  const { agent, toolStep } = context
  const scope = context.scope ?? agent
  // DSH 0.3 根据本轮准入结果生成目录。空声明或作用域不符时不能扩大到注册表。
  if (toolStep) {
    if (toolStep.agent !== scope) return []
    const { declarations } = toolStep
    return Array.isArray(declarations) ? declarations : []
  }
  try {
    // 旧宿主可直接提供本轮视图。仅在无步骤、无视图的诊断装配时查询作用域注册表。
    if (context.toolSet?.view) return [...context.toolSet.view(scope).values()]
    const registry = ctx.get?.('tools') ?? ctx.tools
    if (registry?.getAll) return [...registry.getAll(scope)]
    return [...(registry?.view?.(scope)?.visible?.values() ?? [])]
  } catch {
    return []
  }
}

const TASK_TOOLS = new Set(['sing', 'watch_video', 'chat_tasks', 'cancel_media_task', 'song_jobs', 'cancel_song'])
const REQUEST_TOOLS = new Set([...TASK_TOOLS, 'set_alarm', 'update_alarm', 'cancel_alarm', 'list_alarms', 'remember'])

// 只从本轮已消费的消息中选择请求者。不修改其他并发工具的归属，不赋予额外权限。
function selectRequester(turn, tool, args, adminQq) {
  if (!turn?.isGroup || turn.awakeEpoch || turn.alarmId || !turn._replyAuthors?.size) return turn
  const bindSender = (tool === 'generate_image' && (args?.background === true || args?.review))
    || tool === 'read_file'
    || (tool === 'send_image' && (args?.zoom !== undefined || args?.mark !== undefined))
    || (tool === 'watch_read' && args?.message_id != null)
  if (!bindSender && !REQUEST_TOOLS.has(tool)) return turn
  const requestId = args?.request_id
  if (!requestId) {
    if ((bindSender || TASK_TOOLS.has(tool)) && new Set(turn._replyAuthors.values()).size > 1) {
      throw new Error('本轮有多人参与，请用 request_id 指明发起请求的消息')
    }
    return turn
  }
  const owner = turn._replyAuthors.get(String(requestId))
  if (!owner) throw new Error('请使用本轮已读请求的消息 ID')
  return Object.assign(Object.create(turn), {
    _selectedRequest: true, senderQq: Number(owner), triggerMsgId: Number(requestId),
    participants: [owner], isMaster: turn.isMaster === true && Number(owner) === Number(adminQq),
  })
}

export function registerNativeTools({ ctx, kernel, prefix, turnOfSession, getRuntime }) {
  const { log, replyTrace } = kernel
  // 工具只认宿主给出的会话，不继承其它调用的上下文。
  const resolveToolTurn = (exec) => turnOfSession(exec?.agent?.session?.id)
  const qqWebLookup = createQQWebLookupPolicy({ resolveTurn: resolveToolTurn })

  // 受限会话只允许显式登记的 QQ 工具。
  ctx.inject(['tools', 'attachments'], (child) => {
    const tools = child.tools
    child.on('tools/execute', (exec, next) => qqWebLookup.execute(exec, next))
    child.on('tools/post-execute', (exec, result, next) => kernel.awake.postExecute(exec, result, next))
    // 仅显式登记补查预算的观看会话限制外部工具，普通聊天不受影响。
    tools.guard((exec) => {
      const scope = kernel.scopedSessions.get(String(exec.agent?.session?.id || ''))
      if (!scope?.external) return
      if (scope.closed) return '本次观看已结束，不能继续调用工具'
      const name = String(exec.name || '').replace(/^.*__/, '')
      if (String(exec.name || '').startsWith(prefix) && scope.tools.has(name)) return
      const budget = scope.external
      if (!budget.names.has(name)) return budget.deniedReason || '观看会话仅允许报告、跳过、查看状态及 web_search / web_fetch 补查'
      const token = exec.token || exec.callId
      if (budget.calls.has(token)) return
      if (budget.used >= budget.maxCalls) return '本视频补查次数已用完；保留不确定处，提交感想或跳过'
      budget.calls.add(token)
      budget.inFlight.add(token)
      budget.used += 1
    })
    child.on('tools/result', (exec, result) => {
      const scope = kernel.scopedSessions.get(String(exec.agent?.session?.id || ''))
      scope?.external?.inFlight.delete(exec.token || exec.callId)
      replyTrace.toolResult?.(exec, result)
    })
    for (const [toolName, def] of kernel.toolDefs) {
      try {
        const videoImages = def.pluginId === 'video-wander' && ['watch_now', 'watch_read', 'watch_video'].includes(toolName)
        tools.register(defineTool({
          name: `${prefix}${toolName}`,
          description: def.description,
          parameters: { ...(def.parameters ?? {}), request_id: { type: 'string',
            description: '自由时间或多人任务可填本轮已读请求的消息ID' } },
          output: {
            // DSH JSON Schema 子集要求 object 根必须显式声明 additionalProperties: true/false
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
              if (videoImages) return renderVideoToolOutput(value)
              if ((toolName === 'generate_image' || toolName === 'send_image') && value?.preview?.attachmentId) {
                const { preview, ...text } = value
                return [{ type: 'text', text: JSON.stringify(text) }, { type: 'image', attachment: preview }]
              }
              return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
            },
          },
          async execute(args, exec) {
            const sid = String(exec?.agent?.session?.id || '')
            // 受限会话（见 coreOf().markScope）：白名单之外一律拒。
            // 空间工作区、看视频的地方都走这一条，各自登记自己的工具集。
            const scope = kernel.scopedSessions.get(sid)
            if (scope?.closed) throw new Error('这个受限任务已结束，不能继续调用工具')
            if (scope && !scope.tools.has(toolName)) {
              throw new Error('「' + scope.label + '」只允许调用 ' + [...scope.tools].join(' / ') + '（这里不能调用 ' + toolName + '）')
            }
            const turn = resolveToolTurn(exec)
            const reviewOff = toolName === 'generate_image' && args?.review && getRuntime().pluginConfig?.imagegen?.reviewEnabled === false
            const turnCtx = turn?.awakeEpoch
              ? kernel.awake.toolTurn(turn, args, exec)
              : selectRequester(turn, toolName, reviewOff ? { ...args, review: '' } : args, kernel.adminQq)
            if (toolName !== 'read_persona' && kernel.shared.personaRefresh?.required(turnCtx?.sessionId, turnCtx)) {
              if (!kernel.toolDefs.has('read_persona')) throw new Error('当前会话需要重读人设，但read_persona未启用；请检查人设版本插件')
              throw new Error('请先调用 read_persona 读取当前人设正文，再使用其他工具')
            }
            if (turnCtx?.alarmId && kernel.shared.alarms?.needsMention(turnCtx)
              && ['speak', 'sing', 'generate_image', 'send_image', 'send_sticker', 'send_file'].includes(toolName)) {
              throw new Error('群提醒须原生提及请求者，直接用 send_message 发完整文字提醒')
            }
            if (turnCtx?._alarmConflict && !['read_persona', 'list_alarms', 'cancel_alarm'].includes(toolName)) {
              throw new Error('闹钟与其他输入意外混入同一模型轮，已阻止本轮副作用；请等待下一轮用户消息')
            }
            if (turnCtx?.alarmId && !['list_alarms', 'cancel_alarm'].includes(toolName)
              && !kernel.shared.alarms?.valid(turnCtx.alarmId, turnCtx.alarmVersion, turnCtx.chatKey)) {
              throw new Error('闹钟已取消、修改、关闭、过期或已提醒，停止本次闹钟轮操作')
            }
            // 会话认出来了就以"本轮会话"为准：模型把 target 写错（或从旧上文抄来）时别发错群。
            // **唯一例外：主人的私聊**（2026-11-25「串门」）：那里可以指定别的会话当目标。
            //   · 发到别的**群**：默认就允许（群消息公开、有留档）；
            //   · 发到别的**私聊**：默认关，要控制台打开 `outbound.visitPrivateAllowed`
            //     —— 机器人私信陌生人比发错群更难收回。
            let callArgs = args
            const wanted = args && typeof args === 'object' && typeof args.target === 'string' ? args.target : ''
            if (turnCtx?.chatKey && wanted && wanted !== turnCtx.chatKey) {
              if (toolName === 'send_message' && (args.reaction != null || args.poke === true)) {
                return { ok: false, blocked: true, reason: '贴回应和戳一戳只能用于本轮所在聊天。' }
              }
              if (toolName === 'send_image' && (args.zoom !== undefined || args.mark !== undefined)) {
                return { ok: false, blocked: true, reason: '局部查看和圈图只限本聊天，未发送。' }
              }
              if (toolName === 'generate_image' && !reviewOff && args.review) return { ok: false, blocked: true,
                reason: '成品预览和点评仅限本次发起请求的会话。本次未生成。' }
              const ownMaster = turnCtx.wakeKind !== 'alarm' && isMasterPrivate(turnCtx.chatKey, kernel.adminQq)
              const visitGroup = /^group:\d{1,12}$/.test(wanted)
              const visitPrivate = /^private:\d{1,12}$/.test(wanted) && getRuntime().outbound?.visitPrivateAllowed === true
              if (ownMaster && (visitGroup || visitPrivate)) {
                log.info(`[工具] 串门：${turnCtx.chatKey} → ${wanted}（主人私聊特权，${toolName}）`)
              } else {
                const why = ownMaster && /^private:\d{1,12}$/.test(wanted)
                  ? '（串门到别的私聊没开：控制台「群聊」页 →「串门也允许发到别的私聊」）'
                  : ''
                log.warn(`[工具] ${toolName} 的 target=${wanted} 与本次会话 ${turnCtx.chatKey} 不一致 → 按会话纠正${why}`)
                callArgs = { ...args, target: turnCtx.chatKey }
              }
            }
            const execute = () => withToolReceipt(() => turnStore.run(turnCtx, () => def.execute(callArgs, exec)))
            const value = toolName === 'wait_for_events' ? await execute() : await replyTrace.runTool(turnCtx?._traceIds,
              () => turnCtx?.awakeEpoch ? kernel.awake.trackTool(turnCtx, toolName, execute) : execute())
            return videoImages ? admitVideoToolImages(value, child.get('attachments'), log) : value
          },
        }))
      } catch (e) {
        log.error(`注册工具 ${toolName} 失败: ${e.message}`)
      }
    }
    log.info(`已注册 ${kernel.toolDefs.size} 个原生工具（前缀 ${prefix}）`)
  })
  ctx.inject(['agentPresets'], (child) => {
    const presets = child.get('agentPresets')
    child.on('system-prompt/assemble', async (_assembly, context, next) => {
      const assembly = await next()
      const agent = context?.agent
      if (!agent?.ctx || presets?.composedPreset?.(agent.ctx) !== 'qq-chat') return assembly
      const sessionId = String(agent.session?.id || '')
      return compactQQSystemPrompt(assembly, {
        runtime: getRuntime(),
        onCatalog: context.toolStep ? count => replyTrace.catalog?.(sessionId, count) : undefined,
        toolPrefix: prefix, tools: promptTools(ctx, context),
        taskScope: kernel.scopedSessions.get(sessionId),
        personaRevisionEnabled: kernel.plugins.find(plugin => plugin.id === 'persona-version')?.cfg.enabled !== false,
        awakeActive: kernel.awake?.isActive(sessionId) === true,
      })
    }, { prepend: true })
  })
}
