import { effectiveImportance } from '../plugins/long-memory/decay.js'
import { validity } from '../plugins/long-memory/validity.js'
import { pendingConflicts } from '../plugins/long-memory/conflicts.js'

export function createMemoryEndpoints({ kernel, safe, toStr }) {
  // ── memory（旧·群记忆端点）2026-11-09 下线：控制台「记忆」页已换成 `mem`（long-memory 插件）。
  //     端点名保留在 ENDPOINTS 里只是为了老前端调用时能收到一句人话，而不是「未知端点」。
  async function memory() {
    throw new Error('「群记忆」已下线：请用「记忆」页（long-memory）。')
  }

  // ── mem（长期记忆 long-memory 专用；与旧的「群记忆」端点 memory 完全分开）────────
  // 为什么走插件共享槽：记忆库在插件进程内（JSONL + 内存索引），控制台只是它的一个客户端。
  // 插件没加载 / 被关掉 → 每个 op 都如实回这个原因，不假装成功。
  async function mem(payload = {}) {
    const op = toStr(payload.op) || 'status'
    const api = safe(() => kernel?.shared?.longMemory, null)
    if (!api) return { ok: false, error: '长期记忆插件没加载（到「子插件」页看看有没有加载失败）' }
    const id = toStr(payload.id)
    if (op === 'status') return { ...safe(() => api.status(), {}), ok: true }
    if (op === 'list') {
      const kw = toStr(payload.q).toLowerCase()
      const scope = toStr(payload.scope)
      const view = payload.view || (payload.forgotten === true ? 'forgotten' : 'current')
      if (!['current', 'history', 'forgotten', 'all'].includes(view)) throw new Error('记忆筛选范围无效')
      const limit = Math.max(1, Math.min(1000, Math.floor(Number(payload.limit) || 200)))
      const all = api.resolvedRows?.() ?? api.store.all()
      const options = api.decayOpts()
      const rows = all.map(m => {
        const status = validity(m, options)
        return { ...m, status, view: m.forgottenAt ? 'forgotten' : status.history ? 'history' : 'current' }
      })
      const conflicts = pendingConflicts(rows.filter(m => m.view === 'current'))
      const counts = { current: 0, history: 0, forgotten: 0 }
      const matched = rows.filter((m) => {
        if (scope && String(m.scope || '') !== scope) return false
        if (!kw) return true
        const hay = `${m.text || ''} ${(m.tags || []).join(' ')} ${m.scope || ''} ${m.id} ${m.forgetReason || ''}`.toLowerCase()
        return hay.includes(kw)
      })
      for (const row of matched) counts[row.view]++
      const inView = row => view === 'all' || row.view === view
      const filtered = matched.filter(inView)
      const lastPage = Math.max(0, Math.ceil(filtered.length / limit) - 1)
      const page = Math.max(0, Math.min(lastPage, Math.floor(Number(payload.page) || 0)))
      const sortKey = view === 'forgotten' ? 'forgottenAt' : 'createdAt'
      const items = filtered.sort((a, b) => (Number(b[sortKey]) || 0) - (Number(a[sortKey]) || 0) || a.id.localeCompare(b.id))
        .slice(page * limit, (page + 1) * limit)
        .map((m) => ({
          id: m.id, scope: m.scope, text: m.text, importance: m.importance, tags: m.tags,
          needsConfirmation: conflicts.has(m.id),
          memoryType: m.memoryType, state: m.state, dueAt: m.dueAt, alarmStatus: m.alarmStatus, relatedIds: m.relatedIds, entities: m.entities,
          viewState: m.viewState, view: m.view,
          createdAt: m.createdAt, forgottenAt: m.forgottenAt, recallCount: m.recallCount,
          sourceAt: m.sourceAt, forgetReason: m.forgetReason, ...m.status,
          effective: Math.round(effectiveImportance(m, options) * 100) / 100,
        }))
      return { ok: true, total: rows.filter(inView).length, filtered: filtered.length, view, counts, page, lastPage,
        scopes: [...new Set(rows.map(m => m.scope))].sort(), items }
    }
    if (op === 'get') {
      const d = safe(() => api.store.diagnose(id), null)
      if (!d) return { ok: false, error: `没有这条记忆：${id}` }
      const score = safe(() => api.stats(d.memory), null)
      return {
        ok: true,
        item: { memory: d.memory, recallAt: d.recallAt, recallCount: d.recallCount },
        score,
        why: score ? score.why : undefined,
      }
    }
    if (op === 'edit') {
      const current = safe(() => api.store.get(id), null)
      if (!current) return { ok: false, error: `没有这条记忆：${id}` }
      const viewState = Object.prototype.hasOwnProperty.call(payload, 'viewState') ? toStr(payload.viewState) : ''
      if (viewState && !['current', 'history', 'forgotten'].includes(viewState)) throw new Error('记忆状态无效')
      const nextScope = toStr(payload.scope) || String(current.scope || '')
      // 已存在的旧作用域可以原地修正文案；只有迁移作用域时，才要求目标仍在当前存储范围内
      if (nextScope !== String(current.scope || '') && !api.scopeAllowed(nextScope)) {
        return { ok: false, error: `目标会话不在长期记忆存储范围内：${nextScope}` }
      }
      const patch = {}
      for (const key of ['text', 'importance', 'memoryType', 'state', 'dueAt', 'scope']) {
        if (Object.prototype.hasOwnProperty.call(payload, key)) patch[key] = payload[key]
      }
      if (Object.prototype.hasOwnProperty.call(payload, 'tags')) {
        patch.tags = Array.isArray(payload.tags)
          ? payload.tags
          : String(payload.tags || '').split(/[,，\s]+/).map((tag) => tag.trim()).filter(Boolean)
      }
      if (Object.prototype.hasOwnProperty.call(payload, 'relatedIds')) {
        patch.relatedIds = Array.isArray(payload.relatedIds)
          ? payload.relatedIds
          : String(payload.relatedIds || '').split(/[,，\s]+/).map((value) => value.trim()).filter(Boolean)
      }
      if (Object.prototype.hasOwnProperty.call(payload, 'entities')) {
        if (Array.isArray(payload.entities)) patch.entities = payload.entities
        else patch.entities = String(payload.entities || '').split(String.fromCharCode(10)).map((line) => {
          const value = line.trim()
          if (!value) return null
          const index = value.search(/[:：]/)
          return index < 0
            ? { qq: '', name: value }
            : { qq: value.slice(0, index).trim(), name: value.slice(index + 1).trim() }
        }).filter(Boolean)
      }
      const ok = api.store.edit(id, patch)
      if (ok && viewState) api.store.setLifecycle(id, viewState)
      return ok ? { ok: true, item: api.store.get(id), message: `记忆已更新` } : { ok: false, error: `没有这条记忆：${id}` }
    }
    if (op === 'purgeMany') {
      if (!Array.isArray(payload.ids) || payload.ids.length < 1 || payload.ids.length > 100) {
        throw new Error('请选择 1~100 条记忆后再删除')
      }
      const deleted = api.store.purgeMany(payload.ids)
      return { ok: true, deleted, message: `已彻底删除 ${deleted} 条记忆（仅保留本次删除记录快照）` }
    }
    if (op === 'forget') {
      const ok = api.store.forget(id, toStr(payload.reason) || '控制台手动忘掉')
      return ok ? { ok: true, message: '已移至「已遗忘」' } : { ok: false, error: `没有这条记忆：${id}` }
    }
    if (op === 'restore') {
      const ok = api.store.restore(id)
      return ok ? { ok: true, message: '已恢复' } : { ok: false, error: `没有这条记忆：${id}` }
    }
    if (op === 'boost') {
      const v = Number(payload.importance)
      if (!Number.isFinite(v) || v < 0 || v > 1) throw new Error('重要性要在 0~1 之间')
      const ok = api.store.boost(id, v)
      return ok ? { ok: true, message: `重要性改成 ${v}` } : { ok: false, error: `没有这条记忆：${id}` }
    }
    if (op === 'purge') {
      const ok = api.store.purge(id)
      return ok ? { ok: true, message: '已彻底删除（仅保留本条删除记录快照）' } : { ok: false, error: `没有这条记忆：${id}` }
    }
    if (op === 'export') {
      const format = toStr(payload.format) === 'json' ? 'json' : 'md'
      return { ok: true, format, text: api.store.exportText(format) }
    }
    if (op === 'import') {
      const text = String(payload.text || '')
      if (!text.trim()) throw new Error('导入内容为空')
      const r = api.store.importJson(text)
      return { ok: true, ...r, message: `导入 ${r.added} 条` + (r.skipped?.length ? `，跳过 ${r.skipped.length} 条` : '') }
    }
    if (op === 'organize') {
      if (payload.confirm !== true) throw new Error('organize 需要 confirm:true（会调用整理模型、花 token）')
      const r = await api.organize({ scope: toStr(payload.scope), force: payload.force !== false })
      return { ok: true, result: r }
    }
    if (op === 'preview') {
      const r = await api.preview({ scope: toStr(payload.scope) })
      return { ok: true, ...r }
    }
    if (op === 'testLlm') {
      const r = await api.testLlm()
      return { ...r, message: r.ok ? `接口通了（${r.ms}ms）` : `接口不通：${r.reason}` }
    }
    throw new Error(`未知操作：${op}（可用：status / list / get / edit / forget / restore / boost / purge / purgeMany / export / import / organize / preview / testLlm）`)
  }

  return { memory, mem }
}
