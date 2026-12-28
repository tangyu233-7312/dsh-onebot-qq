/**
 * QQ 配置方案。只读 / 写本实例已登记的参数。RPC 接受方案 id 和分组，不接受外部配置、
 * 路径或待写值。内置模板与个人库分开，切换和单项修改共用控制台事务队列。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { readJsonFile, writeJsonFileSync } from '../platform/atomic.js'
import { initialConfig } from '../kernel/config-store.js'
import { readRules, checkedRules, defaultRules } from '../kernel/compaction-rules.js'
import { allControls, getPath, panelValue, setPath, writeControl } from './schema.js'
import { compressionFields, isPublicProfile, localFormats, localKeys, publicKeys } from './profile-fields.js'

const authorFile = new URL('../examples/config-profiles/author.json', import.meta.url)
const safeKeys = new Set([...publicKeys, ...localKeys])
const compression = new Set(compressionFields.map(c => c.key))
const retention = new Set(['file-transfer.keepDays', 'media-context.cacheHours', 'media-context.cacheMaxMb',
  'video-wander.historyKeepDays', 'stickers.max', 'qzone.keepDays', 'alarms.historyDays', 'voice.libraryMaxMB'])
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const own = (obj, key) => Object.hasOwn(obj, key)
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const isId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)
const validName = name => typeof name === 'string' && name.trim() && name.length <= 40 && !/[\x00-\x1f\x7f]/.test(name)
const stale = '参数或方案已变化，请刷新后重新核对'
const incompatible = '方案包含不支持的参数或版本，未写入任何设置'

// 仅读取面板单位。缺项用原始声明的默认，不读运行时展开的路径、环境变量和模型清单。
function fieldsOf(kernel, raw, byType) {
  const defaults = initialConfig()
  const fields = new Map()
  const plugins = { ...raw.pluginConfig }
  const migrated = new Set()
  for (const c of allControls(kernel)) {
    if (!safeKeys.has(c.key) || c.secret) continue
    const expected = c.kind === 'core' ? c.key.split('.') : ['pluginConfig', ...c.key.split('.')]
    if (JSON.stringify(expected) !== JSON.stringify(c.configPath) || fields.has(c.key)) throw new Error(incompatible)
    if (c.unitKey && (!/^[a-zA-Z]+Unit$/.test(c.unitKey) || c.kind !== 'plugin')) throw new Error(incompatible)
    if (c.migrateConfig && !migrated.has(c.plugin)) {
      plugins[c.plugin] = c.migrateConfig(plugins[c.plugin])
      migrated.add(c.plugin)
    }
    const entry = { ...c, cfg: null, migrateConfig: null }
    const current = panelValue(entry, { ...raw, pluginConfig: plugins }, {})
    const factory = panelValue(entry, defaults, {})
    fields.set(c.key, { ...entry, current, factory })
  }
  if (byType && (!raw.dsh?.agentPreset || raw.dsh.agentPreset === 'qq-chat')) {
    const rules = readRules(raw.dsh?.compaction)
    if (rules) for (const c of compressionFields) {
      fields.set(c.key, { ...c, current: getPath(rules, c.field), factory: getPath(defaults, c.configPath) })
    }
  }
  return fields
}

// writeControl 兼容手填字符串。方案更严格，拒绝类型漂移和任意文本。
function validate(c, value) {
  if (!c) throw new Error(incompatible)
  const format = localFormats.get(c.key)
  const valid = format ? c.type === 'str' && typeof value === 'string' && (!value || format.test(value))
    : c.type === 'bool' ? typeof value === 'boolean'
      : c.type === 'enum' ? typeof value === 'string'
        : (c.type === 'int' ? Number.isSafeInteger(value) : c.type === 'float' && Number.isFinite(value))
  if (!valid) throw new Error(c.label + '的参数格式无效')
  try { writeControl(c, value, null) } catch { throw new Error(c.label + '超出可用范围或选项已变化') }
}

function readLibrary(file) {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error()
    const data = readJsonFile(file)
    const ids = new Set()
    if (data.version !== 1 || !Array.isArray(data.items)) throw new Error()
    for (const row of data.items) {
      if (!isObject(row) || !isId(row.id) || ids.has(row.id) || !validName(row.name) || !isObject(row.values)) throw new Error()
      ids.add(row.id)
    }
    return data
  } catch (e) {
    if (e.code === 'ENOENT') return { version: 1, items: [] }
    throw new Error('个人方案库无法读取或版本不兼容，已保留原文件')
  }
}

function builtins(fields) {
  const defaults = Object.fromEntries(Array.from(fields, ([k, c]) => [k, c.factory]))
  const factory = { id: 'factory', name: '出厂默认', builtin: true, values: defaults }
  const author = { id: 'author', name: '作者自用', builtin: true, values: {} }
  try {
    const doc = readJsonFile(authorFile)
    if (!isPublicProfile(doc)) throw new Error()
    for (const [k, v] of Object.entries(doc.values)) {
      if (fields.has(k)) author.values[k] = v
      else author.skipped = (author.skipped || 0) + 1
    }
  } catch { author.error = '随包方案不可用，检查插件安装' }
  return [factory, author]
}

function compare(row, fields) {
  if (row.error) throw new Error(row.error)
  if (!row.builtin && row.version !== 1) throw new Error(incompatible)
  const changes = []
  if (!Object.keys(row.values).length) throw new Error('没有可用参数')
  for (const [key, value] of Object.entries(row.values)) {
    const c = fields.get(key)
    validate(c, value)
    validate(c, c.current)
    if (c.current !== value) changes.push({
      key, group: c.group, label: c.label, unit: c.unit || '', from: c.current, to: value,
      restart: Boolean(c.restartRequired),
    })
  }
  return changes
}

// 只记录被改字段及单位标记。撤销时还原原来的缺项和旧单位，不整份覆盖其他配置。
function prepare(raw, fields, changes) {
  const next = structuredClone(raw)
  const before = []
  // 原来没有插件配置时，撤销也不留下空对象。绝不复制包含名单的整个上层对象。
  function remember(parts) {
    let value = raw
    for (let i = 0; i < parts.length; i++) {
      value = value[parts[i]]
      if (value == null || i === parts.length - 1) {
        before.push([parts.slice(0, i + 1), value])
        return
      }
    }
  }
  let rules = false
  for (const { key, to } of changes) {
    const c = fields.get(key)
    remember(c.configPath)
    if (compression.has(key)) {
      next.dsh.compaction ??= defaultRules('unified')
      rules = true
    }
    if (c.unitKey) remember(['pluginConfig', c.plugin, c.unitKey])
    writeControl(c, to, next)
  }
  if (rules) checkedRules(next.dsh.compaction)
  return { next, before }
}

function restore(raw, before) {
  const next = structuredClone(raw)
  for (const [parts, value] of before) {
    if (value !== undefined) setPath(next, parts, value)
    else {
      const parent = getPath(next, parts.slice(0, -1))
      if (parent) delete parent[parts.at(-1)]
    }
  }
  return next
}

export function createConfigProfiles({ kernel, store, directory, revisionOf, getPresetPolicy, version }) {
  const file = path.join(directory || path.dirname(store.configPath), 'config-profiles.json')
  let undo = null
  let lastId = null

  return async function profiles(payload = {}) {
    const { op = 'read', id } = payload
    if (!store.configPath || path.resolve(file) === path.resolve(store.configPath)) throw new Error('实例缺少独立的方案存储位置')
    const stamp = revisionOf()
    const raw = store.read()
    const library = readLibrary(file)
    const byType = Boolean(getPresetPolicy?.()?.byType)
    const fields = fieldsOf(kernel, raw, byType)
    const groups = new Map()
    for (const c of fields.values()) groups.set(c.group, (groups.get(c.group) || 0) + 1)
    const rows = [...builtins(fields), ...library.items.map(item => ({ ...item, builtin: false }))]
    const revision = digest([stamp, [...fields.values()].map(c => [c.key, c.current]), rows])
    const row = rows.find(item => item.id === id)
    if (op === 'read') {
      const items = rows.map(item => {
        const { id, name, builtin, skipped = 0, values } = item
        const summary = { id, name, builtin, skipped, count: Object.keys(values).length }
        try {
          const changes = compare(item, fields)
          return { ...summary, changed: changes.length, restart: changes.filter(c => c.restart).length,
            shorter: changes.some(c => retention.has(c.key) && (c.to < c.from || c.from === 0)) }
        } catch (e) { return { ...summary, error: e.message } }
      })
      return { ok: true, revision, items, groups: [...groups], total: fields.size, lastId, canUndo: undo?.stamp === stamp }
    }
    if (payload.revision !== revision || stamp !== revisionOf()) throw new Error(stale)
    if (op === 'preview') {
      if (!row) throw new Error(stale)
      return { ok: true, changes: compare(row, fields) }
    }

    if (op === 'apply' || op === 'undo') {
      const reverting = op === 'undo'
      if (reverting ? undo?.stamp !== stamp : !row) throw new Error(stale)
      const changes = reverting ? undo.changes.map(c => ({ ...c, to: c.from })) : compare(row, fields)
      if (!changes.length) return { ok: true, changed: 0, message: '参数已一致，无需写入' }
      const { next, before } = reverting ? { next: restore(raw, undo.before) } : prepare(raw, fields, changes)
      const check = data => {
        const loaded = fieldsOf(kernel, data, byType)
        if (changes.some(c => loaded.get(c.key)?.current !== c.to)) throw new Error('方案参数回读不一致')
      }
      check(next)
      const what = (reverting ? '撤销配置方案' : '切换配置方案') + '（' + changes.length + ' 项）'
      if (stamp !== revisionOf()) throw new Error(stale)
      let saved
      try {
        saved = await store.save(next, { what, allowPending: true, verify: check })
      } catch (error) {
        if (error.rolledBack) throw new Error('方案应用失败，已恢复原配置并重新加载')
        if (error.recoveryFailed) throw new Error('方案应用失败，原配置恢复或重载未确认，请检查本机备份')
        throw new Error('方案未能保存，请检查配置和备份目录')
      }
      const previous = lastId
      lastId = reverting ? undo.previous : row.id
      undo = reverting ? null : { stamp: revisionOf(), previous, before, changes }
      const restart = changes.filter(c => c.restart).map(c => c.label)
      return { ok: true, changed: changes.length, restart, pending: !!saved.pending,
        message: (reverting ? '已撤销切换' : '已应用方案') + '，更新 ' + changes.length + ' 项'
          + (saved.pending ? '，实例仍待配置' : '') + (restart.length ? '。重启后生效的参数为' + restart.join('、') : ' ✓') }
    }

    const items = library.items
    const edit = items.find(item => item.id === id)
    if (!['create', 'update', 'copy', 'rename', 'delete'].includes(op)) throw new Error('未知配置方案操作')
    if (op !== 'create' && !row) throw new Error(stale)
    if (!edit && !['create', 'copy'].includes(op)) throw new Error('内置方案只读，可先复制成个人方案')
    let selected = id
    if (op === 'delete') {
      library.items = items.filter(item => item.id !== id)
    } else {
      const name = op === 'update' ? edit.name : typeof payload.name === 'string' ? payload.name.trim() : ''
      if (!validName(name)) throw new Error('请输入 1 到 40 个字的方案名称')
      if (rows.some(r => r.name === name && !(['update', 'rename'].includes(op) && r.id === id))) {
        throw new Error('该名称已使用，请换一个名称')
      }
      if (op === 'rename') edit.name = name
      else {
        if (op !== 'update' && items.length >= 100) throw new Error('个人方案已达 100 套，请先整理')
        if (op !== 'create') compare(row, fields)
        let values
        if (op === 'copy') values = row.values
        else {
          const chosen = op === 'create' ? (payload.groups ?? [...groups.keys()]) : []
          if (!Array.isArray(chosen) || chosen.some(g => !groups.has(g))) throw new Error('未知参数分组')
          values = {}
          for (const [key, c] of fields) {
            if (op === 'update' ? !own(edit.values, key) : !chosen.includes(c.group)) continue
            validate(c, c.current)
            values[key] = c.current
          }
          if (!Object.keys(values).length) throw new Error('请至少选择一个分组')
        }
        const item = { id: op === 'update' ? id : randomUUID(), name, version: 1, pluginVersion: version, values }
        if (op === 'update') Object.assign(edit, item)
        else items.push(item)
        selected = item.id
      }
    }
    try { writeJsonFileSync(file, library, { mode: 0o600 }) }
    catch { throw new Error('个人方案保存失败，原方案未修改') }
    if (op === 'delete' && lastId === id) lastId = null
    if (op === 'create' || op === 'update') lastId = selected
    return { ok: true, id: selected, message: op === 'delete' ? '已删除个人方案，当前参数保持原样 ✓' : '已保存个人方案 ✓' }
  }
}
