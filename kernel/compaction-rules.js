import { isMasterPrivate } from '../contracts.js'

// 排除 desk 等后台会话。三处入口（保存、运行、监控）必须认同同一种键。
export const isQQChat = key => typeof key === 'string' && /^(group|private):[1-9]\d{0,11}$/.test(key)

const profiles = {
  owner: { thresholdPercent: 45, retainTokens: 100000 },
  private: { thresholdPercent: 35, retainTokens: 60000 },
  group: { thresholdPercent: 30, retainTokens: 50000 },
  active: { thresholdPercent: 25, retainTokens: 40000 },
}

// 已安装实例未选择模式时，沿用原来的统一预设。新实例在首次创建配置时写入分类模式。
export function defaultRules(mode = 'byType') {
  return { mode, profiles: structuredClone(profiles), overrides: {} }
}

export function checkedPair(pair) {
  const { thresholdPercent, retainTokens } = pair ?? {}
  if (!Number.isInteger(thresholdPercent) || thresholdPercent < 10 || thresholdPercent > 90) {
    throw new Error('压缩触发比例须为 10 到 90 之间的整数')
  }
  if (!Number.isInteger(retainTokens) || retainTokens < 1000 || retainTokens > 500000) {
    throw new Error('近期保留量须为 1000 到 500000 之间的整数')
  }
  return { thresholdPercent, retainTokens }
}

export function checkedRules(raw) {
  if (!['unified', 'byType'].includes(raw?.mode)) throw new Error('请选择统一或分类压缩模式')
  const rules = defaultRules(raw.mode)
  for (const key of Object.keys(profiles)) rules.profiles[key] = checkedPair(raw.profiles?.[key])
  if (!raw.overrides || typeof raw.overrides !== 'object' || Array.isArray(raw.overrides)) {
    throw new Error('请检查指定会话列表')
  }
  for (const [key, value] of Object.entries(raw.overrides)) {
    if (!isQQChat(key)) throw new Error('请填写有效的 QQ 号或群号')
    if (value === 'active' && key.startsWith('group:')) rules.overrides[key] = value
    else rules.overrides[key] = checkedPair(value)
  }
  return rules
}

// 缓存随热加载的配置对象失效。手写错配时统一回退，不能因一个目标的错误中断收发。
const snapshots = new WeakMap()
export function readRules(raw) {
  if (raw === undefined) return defaultRules('unified')
  if (!raw || typeof raw !== 'object') return null
  if (!snapshots.has(raw)) {
    try { snapshots.set(raw, checkedRules(raw)) }
    catch { snapshots.set(raw, null) }
  }
  return snapshots.get(raw)
}

export function sessionRule(kernel, sessionId, uniform) {
  const fallback = { source: 'unified', pair: uniform }
  const dsh = kernel?.runtime?.dsh
  if (!sessionId || dsh?.agentPreset !== 'qq-chat' || dsh.compaction?.mode !== 'byType'
    || kernel.scopedSessions?.has(sessionId)) return fallback
  const key = kernel.dsh?.findChatKeyBySession(sessionId)
  if (!isQQChat(key)) return fallback
  const rules = readRules(dsh.compaction)
  if (!rules) return fallback
  const override = rules.overrides[key]
  if (override && override !== 'active') return { source: 'custom', pair: override }
  const source = override === 'active' ? 'active' : key.startsWith('group:') ? 'group'
    : isMasterPrivate(key, kernel.adminQq) ? 'owner' : 'private'
  return { source, pair: rules.profiles[source] }
}

// 模型未切换时沿用原请求。切换时保留用户的显式输出上限，去掉旧适配器填入的默认值。
export function requestForModel(header, selection) {
  const previous = header?.config
  if (!previous?.provider || !previous.model || !selection?.provider || !selection.model
    || (previous.provider === selection.provider && previous.model === selection.model)) return header
  const config = { ...previous, provider: selection.provider, model: selection.model }
  if (selection.reasoningEffort === undefined) delete config.reasoningEffort
  else config.reasoningEffort = selection.reasoningEffort
  if (header.adapterDefaults?.maxTokens) delete config.maxTokens
  return { ...header, config }
}

// 0.3 的上限扣除输出预留和压缩余量，0.4 只扣压缩余量。执行、监控共用一份结果。
// 返回的 config 只供宿主使用。控制台只能发送 display 中的计量数字与规则来源。
export function compactionPlan(base, rule, target, window, reserved, modern) {
  const model = base.modelPolicies?.find(m => m.provider === target.provider && m.model === target.model)
  const quote = modern && (model?.retainTail ?? base.retainTail) !== true
  const explicit = model?.retainTail === false || model?.retainRatio != null || model?.retainTokens != null
    || model?.thresholdRatio != null
  const pair = !explicit && !quote && base.retainTail !== false && rule?.pair
  const ratio = pair ? pair.thresholdPercent / 100 : model?.thresholdRatio ?? base.thresholdRatio ?? 0.9
  const headroom = model?.headroomTokens ?? base.headroomTokens ?? (modern ? 32768 : 65536)
  const outputReserve = modern ? 0 : reserved
  const known = Number.isSafeInteger(window) && window > 0 && Number.isSafeInteger(outputReserve)
  const limit = known ? Math.floor(Math.min(window * ratio, window - outputReserve - headroom)) : null
  const byRatio = model?.retainRatio ?? base.retainRatio
  const amount = model?.retainTokens ?? (model?.retainRatio != null ? null : base.retainTokens)
  const requested = quote ? 0 : pair ? pair.retainTokens : amount ??
    (known && Number.isSafeInteger(reserved) && Number.isFinite(byRatio) ? Math.floor((window - reserved) * byRatio) : null)
  const adjusted = Boolean(pair && limit > 1 && requested >= limit)
  const retainTokens = adjusted ? Math.floor(limit / 2) : requested
  const config = pair && limit > 1 ? { ...base, thresholdRatio: ratio, retainTokens } : base
  // 0.4 同模型生成摘要时还要满足最小输出量，否则宿主拒绝这组参数。
  const summaryMax = model?.maxTokens ?? base.maxTokens ?? model?.headroomTokens ?? base.headroomTokens ?? 65536
  const minimum = model?.minSummaryTokens ?? base.minSummaryTokens ?? Math.min(16384, summaryMax)
  const room = window - limit
  const canSummarize = !modern || (model?.summarizationProvider ?? base.summarizationProvider)
    || Math.min(summaryMax, Math.floor(room - Math.min(32768, room / 4))) >= minimum
  const display = {
    source: explicit ? 'model' : quote ? 'quote' : pair ? rule.source : 'unified',
    thresholdPercent: Number((ratio * 100).toFixed(6)), retainTokens, adjusted, requested,
    quote, headroom, outputReserve,
    thresholdTokens: canSummarize && limit > 1 && retainTokens != null && retainTokens < limit ? limit : null,
  }
  return { config, display }
}
