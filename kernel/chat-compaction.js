import { AsyncLocalStorage } from 'node:async_hooks'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { compactionPlan, sessionRule } from './compaction-rules.js'

// 一个预设由多条聊天线共享。DSH 在 pre-step 里处理常规检查及模型切换。
// 让两条路径读取同一个本步快照，摘要、重试和溢出恢复均沿用宿主实现。
export default class QQCompactionEngine extends BasicCompactionEngine {
  constructor(ctx, options) {
    super(ctx, options)
    const base = this.config
    const scope = new AsyncLocalStorage()
    // 宿主构造器持有的配置已冻结。在本实例上安装只读访问器，不来回修改共享参数。
    if (!Object.getOwnPropertyDescriptor(this, 'config')?.configurable) {
      const policy = ctx.get('qqPresetPolicy')
      if (policy) policy.byType = false
      ctx.logger.warn('宿主不支持按会话压缩，继续使用统一预设')
      return
    }
    Object.defineProperty(this, 'config', { get: () => scope.getStore() ?? base })
    let warned = false
    ctx.on('agent/pre-step', async ({ agent, modelSelection, signal }, next) => {
      let snapshot = base
      try {
        const session = agent.session
        const policy = ctx.get('qqPresetPolicy')
        const rule = policy?.byType && sessionRule(ctx.get('qqBot')?.kernel, session.id, policy.uniform)
        const request = session.requestHeader()
        const header = request?.config
        const target = modelSelection?.provider && modelSelection?.model
          ? modelSelection : header
        if (rule && target?.provider && target.model && !signal.aborted) {
          const info = await ctx.llm.resolveModelInfo(target.provider, target.model, signal)
          const changed = header?.provider !== target.provider || header?.model !== target.model
          const max = changed && request?.adapterDefaults?.maxTokens ? undefined : header?.maxTokens
          snapshot = compactionPlan(base, rule, target, info.context?.contextWindow,
            max ?? info.defaultMaxTokens ?? 0, policy.supportsTail).config
        }
      } catch {
        if (!warned && !signal.aborted) {
          ctx.logger.warn('未能读取 QQ 会话压缩策略，本步使用统一预设')
          warned = true
        }
      }
      return scope.run(snapshot, next)
    }, { prepend: true })
  }
}
