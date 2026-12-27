import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { adaptQQPreset, qqCompaction } from '../kernel/qq-compaction.js'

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

export async function qqPreset(editor, payload, supportsTail) {
  const { op = 'read', thresholdPercent, retainTokens, revision } = payload
  if (!['read', 'save', 'reset'].includes(op)) throw new Error('未知预设操作')
  const source = await bundledSource()
  let view = snapshot(editor, supportsTail)
  if (!view?.entry) {
    if (op !== 'read') throw new Error('当前宿主或预设不支持编辑')
    return { ok: true, source, editable: false, retention: view?.retention }
  }
  if (op !== 'read') {
    if (revision !== view.revision) throw new Error('预设已变化，请刷新后重试')
    if (op === 'save') {
      if (!Number.isInteger(thresholdPercent) || thresholdPercent < 10 || thresholdPercent > 90) {
        throw new Error('压缩触发比例须为 10 到 90 之间的整数')
      }
      if (!Number.isInteger(retainTokens) || retainTokens < 1000 || retainTokens > 80000) {
        throw new Error('近期保留量须为 1000 到 80000 之间的整数')
      }
    }
    const wanted = op === 'reset' ? view.defaults : { thresholdPercent, retainTokens }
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
  return { ok: true, source, editable: true, retention: view.retention, active: view.active, defaults: view.defaults, revision: view.revision }
}
