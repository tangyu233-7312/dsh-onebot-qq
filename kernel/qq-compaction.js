// QQ 的原文保留量由独立的 compaction-basic 负责。全局压缩器可以是 DCP。
export function qqCompaction(preset) {
  if (preset?.id !== 'qq-chat' || !Array.isArray(preset.plugins)) return null
  const group = preset.plugins.find(row => row?.id === 'compaction')
  if (!group?.isolate?.compaction || group.disabled || !Array.isArray(group.config)) return null
  const engine = group.config.find(row => row?.id === 'compaction-basic')
  if (engine?.name !== '@deepseek-ai/dsh-compaction-basic' || engine.disabled) return null
  return engine.config ?? null
}

// 两版都拒绝未知字段。仅过滤确定属于另一代的字段，其他配置错误仍交给宿主校验。
const legacyOnly = ['compactionRetries']
const tailHostOnly = ['retainTail', 'quoteRatio', 'quoteTokens', 'quoteBeforeSummary',
  'includeFailedToolCalls', 'minSummaryTokens', 'maxSummaryOmissions', 'summaryToolResultLimits']

// 配置编辑器保存的是完整预设。只改传给宿主的副本，避免覆盖人设或把新版字段带回旧版。
export function adaptQQPreset(preset, supportsTail) {
  const config = qqCompaction(preset)
  if (!config || supportsTail == null) return preset
  const copy = structuredClone(preset)
  const target = qqCompaction(copy)
  const models = Array.isArray(target.modelPolicies) ? target.modelPolicies : []
  for (const policy of [target, ...models]) {
    if (!policy || typeof policy !== 'object') continue
    for (const key of supportsTail ? legacyOnly : tailHostOnly) delete policy[key]
  }
  // 显式的原文开关或摘要引用预算优先，模型单独设置的引用策略也不能被新默认值覆盖。
  const quotes = row => row?.quoteTokens !== undefined || row?.quoteRatio !== undefined
  if (supportsTail && target.retainTail === undefined && Number.isInteger(target.retainTokens) && !quotes(target)) {
    target.retainTail = true
  }
  if (supportsTail && target.retainTail === true) {
    for (const model of models) {
      if (model && quotes(model) && model.retainTail === undefined) model.retainTail = false
    }
  }
  return copy
}

export const name = 'qq-preset-policy'

export async function apply(ctx) {
  let supportsTail
  try {
    const { BasicCompactionEngine } = await import('@deepseek-ai/dsh-compaction-basic')
    const fields = BasicCompactionEngine?.Config?.dict
    if (fields?.retainTokens) supportsTail = Object.hasOwn(fields, 'retainTail')
  } catch { /* 宿主未提供此模块时保留原始预设 */ }
  if (supportsTail == null) ctx.logger.warn('无法确认宿主的压缩能力，保留 QQ 原始预设')
  const policy = { supportsTail, byType: false, uniform: null, base: null }
  // 旧 Cordis 将 Fiber 绑定为 this，第一参是原配置（可以为空）。新版改为第一参传 Fiber。
  ctx.on('internal/config', function (fiber, next) {
    const config = next()
    const row = (this?.entry ?? fiber?.entry)?.options
    if (row?.id !== 'preset-qq-chat' || row.name !== '@deepseek-ai/dsh-agent-preset') return config
    const preset = adaptQQPreset(config, supportsTail)
    const basic = qqCompaction(preset)
    // 休眠会话没有 Agent。只保留这份压缩参数，监控读取无需挂载预设或恢复会话。
    policy.base = basic ?? null
    policy.byType = false
    policy.uniform = null
    // 仅替换预设内存副本中的压缩引擎。宿主编辑器、磁盘预设仍为标准 compaction-basic。
    if (preset !== config && basic?.auto !== false && basic?.retainTail !== false
      && Number.isInteger(basic?.retainTokens) && Number.isFinite(basic.thresholdRatio)) {
      const group = preset.plugins.find(row => row?.id === 'compaction')
      group.config.find(row => row?.id === 'compaction-basic').name = 'dsh-onebot-qq/compaction'
      policy.byType = true
      policy.uniform = { thresholdPercent: basic.thresholdRatio * 100, retainTokens: basic.retainTokens }
    }
    return preset
  })
  // Loader 并行装配各行，必须在钩子就绪后才放行预设首次注册。
  ctx.provide('qqPresetPolicy', policy)
}
