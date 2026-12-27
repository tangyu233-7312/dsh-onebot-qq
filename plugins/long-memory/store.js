/**
 * plugins/long-memory/store.js — 长期记忆的持久化层。
 *
 * 两种形态各管一件事：
 *   · `memories.jsonl`：**append-only 事件流**（add / recall / forget / restore / lifecycle / boost / purge）。
 *     它是唯一真相：谁在什么时候记了什么、被想起过几次、为什么忘掉，都留在历史里。
 *   · `memories.json`：**压缩快照**（当前视图 + 水位），启动时先读快照，再回放快照之后的 JSONL 尾部。
 *
 * 三条纪律：
 *   ① 写盘只有这里；读侧永远不写（除 recall 事件，那是显式记账）。
 *   ② 追加 JSONL 失败 = 整次操作失败，但**不许让聊天挂掉**：调用方 catch 后只记日志。
 *   ③ 快照写坏 / 不存在 → 从 JSONL 全量回放（行为完全一致，只是慢一点）。
 *
 * 为什么不用 sqlite：本插件要同时跑在 Windows 与 aarch64 NAS 上，Node 22 的 `node:sqlite`
 * 还是实验特性；记忆规模（几千条）用 JSONL + 内存索引绰绰有余，而且**人能直接读**。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { stripBom, writeJsonFileSync } from '../../platform/atomic.js'
import { ensureDir } from '../../platform/paths.js'

const EVENT_FILE = 'memories.jsonl'
const SNAPSHOT = 'memories.json'
const REVISIONS = '.revisions'
const PENDING = '.organize-pending'
/** 快照最多保留多少份（每次 purge / import 前备份）。 */
const KEEP_REVISIONS = 10
const MEMORY_TYPES = new Set(['commitment', 'plan', 'preference', 'event', 'emotion', 'fact'])
const MEMORY_STATES = new Set(['active', 'completed', 'cancelled', 'superseded', 'expired', 'stale'])
const MEMORY_VIEW_STATES = new Set(['current', 'history'])

const rid = () => Math.random().toString(36).slice(2, 6)

/** 本地日期 YYYYMMDD（记忆 id 里的人类可读段）。 */
function ymd(ts) {
  const d = new Date(ts)
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
}

const copyJson = (value) => JSON.parse(JSON.stringify(value))
const normalizedText = (text) => String(text || '').replace(/\s+/g, '').toLowerCase()

/** 保持手动新增与整理批次使用同一条目格式。 */
function storedMemory(m, fallbackId = '') {
  const at = Number(m.createdAt) || Date.now()
  const scope = String(m.scope || m.key || '')
  if (!scope) throw new Error('记忆缺少作用域 scope')
  const id = String(m.id || fallbackId || `m_${ymd(at)}_${String(new Date(at).getHours()).padStart(2, '0')}${String(new Date(at).getMinutes()).padStart(2, '0')}${String(new Date(at).getSeconds()).padStart(2, '0')}_${rid()}`)
  const memory = {
    id, key: String(m.key || scope), kind: String(m.kind || (scope.startsWith('group:') ? 'group' : 'private')), scope,
    text: String(m.text || '').trim(), importance: Number.isFinite(Number(m.importance)) ? Math.max(0, Math.min(1, Number(m.importance))) : 0.5,
    memoryType: String(m.memoryType || 'fact'), tags: Array.isArray(m.tags) ? m.tags.slice(0, 12).map(String) : [],
    entities: Array.isArray(m.entities) ? m.entities.slice(0, 8) : [],
    sourceMsgIds: Array.isArray(m.sourceMsgIds) ? m.sourceMsgIds.slice(0, 40) : [],
    ...(m.sourceKind ? { sourceKind: m.sourceKind } : {}),
    ...(Number(m.sourceAt) > 0 && Number(m.sourceAt) <= at ? { sourceAt: Number(m.sourceAt) } : {}),
    ...(['durable', 'temporary'].includes(m.lifetime) ? { lifetime: m.lifetime } : {}),
    ...(Number(m.dueAt) > 0 && Number.isFinite(new Date(Number(m.dueAt)).getTime()) ? { dueAt: Number(m.dueAt) } : {}),
    createdAt: at, lastRecalledAt: 0, lastReinforcedAt: Number(m.lastReinforcedAt) || 0,
    recallCount: 0, forgottenAt: 0, forgetReason: '', origin: String(m.origin || 'organize'),
    ...(MEMORY_VIEW_STATES.has(String(m.viewState || '')) ? { viewState: String(m.viewState) } : {}),
  }
  if (['plan', 'commitment'].includes(memory.memoryType)) {
    if (m.alarmId) memory.alarmId = String(m.alarmId)
    memory.state = MEMORY_STATES.has(String(m.state || '')) ? String(m.state) : 'active'
  }
  if (Array.isArray(m.relatedIds)) memory.relatedIds = [...new Set(m.relatedIds.map(String))].slice(0, 12)
  if (!memory.text) throw new Error('记忆正文为空')
  return memory
}

/**
 * 建一个 store。**不做任何异步 IO**：全是同步小文件，简单可预测。
 * @param {{dir:string, log?:object, maxEventsBeforeCompact?:number}} opts
 */
