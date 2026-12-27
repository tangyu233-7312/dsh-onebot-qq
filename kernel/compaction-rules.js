import { isMasterPrivate } from '../contracts.js'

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
    if (!/^(private|group):[1-9]\d{0,11}$/.test(key)) throw new Error('请填写有效的 QQ 号或群号')
    if (value === 'active' && key.startsWith('group:')) rules.overrides[key] = value
    else rules.overrides[key] = checkedPair(value)
  }
  return rules
}

// 缓存随热加载的配置对象失效。手写错配时统一回退，不能因一个目标的错误中断收发。
const snapshots = new WeakMap()
export function readRules(raw) {
  if (!raw || typeof raw !== 'object') return defaultRules('unified')
  if (!snapshots.has(raw)) {
    try { snapshots.set(raw, checkedRules(raw)) }
    catch { snapshots.set(raw, null) }
  }
  return snapshots.get(raw)
}

export function sessionPolicy(kernel, sessionId) {
  const dsh = kernel?.runtime?.dsh
  if (!sessionId || dsh?.agentPreset !== 'qq-chat' || dsh.compaction?.mode !== 'byType'
    || kernel.scopedSessions?.has(sessionId)) return null
  const key = kernel.dsh?.findChatKeyBySession(sessionId)
  if (!/^(private|group):[1-9]\d{0,11}$/.test(key)) return null
  const rules = readRules(dsh.compaction)
  if (!rules) return null
  const override = rules.overrides[key]
  if (override === 'active') return rules.profiles.active
  if (override) return override
  if (key.startsWith('group:')) return rules.profiles.group
  return rules.profiles[isMasterPrivate(key, kernel.adminQq) ? 'owner' : 'private']
}

// 只覆盖统一参数。保留 DSH 对具体模型的显式设置、引用配置和安全余量。
export function fitPolicy(base, pair, target, window) {
  if (!Number.isFinite(window) || window <= 0 || base.retainTail === false) return base
  const model = base.modelPolicies?.find(m => m.provider === target.provider && m.model === target.model)
  if (model?.retainTail === false || model?.retainRatio != null || model?.retainTokens != null
    || model?.thresholdRatio != null) return base
  const thresholdRatio = pair.thresholdPercent / 100
  const limit = Math.floor(Math.min(window * thresholdRatio, window - (model?.headroomTokens ?? base.headroomTokens ?? 0)))
  if (limit <= 1) return base
  // 小窗口留出空间给摘要、系统提示和后续对话，绝不把自动调低的值写回配置。
  const retainTokens = pair.retainTokens >= limit ? Math.floor(limit / 2) : pair.retainTokens
  return { ...base, thresholdRatio, retainTokens }
}
