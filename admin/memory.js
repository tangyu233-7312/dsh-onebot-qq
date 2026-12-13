import { isForgettable } from '../plugins/long-memory/decay.js'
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
    // ⚠️ 展开顺序不能反：`{ ok:true, ...status }` 会被 status 里的同名键覆盖成 undefined 之外的值吗？
    // 不会覆盖 ok（status 没有 ok 键），但会让 ok 出现在对象中间；更稳妥的写法是「先展开、后置 ok」。
    if (op === 'status') return { ...safe(() => api.status(), {}), ok: true }
    if (op === 'list') {
      const kw = toStr(payload.q).toLowerCase()
      const scope = toStr(payload.scope)
      const showForgotten = payload.forgotten === true
      const limit = Math.max(1, Math.min(1000, Number(payload.limit) || 200))
      const all = api.resolvedRows?.() ?? api.store.all()
      const alive = all.filter((m) => !Number(m.forgottenAt))
      const conflicts = pendingConflicts(alive)
      const pool = showForgotten ? all : alive
      const filtered = pool.filter((m) => {
        if (scope && String(m.scope || '') !== scope) return false
        if (!kw) return true
        const hay = `${m.text || ''} ${(m.tags || []).join(' ')} ${m.scope || ''}`.toLowerCase()
        return hay.includes(kw)
      })
      const expired = (m) => {
        try { return isForgettable(m, api.decayOpts()) } catch { return false }
      }
      const items = filtered
        .slice()
        .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
        .slice(0, limit)
        .map((m) => ({
          id: m.id, scope: m.scope, text: m.text, importance: m.importance, tags: m.tags,
          needsConfirmation: conflicts.has(m.id),
          memoryType: m.memoryType, state: m.state, dueAt: m.dueAt, alarmStatus: m.alarmStatus, relatedIds: m.relatedIds, entities: m.entities,
          createdAt: m.createdAt, forgottenAt: m.forgottenAt, recallCount: m.recallCount,
          // 清晰度：已经低于遗忘阈值就显示 0（下一轮扫描会把它标成已遗忘）
          effective: expired(m) ? 0 : Math.round(Number(m.importance) * 100) / 100,
        }))
      return { ok: true, total: pool.length, filtered: filtered.length, items }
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
      return ok ? { ok: true, item: api.store.get(id), message: `记忆已更新` } : { ok: false, error: `没有这条记忆：${id}` }
    }
    if (op === 'forget') {
      const ok = api.store.forget(id, toStr(payload.reason) || '控制台手动忘掉')
      return ok ? { ok: true, message: '已忘掉（可以在「看已遗忘的」里找回）' } : { ok: false, error: `没有这条记忆：${id}` }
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
      // 彻底删除是破坏性操作：必须先整库备份（插件里做），再追加 purge 事件
      const ok = api.store.purge(id)
      return ok ? { ok: true, message: '已彻底删除（删前整库备份在 .revisions/）' } : { ok: false, error: `没有这条记忆：${id}` }
    }
    if (op === 'export') {
      const format = toStr(payload.format) === 'json' ? 'json' : 'md'
      return { ok: true, format, text: api.store.exportText(format) }
    }
    if (op === 'import') {
      const text = String(payload.text || '')
      if (!text.trim()) throw new Error('导入内容为空')
      api.store.backupBook?.('import')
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
    throw new Error(`未知操作：${op}（可用：status / list / get / edit / forget / restore / boost / purge / export / import / organize / preview / testLlm）`)
  }

  return { memory, mem }
}