export function createStore({ dir, log = console, maxEventsBeforeCompact = 5000 } = {}) {
  const root = String(dir || '').trim()
  if (!root) throw new Error('long-memory: 记忆目录为空')
  ensureDir(root)
  const eventFile = path.join(root, EVENT_FILE)
  const snapFile = path.join(root, SNAPSHOT)
  const revDir = path.join(root, REVISIONS)
  const pendingDir = path.join(root, PENDING)

  /** id → 视图条目 { memory, recallAt, recallCount, forgottenAt, forgetReason } */
  const view = new Map()
  let lastEventTs = 0
  let replayOffset = 0 // 已回放进来的字节数（避开重复回放）
  const watermarks = {} // scope → 上次实际喂给模型的最新一条消息 ts
  const organizeCommits = {} // 每个 scope 最后一批：供待提交文件未清理/重启时去重
  const prepared = new Map() // 写准备文件失败时，当前进程仍可复用已提取结果
  let logId = '' // 旧日志为空；新压缩日志用代号识别，不能沿用上一代快照 offset
  let lastOrganizeAt = 0
  let lastOrganizeResult = null
  let lastError = ''
  let events = 0
  /** 上次回放时发现文件末尾有“写到一半的残行”（下一个 append 要先补换行）。 */
  let tailBroken = false
  let appendUncertain = false

  // ── 回放 ────────────────────────────────────────────────────────────────
  function applyEvent(ev, { count = true } = {}) {
    if (!ev || typeof ev !== 'object') return
    const at = Number(ev.at) || 0
    if (at > lastEventTs) lastEventTs = at
    if (count) events += 1
    if (ev.op === 'checkpoint') {
      logId = String(ev.logId || '')
      Object.assign(watermarks, ev.watermarks || {})
      Object.assign(organizeCommits, ev.organizeCommits || {})
      lastOrganizeAt = Number(ev.lastOrganizeAt) || 0
      lastOrganizeResult = ev.lastOrganizeResult || null
      lastError = String(ev.lastError || '')
      return
    }
    if (ev.op === 'watermark') {
      const scope = String(ev.scope || '')
      if (scope && Number(ev.watermark) > 0) watermarks[scope] = Math.max(Number(watermarks[scope]) || 0, Number(ev.watermark))
      return
    }
    if (ev.op === 'organize_batch') {
      const scope = String(ev.scope || '')
      if (!scope || !ev.batchId || !Array.isArray(ev.actions)) throw new Error('整理批次事件无效')
      if (organizeCommits[scope]?.batchId === ev.batchId) return
      if ((Number(watermarks[scope]) || 0) >= Number(ev.watermark)) return
      // 在任何操作生效前校验整个批次，不能有半批跨会话写入。
      const available = new Map([...view.values()].map((r) => [String(r.memory.id), String(r.memory.scope)]))
      for (const action of ev.actions) {
        if (action.op === 'add') {
          if (String(action.memory?.scope || '') !== scope || !action.memory?.id || !String(action.memory?.text || '').trim()) throw new Error('整理批次记忆来源不匹配')
          available.set(String(action.memory.id), scope)
        } else if (['boost', 'state'].includes(action.op)) {
          if (available.get(String(action.id || '')) !== scope) throw new Error('整理批次更新来源不匹配')
          if (action.op === 'state' && !MEMORY_STATES.has(String(action.state || ''))) throw new Error('整理批次计划状态无效')
        } else throw new Error('整理批次操作无效')
      }
      for (const action of ev.actions) applyEvent(action, { count: false })
      watermarks[scope] = Number(ev.watermark)
      // 去重回执只留ID/计数，不把已硬删的正文永久复制进压缩头与快照。
      const { items: _items, ...receipt } = ev.result || {}
      organizeCommits[scope] = { batchId: String(ev.batchId), watermark: Number(ev.watermark), result: receipt }
      return
    }
    if (ev.op === 'add' && ev.memory && ev.memory.id) {
      view.set(String(ev.memory.id), {
        memory: { ...ev.memory },
        recallAt: Number(ev.memory.lastRecalledAt) || 0,
        recallCount: Number(ev.memory.recallCount) || 0,
        forgottenAt: Number(ev.memory.forgottenAt) || 0,
        forgetReason: String(ev.memory.forgetReason || ''),
      })
      return
    }
    if (ev.op === 'purgeMany' && Array.isArray(ev.ids)) {
      for (const id of ev.ids) view.delete(String(id))
      return
    }
      const id = String(ev.id || '')
      if (!id) return
      if (ev.op === 'purge') { view.delete(id); return }
      const row = view.get(id)
      if (!row) return
      if (ev.op === 'recall') {
      row.recallAt = Math.max(row.recallAt, at)
      row.recallCount += 1
      row.memory.lastRecalledAt = row.recallAt
      row.memory.recallCount = row.recallCount
    } else if (ev.op === 'reinforce') {
      row.memory.lastReinforcedAt = Math.max(Number(row.memory.lastReinforcedAt) || 0, at)
      row.memory.reinforceCount = (Number(row.memory.reinforceCount) || 0) + 1
      row.recallAt = Math.max(row.recallAt, at)
      row.recallCount += 1
      row.memory.lastRecalledAt = row.recallAt
      row.memory.recallCount = row.recallCount
    } else if (ev.op === 'forget') {
      row.forgottenAt = at || Date.now()
      row.forgetReason = String(ev.reason || '')
      row.memory.forgottenAt = row.forgottenAt
      row.memory.forgetReason = row.forgetReason
    } else if (ev.op === 'restore') {
      row.forgottenAt = 0
      row.forgetReason = ''
      row.memory.forgottenAt = 0
      row.memory.forgetReason = ''
      row.memory.restoredAt = at
    } else if (ev.op === 'boost') {
      const v = Number(ev.importance)
      if (Number.isFinite(v)) row.memory.importance = Math.max(0, Math.min(1, v))
      if (Array.isArray(ev.tags) && ev.tags.length) row.memory.tags = ev.tags.slice(0, 12).map(String)
    } else if (ev.op === 'edit') {
      if (ev.changes && typeof ev.changes === 'object' && !Array.isArray(ev.changes)) Object.assign(row.memory, ev.changes)
      for (const key of Array.isArray(ev.unset) ? ev.unset : []) delete row.memory[String(key)]
      row.memory.updatedAt = at
    } else if (ev.op === 'state') {
      const states = ['active', 'completed', 'cancelled', 'superseded', 'expired', 'stale']
      if (states.includes(String(ev.state || ''))) row.memory.state = String(ev.state)
      row.memory.stateUpdatedAt = at
      if (Number.isFinite(Number(ev.dueAt))) row.memory.dueAt = Number(ev.dueAt)
      if (Array.isArray(ev.relatedIds)) row.memory.relatedIds = [...new Set(ev.relatedIds.map(String))].slice(0, 12)
    } else if (ev.op === 'lifecycle') {
      if (!['current', 'history', 'forgotten'].includes(String(ev.state || ''))) return
      if (ev.state === 'forgotten') {
        row.forgottenAt = at || Date.now()
        row.forgetReason = String(ev.reason || '控制台手动忘掉')
        row.memory.forgottenAt = row.forgottenAt
        row.memory.forgetReason = row.forgetReason
      } else {
        row.forgottenAt = 0
        row.forgetReason = ''
        row.memory.forgottenAt = 0
        row.memory.forgetReason = ''
        row.memory.viewState = ev.state
        row.memory.restoredAt = at
        if (ev.state === 'current' && ['plan', 'commitment'].includes(String(row.memory.memoryType || '')) && row.memory.state !== 'active') {
          row.memory.state = 'active'
          row.memory.stateUpdatedAt = at
        }
      }
    }
  }

  /** 从字节 offset 开始按行回放；半行（写到一半崩了）跳过并记住断点。 */
  function replayFrom(offset) {
    let buf = null
    try { buf = fs.readFileSync(eventFile) } catch { replayOffset = 0; return }
    if (!(offset > 0)) offset = 0
    // 末尾不带换行的那段 = 写到一半的记录，整段跳过；下一个 append 会把它接成一条坏行，
    // **必须从它开头重新算断点**，否则新写的记录会跟着半行一起被跳过（静默丢数据）。
    let body = buf.toString('utf8')
    if (body.length && !body.endsWith('\n')) {
      tailBroken = true
      const cut = body.lastIndexOf('\n')
      body = cut >= 0 ? body.slice(0, cut + 1) : ''
    }
    const start = Math.min(offset, Buffer.byteLength(body, 'utf8'))
    const tail = Buffer.from(body, 'utf8').subarray(start).toString('utf8')
    replayOffset = start + Buffer.byteLength(tail, 'utf8')
    for (const line of tail.split('\n')) {
      const t = stripBom(line).trim()
      if (!t) continue
      try {
        applyEvent(JSON.parse(t))
      } catch {
        // 坏行（写到一半）→ 跳过，不炸整个库；下次 compact 会把坏行洗掉
        try { log.warn?.(`[long-memory] 跳过一行坏事件（长度 ${t.length}）`) } catch { /* ignore */ }
      }
    }
  }

  function load() {
    let snap = null
    try { snap = JSON.parse(stripBom(fs.readFileSync(snapFile, 'utf8'))) } catch { snap = null }
    let fileLogId = ''
    try {
      const first = stripBom(fs.readFileSync(eventFile, 'utf8').split('\n', 1)[0])
      const head = JSON.parse(first)
      if (head.op === 'checkpoint') fileLogId = String(head.logId || '')
    } catch { /* 旧日志没有代号；保持旧格式兼容 */ }
    if (snap && Array.isArray(snap.memories) && String(snap.logId || '') === fileLogId) {
      logId = fileLogId
      for (const m of snap.memories) {
        if (!m || !m.id) continue
        view.set(String(m.id), {
          memory: { ...m },
          recallAt: Number(m.lastRecalledAt) || 0,
          recallCount: Number(m.recallCount) || 0,
          forgottenAt: Number(m.forgottenAt) || 0,
          forgetReason: String(m.forgetReason || ''),
        })
      }
      for (const [k, v] of Object.entries(snap.watermarks || {})) watermarks[k] = Number(v) || 0
      Object.assign(organizeCommits, snap.organizeCommits || {})
      lastOrganizeAt = Number(snap.lastOrganizeAt) || 0
      lastOrganizeResult = snap.lastOrganizeResult || null
      lastError = String(snap.lastError || '')
      replayFrom(Number(snap.eventBytes) || 0)
    } else {
      view.clear()
      replayFrom(0)
    }
    // 历史事件数只用于“要不要 compact”的判断，粗略即可
    if (events === 0) events = view.size
  }

  function snapshot() {
    const list = [...view.values()].map((r) => r.memory)
    const payload = {
      version: 1,
      logId,
      savedAt: Date.now(),
      eventBytes: replayOffset,
      memories: list,
      watermarks,
      organizeCommits,
      lastOrganizeAt,
      lastOrganizeResult,
      lastError,
    }
    writeJsonFileSync(snapFile, payload)
  }

  function append(ev, { durable = false } = {}) {
    if (appendUncertain) {
      syncFile(eventFile)
      replayFrom(replayOffset)
      appendUncertain = false
    }
    const line = `${JSON.stringify(ev)}\n`
    // 上一段是写到一半的残行（没换行结尾）→ 先补换行把它关成一整行坏行，
    // 否则新事件会粘上去、跟着残行一起被判成坏行（静默丢数据）。
    try {
      if (tailBroken) {
        fs.appendFileSync(eventFile, '\n')
        replayOffset = fs.statSync(eventFile).size
        tailBroken = false
      }
      fs.appendFileSync(eventFile, line)
      if (durable) syncFile(eventFile)
      replayOffset = fs.statSync(eventFile).size
      events += 1
      lastEventTs = Math.max(lastEventTs, Number(ev.at) || 0)
    } catch (e) {
      appendUncertain = true
      throw e
    }
  }

  load()

  function syncFile(file) {
    const fd = fs.openSync(file, 'a')
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  }

  const preparedFile = (scope) => path.join(pendingDir, `${createHash('sha256').update(String(scope)).digest('hex')}.json`)
  function validatePrepared(batch) {
    const scope = String(batch?.scope || '')
    if (!/^(private|group):\d{1,12}$/.test(scope) || !/^[a-f0-9]{64}$/.test(String(batch?.batchId || '')) || !Number.isFinite(Number(batch.watermark)) || !(Number(batch.watermark) > 0)) throw new Error('整理待提交批次格式无效')
    if (!Array.isArray(batch.memories) || batch.memories.length > 20 || !Array.isArray(batch.updates) || batch.updates.length > 20) throw new Error('整理待提交批次超出上限')
    for (const memory of batch.memories) {
      if (String(memory?.scope || '') !== scope || String(memory?.key || scope) !== scope) throw new Error('整理待提交批次来源不匹配')
      storedMemory(memory)
    }
    for (const change of batch.updates) if (!change?.id || !MEMORY_STATES.has(String(change.state || ''))) throw new Error('整理待提交计划更新无效')
    return copyJson({ ...batch, version: 1, scope, watermark: Number(batch.watermark) })
  }

  function pendingBatch(scope) {
    const key = String(scope || '')
    if (prepared.has(key)) return copyJson(prepared.get(key))
    const file = preparedFile(key)
    let text
    try { text = fs.readFileSync(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return null; throw e }
    const batch = validatePrepared(JSON.parse(stripBom(text)))
    if (batch.scope !== key) throw new Error('整理待提交文件作用域不匹配')
    prepared.set(key, batch)
    return copyJson(batch)
  }

  function pendingScopes() {
    const scopes = new Set(prepared.keys())
    let names = []
    try { names = fs.readdirSync(pendingDir) } catch (e) { if (e.code !== 'ENOENT') throw e }
    for (const name of names.filter((n) => /^[a-f0-9]{64}\.json$/.test(n))) {
      try {
        const batch = validatePrepared(JSON.parse(stripBom(fs.readFileSync(path.join(pendingDir, name), 'utf8'))))
        if (path.basename(preparedFile(batch.scope)) !== name) throw new Error('整理待提交文件作用域不匹配')
        scopes.add(batch.scope)
      } catch (e) { log.warn?.(`[long-memory] 待提交批次不可自动恢复: ${e.message}`) }
    }
    return [...scopes]
  }

  function prepareBatch(input) {
    const batch = validatePrepared(input)
    const previous = pendingBatch(batch.scope)
    if (previous && previous.batchId !== batch.batchId) throw new Error('这个会话仍有尚未提交的记忆批次')
    prepared.set(batch.scope, batch)
    ensureDir(pendingDir)
    const file = preparedFile(batch.scope)
    writeJsonFileSync(file, batch, { mode: 0o600 })
    syncFile(file)
    return copyJson(batch)
  }

  function clearPrepared(scope) {
    try { fs.unlinkSync(preparedFile(scope)); prepared.delete(scope) }
    catch (e) { if (e.code === 'ENOENT') prepared.delete(scope); else log.warn?.(`[long-memory] 待提交批次清理失败（已提交，重试不会重复）: ${e.message}`) }
  }

  function commitBatch(scope) {
    const key = String(scope || '')
    const batch = pendingBatch(key)
    if (!batch) return { ok: false, code: 'no_pending_batch', reason: '没有待提交的记忆批次' }
    prepareBatch(batch)
    // 上次写入可能在“完整写完但抛错”之后中断：先同步并重放尾部再判断，不能盲目追加。
    syncFile(eventFile)
    replayFrom(replayOffset)
    appendUncertain = false
    if (organizeCommits[key]?.batchId === batch.batchId) {
      const result = copyJson(organizeCommits[key].result)
      clearPrepared(key)
      const items = (result.ids || []).map((id) => view.get(String(id))?.memory)
        .filter((m) => m && m.scope === key && !Number(m.forgottenAt)).map((m) => m.text)
      return { ...result, items, recovered: true }
    }
    if ((Number(watermarks[key]) || 0) >= batch.watermark) throw new Error('待提交批次已过期，未重复写入')
    const at = Date.now()
    const actions = []
    const candidateRows = new Map([...view.values()].map((r) => [r.memory.id, { ...r.memory }]))
    let updated = 0
    for (const change of batch.updates) {
      const memory = candidateRows.get(String(change.id))
      if (!memory || memory.scope !== key || !['plan', 'commitment'].includes(memory.memoryType)) throw new Error('待提交计划不属于当前会话')
      actions.push({ op: 'state', id: memory.id, state: change.state, at })
      memory.state = change.state
      updated += 1
    }
    const ids = []
    const obsolete = new Set([...candidateRows.values()].filter(m => m.scope === key)
      .flatMap(m => (m.revisions || []).map(rev => normalizedText(rev.text))))
    for (let i = 0; i < batch.memories.length; i += 1) {
      const input = batch.memories[i]
      if (obsolete.has(normalizedText(input.text))) continue
      const duplicate = [...candidateRows.values()].find((m) => !Number(m.forgottenAt) && m.scope === key &&
        normalizedText(m.text) === normalizedText(input.text) && (m.dueAt || 0) === (input.dueAt || 0))
      if (duplicate) {
        const importance = Math.max(Number(duplicate.importance) || 0, Number(input.importance) || 0)
        const tags = [...new Set([...(duplicate.tags || []), ...(input.tags || [])])].slice(0, 12).map(String)
        actions.push({ op: 'boost', id: duplicate.id, importance, tags, at })
        Object.assign(duplicate, { importance, tags })
        ids.push(duplicate.id)
      } else {
        const memory = storedMemory({ ...input, origin: 'organize' }, `m_batch_${batch.batchId.slice(0, 24)}_${i}`)
        if (candidateRows.has(memory.id)) throw new Error('整理批次记忆 ID 冲突')
        actions.push({ op: 'add', at, memory })
        candidateRows.set(memory.id, memory)
        ids.push(memory.id)
      }
    }
    const result = { ok: true, scope: key, added: ids.length, ids, updated, updates: batch.updates, items: ids.map(id => candidateRows.get(id).text), ms: batch.ms, ...(batch.input || {}), batchId: batch.batchId }
    const ev = { op: 'organize_batch', at, scope: key, batchId: batch.batchId, watermark: batch.watermark, actions, result }
    append(ev, { durable: true })
    applyEvent(ev, { count: false })
    try { snapshot() } catch (e) { log.warn?.(`[long-memory] 批次已写入日志，快照待恢复: ${e.message}`) }
    clearPrepared(key)
    return result
  }

  /** 提升重要性并（可选）补标签：一个事件同时记两件事，回放时也一起生效。 */
  function boostEntry(id, importance, tags) {
    const row = view.get(String(id))
    if (!row) return false
    const v = Math.max(0, Math.min(1, Number(importance)))
    const ev = { op: 'boost', id: String(id), at: Date.now(), ...(Number.isFinite(v) ? { importance: v } : {}) }
    if (Array.isArray(tags) && tags.length) ev.tags = tags.slice(0, 12).map(String)
    append(ev)
    if (Array.isArray(tags) && tags.length) row.memory.tags = ev.tags
    applyEvent(ev)
    return true
  }

  // 先回收旧事件流（体积回收），再写快照：顺序反了会把“被压缩掉的字节数”当成回放起点，快照之后的事件就丢了。
  function saveNow() {
    const result = compactImpl()
    if (!result.ok) log.warn?.(`[long-memory] 压缩失败：${result.error}`)
    if (result.compacted) return
    snapshot()
  }

  /** 归档旧事件流：把当前视图重写成一对新的 {快照, jsonl}，事件数归零（体积回收）。 */
  function compactImpl() {
    if (events < maxEventsBeforeCompact) return { ok: true, compacted: false }
    try {
      backupBook('compact')
      // 先把当前视图 → 新的 jsonl（一记忆一行 add），再写快照指向它的末尾
      const tmp = path.join(root, `${EVENT_FILE}.tmp-${process.pid}`)
      const nextLogId = randomUUID()
      let size = 0
      const fd = fs.openSync(tmp, 'w')
      try {
        const header = `${JSON.stringify({ op: 'checkpoint', at: Date.now(), logId: nextLogId, watermarks, organizeCommits, lastOrganizeAt, lastOrganizeResult, lastError })}\n`
        fs.writeSync(fd, header)
        size += Buffer.byteLength(header, 'utf8')
        for (const r of view.values()) {
          const line = `${JSON.stringify({ op: 'add', at: Date.now(), memory: r.memory })}\n`
          fs.writeSync(fd, line)
          size += Buffer.byteLength(line, 'utf8')
        }
        fs.fsyncSync(fd)
      } finally { fs.closeSync(fd) }
      fs.renameSync(tmp, eventFile)
      logId = nextLogId
      replayOffset = size
      events = view.size + 1
      snapshot()
      return { ok: true, compacted: true, entries: view.size }
    } catch (e) {
      return { ok: false, compacted: false, error: String(e?.message || e) }
    }
  }

  /** 变更前写入独立备份。即使同一毫秒内连续操作也要保留不同版本。 */
  function backupBook(tag) {
    try {
      if (appendUncertain) { syncFile(eventFile); replayFrom(replayOffset); appendUncertain = false }
      ensureDir(revDir)
      const ts = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 17)
      const name = `book-${ts}-${randomUUID()}.json`
      writeJsonFileSync(path.join(revDir, name), {
        tag, savedAt: Date.now(), memories: [...view.values()].map((r) => r.memory), watermarks,
      })
      const files = fs.readdirSync(revDir).filter(n => n !== name && /^book-\d{17}(?:-[a-f0-9-]{36})?\.json$/.test(n)).sort()
      while (files.length >= KEEP_REVISIONS) {
        const f = files.shift()
        try { fs.unlinkSync(path.join(revDir, f)) } catch { /* ignore */ }
      }
    } catch (e) {
      log.warn?.(`[long-memory] 备份失败: ${e.message}`)
      throw new Error('无法创建记忆备份，已停止操作。请检查记忆目录的写入权限和剩余空间。')
    }
  }

  function backupPurgedMemories(memories) {
    try {
      if (appendUncertain) { syncFile(eventFile); replayFrom(replayOffset); appendUncertain = false }
      ensureDir(revDir)
      const ts = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 17)
      const name = `purge-${ts}-${randomUUID()}.json`
      writeJsonFileSync(path.join(revDir, name), { tag: 'purge', savedAt: Date.now(), memories }, { mode: 0o600 })
      const files = fs.readdirSync(revDir).filter(n => /^purge-\d{17}-[a-f0-9-]{36}\.json$/.test(n)).sort()
      while (files.length > KEEP_REVISIONS) {
        const file = files.shift()
        try { fs.unlinkSync(path.join(revDir, file)) } catch { /* ignore */ }
      }
    } catch (e) {
      log.warn?.(`[long-memory] 删除记录快照失败: ${e.message}`)
      throw new Error('无法保存本次删除记录快照，已停止操作。请检查记忆目录的写入权限和剩余空间。')
    }
  }

  const api = {
    dir: root,
    /** 当前全部条目（含已遗忘；含内部 recall 状态）。返回浅拷贝，别改内部对象。 */
    all() {
      return [...view.values()].map(r => ({ ...r.memory }))
    },
    get(id) {
      const r = view.get(String(id))
      return r ? { ...r.memory } : null
    },
    size() { return view.size },

    /**
     * 新增一条记忆。同作用域内“文本几乎一样”的视为重复 → 合并（提高重要性、补标签），返回 {merged:true}。
     * @param {object} m 已校验的记忆对象（不含 id 也行，这里补）
     */
    add(m) {
      if (appendUncertain) { syncFile(eventFile); replayFrom(replayOffset); appendUncertain = false }
      const scope = String(m.scope || m.key || '')
      if (!scope) throw new Error('记忆缺少作用域 scope')
      // 去重：同作用域、未遗忘、文本归一后相同（先做便宜的相等比较，再交给调用方做相似合并）
      for (const r of view.values()) {
        if (r.forgottenAt) continue
        if (String(r.memory.scope || '') !== scope) continue
        if (normalizedText(r.memory.text) === normalizedText(m.text)) {
          if (m.origin === 'manual' && m.dueAt && (m.alarmId !== r.memory.alarmId || (!m.alarmId && m.dueAt !== r.memory.dueAt))) {
            return { ok: false, reason: '已有同名记忆，期限或闹钟不同。请核对原记录，未改写。' }
          }
          const imp = Math.max(Number(r.memory.importance) || 0, Number(m.importance) || 0)
          const tags = [...new Set([...(r.memory.tags || []), ...(Array.isArray(m.tags) ? m.tags : [])])]
          boostEntry(r.memory.id, imp, tags)
          return { ok: true, merged: true, id: r.memory.id }
        }
      }
      const memory = storedMemory(m)
      // 同秒新增可能抽到相同短码。写入前查全库（含已遗忘），把最终 ID 一并落盘。
      const baseId = memory.id
      if (m.id && view.has(baseId)) return { ok: false, reason: '记忆 ID 已存在，已跳过冲突条目' }
      for (let n = 2; view.has(memory.id); n++) memory.id = baseId + '_' + n
      append({ op: 'add', at: Date.now(), memory })
      applyEvent({ op: 'add', memory, at: Date.now() })
      return { ok: true, merged: false, id: memory.id }
    },

    /** 记录展示次数，保留原来的衰减起点。 */
    markRecalled(ids, at = Date.now()) {
      const out = []
      for (const id of ids || []) {
        if (!view.has(String(id))) continue
        const ev = { op: 'recall', id: String(id), at }
        append(ev)
        applyEvent(ev)
        out.push(String(id))
      }
      return out
    },

    /** 真正沿当前话题想起：记录统计，并延长衰减计时。 */
    reinforce(ids, at = Date.now()) {
      const out = []
      for (const id of ids || []) {
        if (!view.has(String(id))) continue
        const ev = { op: 'reinforce', id: String(id), at }
        append(ev); applyEvent(ev)
        out.push(String(id))
      }
      return out
    },

    /** 更新计划/承诺状态；只记录状态变化，不删除原始经历。 */
    setState(id, state, { scope = '', dueAt, relatedIds = [] } = {}) {
      const row = view.get(String(id))
      const allowed = ['active', 'completed', 'cancelled', 'superseded', 'expired', 'stale']
      if (!row || !['plan', 'commitment'].includes(String(row.memory.memoryType || '')) || !allowed.includes(String(state))) return false
      if (scope && String(row.memory.scope || '') !== String(scope)) return false
      const ev = {
        op: 'state', id: String(id), state: String(state), at: Date.now(),
        ...(Number.isFinite(Number(dueAt)) && Number(dueAt) > 0 ? { dueAt: Number(dueAt) } : {}),
        ...(Array.isArray(relatedIds) && relatedIds.length ? { relatedIds: [...new Set(relatedIds.map(String))].slice(0, 12) } : {}),
      }
      append(ev); applyEvent(ev)
      return true
    },

    forget(id, reason = '衰减') {
      if (!view.has(String(id))) return false
      const ev = { op: 'forget', id: String(id), at: Date.now(), reason }
      append(ev); applyEvent(ev)
      return true
    },

    restore(id) {
      if (!view.has(String(id))) return false
      const ev = { op: 'restore', id: String(id), at: Date.now() }
      append(ev); applyEvent(ev)
      return true
    },

    boost(id, importance) {
      if (!view.has(String(id))) return false
      const v = Math.max(0, Math.min(1, Number(importance)))
      if (!Number.isFinite(v)) return false
      const ev = { op: 'boost', id: String(id), importance: v, at: Date.now() }
      append(ev); applyEvent(ev)
      return true
    },

    /** 完整编辑可维护字段；scope 变更只允许调用方再做作用域策略校验。 */
    edit(id, patch, { correctionMessageId } = {}) {
      const row = view.get(String(id))
      if (!row) return false
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('编辑内容必须是对象')
      const allowed = new Set(['text', 'tags', 'importance', 'memoryType', 'state', 'dueAt', 'relatedIds', 'entities', 'scope'])
      const unknown = Object.keys(patch).filter((key) => !allowed.has(key))
      if (unknown.length) throw new Error('不能编辑字段：' + unknown.join(', '))

      const changes = {}
      const unset = new Set()
      const old = row.memory
      const nextScope = Object.prototype.hasOwnProperty.call(patch, 'scope') ? String(patch.scope || '').trim() : String(old.scope || '')
      if (!/^(private|group):\d{1,12}$/.test(nextScope)) throw new Error('会话必须是 private:QQ 或 group:群号')
      if (nextScope !== String(old.scope || '')) {
        changes.scope = nextScope
        changes.key = nextScope
        changes.kind = nextScope.startsWith('group:') ? 'group' : 'private'
        changes.relatedIds = []
        changes.sourceMsgIds = []
        changes.sourceKind = 'moved'
        unset.add('sourceAt')
        unset.add('alarmId')
        unset.add('revisions')
      }

      if (Object.prototype.hasOwnProperty.call(patch, 'text')) {
        const text = String(patch.text || '').replace(/\s+/g, ' ').trim()
        if (!text) throw new Error('记忆正文不能为空')
        if (text.length > 2000) throw new Error('记忆正文不能超过 2000 字')
        changes.text = text
        if (text !== old.text && nextScope === old.scope) {
          const prior = { text: old.text, at: Date.now(), sourceKind: old.sourceKind || 'legacy', sourceMsgIds: old.sourceMsgIds || [] }
          if (old.sourceAt) prior.sourceAt = old.sourceAt
          changes.revisions = [...(old.revisions || []), prior].slice(-10)
          changes.sourceKind = correctionMessageId == null ? 'edited' : 'corrected'
          unset.add('sourceAt')
          changes.sourceMsgIds = correctionMessageId == null ? [] : [correctionMessageId]
        }
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'tags')) {
        if (!Array.isArray(patch.tags)) throw new Error('标签必须是数组')
        if (patch.tags.length > 12) throw new Error('标签最多 12 个')
        const tags = [...new Set(patch.tags.map((tag) => String(tag || '').trim()).filter(Boolean))]
        if (tags.some((tag) => tag.length > 32)) throw new Error('单个标签不能超过 32 字')
        changes.tags = tags
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'entities')) {
        if (!Array.isArray(patch.entities)) throw new Error('关联人物必须是数组')
        if (patch.entities.length > 8) throw new Error('关联人物最多 8 个')
        changes.entities = patch.entities.map((entity) => {
          const row = typeof entity === 'object' && entity ? entity : { name: entity }
          const qq = String(row.qq || '').trim()
          const name = String(row.name || '').trim()
          if (qq && !/^\d{4,12}$/.test(qq)) throw new Error('关联人物 QQ 必须是 4~12 位数字')
          if (!qq && !name) throw new Error('关联人物必须填写 QQ 或名字')
          if (name.length > 64) throw new Error('关联人物名字不能超过 64 字')
          return { qq, name }
        })
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'importance')) {
        const importance = Number(patch.importance)
        if (!Number.isFinite(importance) || importance < 0 || importance > 1) throw new Error('重要性要在 0~1 之间')
        changes.importance = importance
      }

      const nextType = Object.prototype.hasOwnProperty.call(patch, 'memoryType')
        ? String(patch.memoryType || '') : String(old.memoryType || 'fact')
      if (Object.prototype.hasOwnProperty.call(patch, 'memoryType')) {
        if (!MEMORY_TYPES.has(nextType)) throw new Error('记忆类型不合法')
        changes.memoryType = nextType
        if (['plan', 'commitment'].includes(nextType) && !['plan', 'commitment'].includes(String(old.memoryType || ''))) {
          changes.state = 'active'
        }
        if (!['plan', 'commitment'].includes(nextType)) {
          unset.add('alarmId')
          unset.add('state')
          if (['plan', 'commitment'].includes(old.memoryType)) unset.add('dueAt')
          unset.add('stateUpdatedAt')
        }
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'state')) {
        if (!['plan', 'commitment'].includes(nextType)) throw new Error('只有计划或承诺可以设置状态')
        const state = String(patch.state || '')
        if (!MEMORY_STATES.has(state)) throw new Error('计划状态不合法')
        changes.state = state
        changes.stateUpdatedAt = Date.now()
        unset.delete('state')
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'dueAt')) {
        const rawDue = patch.dueAt
        if (old.alarmId && !unset.has('alarmId') && Number(rawDue) !== old.dueAt) throw new Error('关联记忆请从闹钟改时')
        if (rawDue == null || rawDue === '') {
          unset.add('dueAt')
        } else {
          const numeric = Number(rawDue)
          const dueAt = Number.isFinite(numeric) && numeric > 0 ? numeric : Date.parse(String(rawDue))
          if (!Number.isFinite(new Date(dueAt).getTime()) || dueAt <= 0) throw new Error('截止日期无效')
          changes.dueAt = dueAt
          unset.delete('dueAt')
        }
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'relatedIds')) {
        if (!Array.isArray(patch.relatedIds)) throw new Error('关联 ID 必须是数组')
        if (patch.relatedIds.length > 12) throw new Error('关联记忆最多 12 条')
        const relatedIds = [...new Set(patch.relatedIds.map((value) => String(value || '').trim()).filter(Boolean))]
        for (const relatedId of relatedIds) {
          const target = view.get(relatedId)
          if (!target || relatedId === String(id)) throw new Error('关联记忆不存在或不能关联自身：' + relatedId)
          if (String(target.memory.scope || '') !== nextScope) throw new Error('关联记忆必须属于同一会话：' + relatedId)
        }
        changes.relatedIds = relatedIds
      }

      if (nextScope !== String(old.scope || '') && !Object.prototype.hasOwnProperty.call(patch, 'relatedIds')) changes.relatedIds = []
      const unsetList = [...unset].filter((key) => !Object.prototype.hasOwnProperty.call(changes, key) && Object.prototype.hasOwnProperty.call(old, key))
      const changed = Object.entries(changes).some(([key, value]) => JSON.stringify(old[key]) !== JSON.stringify(value)) || unsetList.length > 0
      if (!changed) return true

      const ev = { op: 'edit', id: String(id), at: Date.now(), changes, ...(unsetList.length ? { unset: unsetList } : {}) }
      append(ev, { durable: true })
      applyEvent(ev)
      return true
    },

    /** 硬删一条：只留本条的删除快照，再追加 purge 事件。 */
    purge(id) {
      const row = view.get(String(id))
      if (!row) return false
      backupPurgedMemories([row.memory])
      const ev = { op: 'purge', id: String(id), at: Date.now() }
      append(ev, { durable: true }); applyEvent(ev)
      return true
    },

    /** 硬删多条：只留本批被删记录的快照，再追加一个原子批次事件。 */
    purgeMany(ids) {
      const unique = [...new Set((Array.isArray(ids) ? ids : []).map(id => String(id || '').trim()).filter(Boolean))]
      if (!unique.length) return 0
      if (unique.length > 100) throw new Error('一次最多彻底删除 100 条记忆')
      const existing = unique.filter(id => view.has(id))
      if (!existing.length) return 0
      backupPurgedMemories(existing.map(id => view.get(id).memory))
      const ev = { op: 'purgeMany', ids: existing, at: Date.now() }
      append(ev, { durable: true }); applyEvent(ev)
      return existing.length
    },

    /** 设置控制台记忆视图状态；forgottenAt 仍是遗忘状态的唯一标记。 */
    setLifecycle(id, state, reason = '控制台手动忘掉') {
      const key = String(id)
      const row = view.get(key)
      if (!row) return false
      if (!['current', 'history', 'forgotten'].includes(String(state || ''))) throw new Error('记忆状态无效')
      if (state === 'forgotten' && row.forgottenAt) return true
      if (state === 'current' && !row.forgottenAt && row.memory.viewState === 'current') return true
      if (state === 'history' && !row.forgottenAt && row.memory.viewState === 'history') return true
      const ev = { op: 'lifecycle', id: key, state, at: Date.now(), ...(state === 'forgotten' ? { reason } : {}) }
      append(ev, { durable: true }); applyEvent(ev)
      return true
    },

    // ── 水位 / 整理账 ──
    pendingOrganizeBatch: pendingBatch,
    pendingOrganizeScopes: pendingScopes,
    prepareOrganizeBatch: prepareBatch,
    commitOrganizeBatch: commitBatch,
    watermarkOf(scope) { return Number(watermarks[String(scope)]) || 0 },
    setWatermark(scope, ts) {
      const v = Number(ts)
      if (!(v > 0)) return
      const ev = { op: 'watermark', at: Date.now(), scope: String(scope), watermark: v }
      append(ev, { durable: true })
      applyEvent(ev, { count: false })
      try { snapshot() } catch { /* ignore */ }
    },
    recordOrganize({ at = Date.now(), result = null, error = '' } = {}) {
      lastOrganizeAt = at
      lastOrganizeResult = result
      lastError = String(error || '')
      try { snapshot() } catch { /* ignore */ }
    },
    statsOrganize() {
      return { lastOrganizeAt, lastResult: lastOrganizeResult, lastError }
    },

    /** 当前视图落成快照（按需调用：写完一轮整理后）。 */
    save() { saveNow() },

    /** 导出（md / json）文本。 */
    exportText(format = 'md') {
      const rows = [...view.values()].map((r) => r.memory).filter((m) => String(m.text || '').trim())
      rows.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
      if (format === 'json') return JSON.stringify(rows, null, 2)
      const lines = ['# 长期记忆导出', '', `共 ${rows.length} 条`, '']
      let lastScope = ''
      for (const m of rows) {
        if (m.scope !== lastScope) {
          lastScope = m.scope
          lines.push('', `## ${lastScope}`, '')
        }
        const mark = Number(m.forgottenAt) > 0 ? '（已遗忘）' : ''
        const imp = Number(m.importance || 0).toFixed(2)
        lines.push(`- [${m.id}] (${new Date(m.createdAt).toISOString().slice(0, 10)}｜重要 ${imp}${mark}) ${String(m.text).replace(/\s+/g, ' ')}`)
      }
      return lines.join('\n') + '\n'
    },

    /** 导入：接受 exportText('json') 的数组；返回 {added, skipped}。 */
    importJson(text) {
      let list = []
      try { list = JSON.parse(String(text || '')) } catch { throw new Error('导入内容不是合法 JSON') }
      if (!Array.isArray(list)) throw new Error('导入内容必须是记忆数组')
      if (list.length) backupBook('import')
      let added = 0
      const skipped = []
      for (const m of list) {
        try {
          if (!m || !String(m.text || '').trim()) { skipped.push('空正文'); continue }
          const r = api.add({ ...m, origin: 'import' })
          if (!r.ok) skipped.push(r.reason)
          else if (!r.merged) added += 1
        } catch (e) { skipped.push(String(e?.message || e)) }
      }
      try { snapshot() } catch { /* ignore */ }
      return { added, skipped: skipped.slice(0, 20) }
    },

    /** 给控制台“为什么会被想起来”用的分项。 */
    diagnose(id) {
      const r = view.get(String(id))
      if (!r) return null
      return { memory: r.memory, recallAt: r.recallAt, recallCount: r.recallCount }
    },

  }

  // 导出前统一把 api 交回去：方法之间不互相 `this.xxx` 调用，避免解构后静默失效。
  return api
}

