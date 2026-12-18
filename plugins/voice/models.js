import fs from 'node:fs'
import path from 'node:path'
import { readJsonFile, writeJsonFileSync } from '../../platform/atomic.js'

const validId = id => /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(String(id || ''))

function readLocalModels(dir) {
  const root = path.join(dir, 'voice-models')
  const models = []
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      try {
        const base = path.join(root, entry.name)
        const m = readJsonFile(path.join(base, 'model.json'))
        if (m.id !== entry.name || !validId(m.id)) continue
        const files = Object.fromEntries(['model', 'index'].map(key => {
          const file = path.resolve(base, m[key])
          const rel = path.relative(base, file)
          if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.statSync(file).isFile()) throw new Error('模型文件不完整')
          return [key, file]
        }))
        models.push({ ...m, ...files })
      } catch { /* 不完整目录不作为可用音色 */ }
    }
  } catch { /* 尚未安装本地模型 */ }
  return models
}

/** 仅缓存公开 ID/名称/默认值；网关路径和 token 永不落入缓存。 */
export function createModelCatalog({ cfg, dataDir, rvcDir }) {
  const file = dataDir ? path.join(dataDir, 'voice-model-catalog.json') : ''
  let state = null
  let checked = 0
  let scope = ''
  let revision = 0
  let pending = null
  function endpoint() { return String(cfg().remoteUrl || '').trim().replace(/\/+$/, '') }
  function load() {
    const url = endpoint()
    if (scope !== url) { scope = url; state = null; checked = 0; pending = null }
    if (!state && file) {
      try {
        const cached = readJsonFile(file)
        if (cached.endpoint === url && Array.isArray(cached.catalog?.models)) state = cached.catalog
      } catch { /* 首次没有缓存 */ }
    }
    if (!url) {
      const local = readLocalModels(rvcDir())
      state = { models: local, defaultModel: local.find(m => m.default)?.id || (local.length === 1 ? local[0].id : '') }
    }
    return state || { models: [], defaultModel: '' }
  }
  const selection = kind => String(cfg()[kind === 'tts' ? 'ttsModelId' : 'singModelId'] || '').trim()
  function options() {
    const s = load()
    const out = s.models.map(m => ({ value: m.id, label: m.name }))
    for (const kind of ['tts', 'sing']) {
      const id = selection(kind)
      if (id && !out.some(o => o.value === id)) out.push({ value: id, label: `${id}（离线或不可用）` })
    }
    if (!out.length || !s.defaultModel) out.unshift({ value: '', label: '沿用原有默认音色' })
    return out
  }
  async function refresh() {
    load()
    // 首屏可先用缓存，保存音色或完整读取仍要等同一份远程结果。
    if (pending) return pending
    if (!scope || Date.now() - checked < 30_000) return
    checked = Date.now()
    const task = update(scope)
    pending = task
    try { await task } finally { if (pending === task) pending = null }
  }
  async function update(url) {
    try {
      const response = await fetch(url + '/models', {
        headers: cfg().remoteToken ? { Authorization: `Bearer ${cfg().remoteToken}` } : {},
        signal: AbortSignal.timeout(2500),
      })
      if (!response.ok) return
      const result = await response.json()
      if (scope !== url || endpoint() !== url || !result.ok || !Array.isArray(result.models)) return
      const models = result.models.filter(m => validId(m.id) && typeof m.name === 'string').map(m => ({
        id: m.id, name: m.name.slice(0, 100), version: String(m.version || ''), defaults: m.defaults || {},
      }))
      const next = { models, defaultModel: models.some(m => m.id === result.defaultModel) ? result.defaultModel : '' }
      if (JSON.stringify(next) === JSON.stringify(state)) return
      state = next
      revision++
      if (file) writeJsonFileSync(file, { endpoint: url, catalog: state })
    } catch { /* 离线保留上次列表与已保存选择 */ }
  }
  return { options, refresh, get revision() { return revision }, defaultId: () => load().defaultModel,
    local: () => readLocalModels(rvcDir()), selection }
}
