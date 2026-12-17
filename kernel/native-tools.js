import { defineTool } from '@deepseek-ai/dsh-tools'
import { isMasterPrivate } from '../contracts.js'
import { turnStore } from './state-pipeline.js'
import { createQQWebLookupPolicy } from './web-lookup-policy.js'
import { compactQQSystemPrompt } from './system-prompt-policy.js'
import { admitVideoToolImages, renderVideoToolOutput } from './video-tool-output.js'

export function registerNativeTools({ ctx, kernel, prefix, turnOfSession, getRuntime }) {
  const { log, replyTrace } = kernel
  // 工具只认宿主给出的会话，不继承其它调用的上下文。
  const resolveToolTurn = (exec) => turnOfSession(exec?.agent?.session?.id)
  const qqWebLookup = createQQWebLookupPolicy({ resolveTurn: resolveToolTurn })

  // ── 原生工具注册：必须 inject 后再注册（受限 ctx 的坑，见文件头纪律 3） ──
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
    child.on('tools/result', (exec) => {
      const scope = kernel.scopedSessions.get(String(exec.agent?.session?.id || ''))
      scope?.external?.inFlight.delete(exec.token || exec.callId)
    })
    for (const [toolName, def] of kernel.toolDefs) {
      try {
        const videoImages = def.pluginId === 'video-wander' && ['watch_now', 'watch_read', 'watch_video'].includes(toolName)
        tools.register(defineTool({
          name: `${prefix}${toolName}`,
          description: def.description,
          parameters: { ...(def.parameters ?? {}), request_id: { type: 'string',
            description: '自由时间可选：实际请求的消息ID' } },
          output: {
            // DSH JSON Schema 子集要求 object 根必须显式声明 additionalProperties: true/false
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => videoImages ? renderVideoToolOutput(value)
              : [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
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
            const turnCtx = kernel.awake?.toolTurn(resolveToolTurn(exec), args, exec) ?? resolveToolTurn(exec)
            if (toolName !== 'read_persona' && kernel.shared.personaRefresh?.required(turnCtx?.sessionId)) {
              if (!kernel.toolDefs.has('read_persona')) throw new Error('当前会话需要重读人设，但read_persona未启用；请检查人设版本插件')
              throw new Error('请先调用 read_persona 读取当前人设正文，再使用其他工具')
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
            const execute = () => turnStore.run(turnCtx, () => def.execute(callArgs, exec))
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
      // DSH 0.3 的装配上下文不再携带 toolSet：本轮真正声明的工具只在 toolStep.declarations 里
      // （根注册表条目，已按 preset / 权限准入）。没有步骤的诊断装配退回作用域注册表，
      // 最后才兼容旧版 toolSet。目录必须反映真实可用工具，不能静默为空。
      const scope = context.scope ?? agent
      let registry
      try { registry = typeof ctx.get === 'function' ? ctx.get('tools') : undefined } catch { registry = undefined }
      if (!registry) { try { registry = ctx.tools } catch { registry = undefined } }
      const step = context.toolStep
      let tools = []
      if (step && step.agent === scope && Array.isArray(step.declarations)) {
        tools = [...step.declarations]
      } else if (typeof registry?.getAll === 'function') {
        try { tools = [...registry.getAll(scope)] } catch { tools = [] }
      } else if (typeof registry?.view === 'function') {
        // 0.2.x 的注册表只有 view(scope).visible；同样只读当前作用域。
        try { tools = [...(registry.view(scope)?.visible?.values() ?? [])] } catch { tools = [] }
      }
      if (!tools.length) {
        const view = context.toolSet?.view?.(scope)
        if (view) tools = [...view.values()]
      }
      const sessionId = String(agent.session?.id || '')
      return compactQQSystemPrompt(assembly, {
        toolPrefix: prefix, tools,
        taskScope: kernel.scopedSessions.get(sessionId),
        personaRevisionEnabled: kernel.plugins.find(plugin => plugin.id === 'persona-version')?.cfg.enabled !== false,
        awakeActive: kernel.awake?.isActive(sessionId) === true,
      })
    }, { prepend: true })
  })
}
