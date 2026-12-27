import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { adaptQQPreset, qqCompaction } from '../kernel/qq-compaction.js'
import { checkedPair, checkedRules, defaultRules, readRules } from '../kernel/compaction-rules.js'

const revisionOf = (current, inherited) => createHash('sha256')
  .update(JSON.stringify([current, inherited])).digest('hex')

// 只展示随包的 QQ 段，不返回宿主 profile、环境变量或其他插件的配置。
async function bundledSource() {
  const text = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const rows = text.split(/\r?\n/)
  const start = rows.indexOf('    - id: preset-qq-chat')
  if (start < 0) return ''
  const end = rows.findIndex((line, i) => i > start && line.trim() && !line.startsWith('      '))
  return rows.slice(start, end < 0 ? undefined : end).map(line => line.slice(4)).join('\n').trimEnd()
}

function fields(config) {
  if (config?.auto === false || !Number.isFinite(config?.thresholdRatio) || !Number.isInteger(config?.retainTokens)) return null
  return { thresholdPercent: Number((config.thresholdRatio * 100).toFixed(6)), retainTokens: config.retainTokens }
}

function snapshot(editor, supportsTail) {
  let row
  try {
    row = editor?.configuration?.().find(({ entry }) => entry.options.id === 'preset-qq-chat'
      && entry.options.name === '@deepseek-ai/dsh-agent-preset')
  } catch {
    // 解析失败的宿主配置可能含凭据，不转发原始异常。
    throw new Error('无法读取宿主预设配置，请检查当前 profile')
  }
  const current = row?.entry.options.config
  const config = qqCompaction(adaptQQPreset(current, supportsTail))
  // 显式配置的摘要引用使用 quoteTokens / quoteRatio，不能把 retainTokens 当作生效值。
  if (config && supportsTail === true && config.retainTail !== true) return { retention: 'quote' }
  const active = fields(config)
  const defaults = fields(qqCompaction(row?.inherited))
  if (!active || !defaults || typeof editor?.edit !== 'function') return null
  const retention = supportsTail == null ? 'unknown' : supportsTail ? 'tail' : 'legacy'
  return { entry: row.entry, active, defaults, retention, revision: revisionOf(current, row.inherited) }
}

// 分类规则属于 QQ 实例，统一参数属于 DSH 预设。分开保存，不能让模型或群号进入宿主预设。
export function ruleView(raw) {
  const saved = raw.dsh?.compaction
  const rules = readRules(saved)
  return {
    rules: rules ?? defaultRules('unified'),
    rulesRevision: revisionOf(saved, raw.dsh?.agentPreset),
    rulesInvalid: !rules,
  }
}

export async function qqPreset(editor, payload, policy, store) {
  const supportsTail = policy?.supportsTail
  const { op = 'read', thresholdPercent, retainTokens, revision } = payload
  if (!['read', 'save', 'reset', 'rules', 'target'].includes(op)) throw new Error('未知预设操作')
  const source = await bundledSource()
  let view = snapshot(editor, supportsTail)
  if (!view?.entry) {
    if (op !== 'read') throw new Error('当前宿主或预设不支持编辑')
    return { ok: true, source, editable: false, retention: view?.retention }
  }
  const raw = policy?.byType && store?.configPath ? store.read() : null
  const available = raw && (!raw.dsh?.agentPreset || raw.dsh.agentPreset === 'qq-chat')
  if (op === 'rules' || op === 'target') {
    if (!available) throw new Error('当前实例未使用可分类的 qq-chat 预设')
    const current = ruleView(raw)
    if (current.rulesRevision !== payload.rulesRevision) throw new Error('分类设置已变化，请刷新后重试')
    let rules = payload.rules
    if (op === 'target') {
      if (current.rules.mode !== 'byType') throw new Error('请先在 QQ 专用预设中启用按会话类型设置')
      const key = payload.chatKey
      if (typeof key !== 'string' || !/^(group|private):[1-9]\d{0,11}$/.test(key)) throw new Error('请填写有效的 QQ 号或群号')
      rules = structuredClone(current.rules)
      if (payload.value === null) delete rules.overrides[key]
      else rules.overrides[key] = payload.value
    }
    const next = checkedRules(rules)
    raw.dsh = { ...raw.dsh, compaction: next }
    await store.save(raw, { what: 'QQ 会话压缩策略', allowPending: true })
    if (ruleView(store.read()).rulesRevision !== ruleView(raw).rulesRevision) throw new Error('分类设置回读不一致，请刷新核对')
  } else if (op !== 'read') {
    if (revision !== view.revision) throw new Error('预设已变化，请刷新后重试')
    const wanted = op === 'reset' ? view.defaults : checkedPair({ thresholdPercent, retainTokens })
    let conflict = false
    try {
      // DSH 持锁后再检查版本。保留其他配置，等于继承值时由宿主撤销覆盖。
      await editor.edit(view.entry, (current, inherited) => {
        if (revisionOf(current, inherited) !== revision) {
          conflict = true
          throw new Error('预设已变化')
        }
        const config = qqCompaction(current)
        config.thresholdRatio = wanted.thresholdPercent / 100
        config.retainTokens = wanted.retainTokens
        return current
      })
    } catch {
      throw new Error(conflict ? '预设已变化，请刷新后重试' : '宿主未确认保存，请刷新核对预设')
    }
    view = snapshot(editor, supportsTail)
    if (!view?.active || view.active.thresholdPercent !== wanted.thresholdPercent || view.active.retainTokens !== wanted.retainTokens) {
      throw new Error('保存后预设回读不一致，请刷新核对')
    }
  }
  return { ok: true, source, editable: true, retention: view.retention, active: view.active, defaults: view.defaults, revision: view.revision,
    ...(available ? { ...ruleView(raw), recommended: defaultRules() } : {}) }
}
