import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createEvent } from '../contracts.js'
import { writeJsonFileSync, readJsonFile } from '../platform/atomic.js'

const abortError = () => Object.assign(new Error('持续会话等待已取消'), { name: 'AbortError' })
const chatPattern = /^(group|private):\d{1,12}$/
const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex')
const jsonCopy = value => value == null ? value : JSON.parse(JSON.stringify(value))
const inlineMedia = /^(?:base64:\/\/|data:[^,]*;base64,)/i
const VIDEO_SLOT = 'video-read:seg'

function copySource(value) {
  if (typeof value === 'string') return inlineMedia.test(value) ? undefined : value
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map(copySource).filter(item => item !== undefined)
  if (typeof value !== 'object' || value instanceof Promise || ArrayBuffer.isView(value)) return undefined
  const result = {}
  for (const [key, item] of Object.entries(value)) {
    const kept = copySource(item)
    if (kept !== undefined) result[key] = kept
  }
  return result
}

/** Only retain the normalized message; runtime objects and tool grants never enter the spool. */
function packEvent(ev) {
  const event = {}
  for (const name of ['chatKey', 'isGroup', 'groupId', 'messageId', 'sender', 'time', 'subType', 'text',
    'rawText', 'rawSegments', 'mentionedSelf', 'replyToId', 'images', 'files', 'cards', 'forwards',
    'quotedSenderQq', 'quotedSenderId', 'wake', 'hint']) {
    if (ev[name] !== undefined) event[name] = ['rawSegments', 'images', 'files', 'forwards'].includes(name)
      ? copySource(ev[name]) : jsonCopy(ev[name])
  }
  const scratch = {}
  if (ev._scratch?.faceText) scratch.faceText = ev._scratch.faceText
  if (Array.isArray(ev._scratch?.forwards)) scratch.forwards = copySource(ev._scratch.forwards)
  const video = ev._scratch?.[VIDEO_SLOT]
  if (video?.kind === 'video' && ev.rawSegments?.some(segment => segment?.type === 'video')) {
    scratch[VIDEO_SLOT] = { kind: 'video' }
    for (const key of ['file', 'fileId', 'fileHash', 'url', 'local', 'keys']) {
      const source = copySource(video[key])
      if (source !== undefined) scratch[VIDEO_SLOT][key] = source
    }
  }
  const quote = ev._scratch?.quote
  if (quote && typeof quote === 'object') {
    const source = {}
    for (const key of ['senderId', 'messageId']) {
      if (/^\d+$/.test(String(quote[key] ?? ''))) source[key] = String(quote[key])
    }
    if (Object.keys(source).length) scratch.quote = source
  }
  if (Object.keys(scratch).length) event._scratch = scratch
  // This opaque local ID joins the buffered event to the bounded, in-memory diagnostic row.
  const traceId = ev._scratch?.traceId
  if (Number.isSafeInteger(traceId) && traceId > 0) {
    event._scratch ||= {}
    event._scratch.traceId = traceId
  }
  return event
}

function unpackEvent(record) {
  const event = Object.assign(createEvent(record.event), record.event)
  event._scratch = Object.assign(Object.create(null), record.event._scratch || {})
  event._scratch.awakeMessage = { epoch: record.epoch, sequence: record.sequence }
  event._scratch.awakeNormalWake = record.normalWake
  return event
}

/** The coordinator owns collection, never the model loop or the host's inbox. */
export function createAwakeCoordinator({ dataDir, now = Date.now, log = console,
  submitBatch = async () => { throw new Error('持续会话提交入口不可用') },
  replay = async () => {}, onExpire, onFinish, onCapture, maxBatch = 20, maxChars = 12000 } = {}) {
  if (!dataDir) throw new Error('持续会话需要实例数据目录')
  const root = path.join(path.resolve(dataDir), 'awake')
  const bySession = new Map()
  const byChat = new Map()
  let stopped = false
  const batchLimit = Math.max(1, Math.min(100, Math.trunc(Number(maxBatch)) || 20))
  const charLimit = Math.max(1000, Number(maxChars) || 12000)
  const itemFile = (entry, sequence) => path.join(entry.directory, String(sequence).padStart(12, '0') + '.json')
  const admissionFile = (entry, requestId) => path.join(entry.directory, 'admitted', digest(requestId) + '.json')
  const find = value => bySession.get(String(value || '')) || byChat.get(String(value || '')) || null

  function unlink(file) {
    try { fs.unlinkSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }

  function persist(entry) {
    writeJsonFileSync(path.join(entry.directory, 'state.json'), {
      version: 1, epoch: entry.epoch, chatKey: entry.chatKey, sessionId: entry.sessionId,
      startedAt: entry.startedAt, expiresAt: entry.expiresAt, active: entry.active, reason: entry.reason || '',
      head: entry.head, tail: entry.tail, queued: entry.queued,
      admitted: entry.admitted, consumed: entry.consumed,
    }, { mode: 0o600 })
  }

  function serial(entry, fn) {
    const task = entry.tailTask.then(fn, fn)
    entry.tailTask = task.catch(() => {})
    return task
  }

  function signalWaiters(entry, reason) {
    for (const resolve of [...entry.waiters]) resolve(reason)
  }

  function snapshot(value) {
    const entries = value == null ? [...bySession.values()] : [find(value)].filter(Boolean)
    const at = now()
    const rows = entries.map(entry => ({
      chatKey: entry.chatKey, sessionId: entry.sessionId, epoch: entry.epoch,
      active: entry.active, waiting: entry.waiters.size > 0, startedAt: entry.startedAt, expiresAt: entry.expiresAt,
      idleWakeAt: entry.waiters.size ? entry.context.idleWakeAt ?? null : null,
      remainingMinutes: entry.expiresAt == null ? null : Math.max(0, Math.ceil((entry.expiresAt - at) / 60000)),
      queued: entry.queued, admitted: entry.admitted, consumed: entry.consumed,
      pendingRequestIds: [...entry.inflight.keys()],
      reason: entry.reason || '',
    }))
    return value == null ? rows : rows[0] || null
  }

  // Check the clock on use as well: a busy event loop can run the expiry timer late.
  function active(entry) {
    if (stopped || !entry?.active) return false
    if (entry.expiresAt == null || now() < entry.expiresAt) return true
    const stop = onExpire ? onExpire(entry.sessionId) : finish(entry.sessionId, { reason: 'expired' })
    void Promise.resolve(stop).catch(error => log.warn?.('[自由时间] 到期清理失败：' + error.message))
    return false
  }

  function scheduleExpiry(entry) {
    if (entry.expiresAt == null || !active(entry)) return
    entry.timer = setTimeout(() => scheduleExpiry(entry), Math.max(1, entry.expiresAt - now()))
    entry.timer.unref?.()
  }

  function start({ chatKey, sessionId, turn, minutes } = {}) {
    if (stopped) throw new Error('持续会话协调器已关闭')
    if (!chatPattern.test(String(chatKey)) || !sessionId) throw new Error('无法识别持续会话身份')
    const current = byChat.get(String(chatKey))
    if (active(current)) {
      if (current.sessionId !== String(sessionId)) throw new Error('当前聊天已绑定其他持续会话')
      if (turn) bindTurn(turn)
      return snapshot(sessionId)
    }
    const oldSession = bySession.get(String(sessionId))
    if (oldSession) throw new Error(oldSession.active ? '当前 DSH 会话已绑定其他聊天' : '上一段持续会话尚未完成回合清理')
    const epoch = crypto.randomUUID()
    const directory = path.join(root, digest(chatKey).slice(0, 20), epoch)
    fs.mkdirSync(path.join(directory, 'seen'), { recursive: true, mode: 0o700 })
    const startedAt = now()
    const entry = {
      chatKey: String(chatKey), sessionId: String(sessionId), epoch, directory,
      startedAt, expiresAt: minutes == null ? null : startedAt + minutes * 60000,
      active: true, reason: '', head: 1, tail: 0, queued: 0,
      admitted: 0, consumed: 0, tailTask: Promise.resolve(), waiters: new Set(),
      abort: new AbortController(), pendingBatch: null, lastStep: null,
      inflight: new Map(), context: Object.create(null), ended: false,
    }
    persist(entry)
    bySession.set(entry.sessionId, entry)
    byChat.set(entry.chatKey, entry)
    scheduleExpiry(entry)
    if (turn) bindTurn(turn)
    log.info?.(`[自由时间] 开启 ${entry.chatKey}`)
    return snapshot(sessionId)
  }

  function capture(ev, { normalWake = ev?.wake } = {}) {
    const entry = byChat.get(String(ev?.chatKey || ''))
    if (!active(entry) || ev?.stopped) return false
    const sequence = entry.tail + 1
    const identity = ev.messageId == null ? crypto.randomUUID() : String(ev.messageId)
    const marker = path.join(entry.directory, 'seen', digest(identity))
    let reserved = false
    try {
      const fd = fs.openSync(marker, 'wx', 0o600)
      fs.closeSync(fd)
      reserved = true
    } catch (error) {
      if (error.code === 'EEXIST') return true
      throw error
    }
    try {
      writeJsonFileSync(itemFile(entry, sequence), {
        version: 1, epoch: entry.epoch, sequence, normalWake: normalWake ? jsonCopy(normalWake) : null,
        event: packEvent(ev),
      }, { mode: 0o600 })
      entry.tail = sequence
      entry.queued += 1
      persist(entry)
    } catch (error) {
      if (reserved) try { fs.unlinkSync(marker) } catch { /* keep the original error */ }
      throw error
    }
    signalWaiters(entry, 'message')
    onCapture?.(entry.context, ev, normalWake)
    return true
  }

  function takeBatch(entry) {
    if (entry.pendingBatch) return entry.pendingBatch
    const records = []
    let characters = 0
    for (let sequence = entry.head; sequence <= entry.tail && records.length < batchLimit; sequence += 1) {
      let record
      try { record = readJsonFile(itemFile(entry, sequence)) }
      catch (error) { if (error.code === 'ENOENT') continue; throw error }
      const size = JSON.stringify(record.event).length
      if (records.length && characters + size > charLimit) break
      characters += size
      records.push(record)
    }
    if (!records.length) return null
    entry.pendingBatch = { records, requestId: crypto.randomUUID() }
    return entry.pendingBatch
  }

  function removeRecords(entry, records) {
    for (const record of records) {
      try { fs.unlinkSync(itemFile(entry, record.sequence)) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
      entry.queued = Math.max(0, entry.queued - 1)
    }
    while (entry.head <= entry.tail && !fs.existsSync(itemFile(entry, entry.head))) entry.head += 1
  }

  function flush(sessionId, { step, signal, idle = false } = {}) {
    const entry = find(sessionId)
    if (!active(entry)) return Promise.resolve({ ok: false, reason: 'inactive', count: 0 })
    return serial(entry, async () => {
      if (!active(entry)) return { ok: false, reason: 'inactive', count: 0 }
      if (signal?.aborted || entry.abort.signal.aborted) throw abortError()
      const stepKey = step == null ? null : String(step)
      if (stepKey != null && entry.lastStep === stepKey) return { ok: true, reason: 'step-delivered', count: 0 }
      // 空闲计时与新消息同到时，优先交付真实输入。空批次也走同一准入和撤销流程。
      const batch = takeBatch(entry) ?? (idle ? { records: [], requestId: crypto.randomUUID() } : null)
      if (!batch) return { ok: true, reason: 'empty', count: 0 }
      const meta = { epoch: entry.epoch, sessionId: entry.sessionId, chatKey: entry.chatKey,
        requestId: batch.requestId, batchId: batch.requestId, count: batch.records.length,
        step: stepKey, signal: signal ? AbortSignal.any([signal, entry.abort.signal]) : entry.abort.signal }
      const admission = { count: batch.records.length, accepted: false, consumed: false,
        file: admissionFile(entry, batch.requestId) }
      writeJsonFileSync(admission.file, { requestId: batch.requestId, records: batch.records }, { mode: 0o600 })
      entry.inflight.set(batch.requestId, admission)
      let result
      try { result = await submitBatch(batch.records.map(unpackEvent), meta) }
      catch (error) {
        if (!admission.consumed) {
          entry.inflight.delete(batch.requestId)
          unlink(admission.file)
          throw error
        }
        // Actual consumption is stronger evidence than a late admission callback failure.
        log.warn?.('[自由时间] 已消费消息的准入回调报错，不重复投递：' + error.message)
        result = { ok: true, consumed: true }
      }
      if (!admission.consumed && (result === false || result?.ok === false)) {
        entry.inflight.delete(batch.requestId)
        unlink(admission.file)
        throw new Error(result?.reason || '持续会话消息准入未成功')
      }
      if (!admission.consumed && result?.skipped === true) {
        removeRecords(entry, batch.records)
        entry.pendingBatch = null
        entry.inflight.delete(batch.requestId)
        unlink(admission.file)
        persist(entry)
        return { ok: true, reason: 'skipped', count: 0, requestId: batch.requestId, result }
      }
      // Once admitted the host owns these inputs, even if cancellation arrived during admission.
      removeRecords(entry, batch.records)
      entry.admitted += batch.records.length
      admission.accepted = true
      if (admission.consumed) {
        entry.consumed += admission.count
        entry.inflight.delete(batch.requestId)
        unlink(admission.file)
      }
      entry.pendingBatch = null
      if (stepKey != null) entry.lastStep = stepKey
      persist(entry)
      return { ok: true, count: batch.records.length, requestId: batch.requestId, result }
    })
  }

  async function wait(sessionId, { signal, timeoutMs, until, step } = {}) {
    const entry = find(sessionId)
    if (!active(entry)) return { ok: false, reason: 'inactive', count: 0 }
    if (signal?.aborted || entry.abort.signal.aborted) throw abortError()
    // A sibling tool already supplied the next step; waiting here would keep that step from starting.
    if (step != null && entry.lastStep === String(step)) return { ok: true, reason: 'step-delivered', count: 0 }
    let reason = 'message'
    if (!entry.queued) {
      reason = await new Promise((resolve, reject) => {
        let timer
        const done = value => { cleanup(); resolve(value) }
        const aborted = () => { cleanup(); reject(abortError()) }
        const cleanup = () => {
          if (timer) clearTimeout(timer)
          entry.waiters.delete(done)
          signal?.removeEventListener('abort', aborted)
          entry.abort.signal.removeEventListener('abort', aborted)
        }
        entry.waiters.add(done)
        signal?.addEventListener('abort', aborted, { once: true })
        entry.abort.signal.addEventListener('abort', aborted, { once: true })
        let delay = Number.isFinite(Number(timeoutMs)) && timeoutMs != null ? Math.max(0, Number(timeoutMs)) : null
        if (until != null) {
          const target = typeof until === 'number' ? until : Date.parse(String(until))
          if (!Number.isFinite(target)) { cleanup(); reject(new Error('等待时间格式错误')); return }
          const remaining = Math.max(0, target - now())
          delay = delay == null ? remaining : Math.min(delay, remaining)
        }
        if (delay != null) timer = setTimeout(() => done('timeout'), Math.min(delay, 2147483647))
        if (!entry.active || signal?.aborted || entry.abort.signal.aborted) aborted()
        else if (entry.queued) done('message')
      })
    }
    if (!active(entry)) return { ok: false, reason: entry.reason || 'inactive', count: 0 }
    if (!entry.queued) return { ok: true, reason, count: 0 }
    return { ...await flush(sessionId, { step, signal }), reason }
  }

  function acknowledge(sessionId, requestId) {
    const entry = find(sessionId)
    const admission = entry?.inflight.get(String(requestId))
    if (!admission || admission.consumed) return false
    admission.consumed = true
    if (admission.accepted) {
      entry.inflight.delete(String(requestId))
      entry.consumed += admission.count
      unlink(admission.file)
    }
    persist(entry)
    if (entry.ended && !entry.active && !entry.inflight.size && !entry.queued
      && bySession.get(entry.sessionId) === entry) bySession.delete(entry.sessionId)
    return true
  }

  /** Call only after the host confirmed removal; an admission still in its queue must not replay. */
  function discardAdmission(sessionId, requestId) {
    const entry = find(sessionId)
    if (!entry) return Promise.resolve(false)
    return serial(entry, async () => {
      const admission = entry.inflight.get(String(requestId))
      if (!admission || !admission.accepted || admission.consumed) return false
      const saved = readJsonFile(admission.file)
      for (const record of saved.records) {
        const file = itemFile(entry, record.sequence)
        if (!fs.existsSync(file)) {
          writeJsonFileSync(file, record, { mode: 0o600 })
          entry.queued += 1
        }
        entry.head = Math.min(entry.head, record.sequence)
      }
      entry.inflight.delete(String(requestId))
      unlink(admission.file)
      persist(entry)
      if (entry.active) signalWaiters(entry, 'message')
      return true
    })
  }

  async function finish(sessionId, { reason = 'final' } = {}) {
    const entry = find(sessionId)
    if (!entry) return null
    if (entry.active) {
      entry.active = false
      entry.reason = reason
      clearTimeout(entry.timer)
      entry.abort.abort()
      signalWaiters(entry, reason)
      if (byChat.get(entry.chatKey) === entry) byChat.delete(entry.chatKey)
      onFinish?.(entry, reason)
      persist(entry)
      log.info?.(`[自由时间] 关闭 ${entry.chatKey}（${reason}）`)
    }
    await entry.tailTask
    return snapshot(sessionId)
  }

  async function turnEnd(sessionId) {
    const entry = find(sessionId)
    if (!entry) return { ok: true, count: 0 }
    await finish(sessionId, { reason: entry.reason || 'turn-end' })
    return serial(entry, async () => {
      let count = 0
      const replayRecords = []
      const send = async () => {
        if (!replayRecords.length) return
        const records = replayRecords.splice(0)
        const events = records.map(record => {
          const ev = unpackEvent(record)
          ev.wake = record.normalWake
          return ev
        })
        const result = await replay(events, { epoch: entry.epoch, sessionId: entry.sessionId,
          chatKey: entry.chatKey, reason: entry.reason,
          requestId: 'awake-replay-' + digest(entry.epoch + ':' + records.map(record => record.sequence).join(',')).slice(0, 32) })
        if (result === false || result?.ok === false) throw new Error(result?.reason || '未消费请求转交失败')
        removeRecords(entry, records)
        count += records.length
      }
      for (let sequence = entry.head; sequence <= entry.tail; sequence += 1) {
        let record
        try { record = readJsonFile(itemFile(entry, sequence)) }
        catch (error) { if (error.code === 'ENOENT') continue; throw error }
        if (record.normalWake && !['proactive', 'alarm', 'awake'].includes(record.normalWake.kind)) {
          replayRecords.push(record)
          if (replayRecords.length >= batchLimit) await send()
        } else removeRecords(entry, [record])
      }
      await send()
      entry.pendingBatch = null
      entry.ended = true
      persist(entry)
      // Retain the tiny admission index until the host consumes or explicitly removes its inputs.
      if (!entry.inflight.size && bySession.get(entry.sessionId) === entry) bySession.delete(entry.sessionId)
      return { ok: true, count }
    })
  }

  function bindTurn(turn) {
    if (!turn) return null
    const entry = find(turn.sessionId) || byChat.get(String(turn.chatKey || ''))
    if (!entry?.active || entry.chatKey !== turn.chatKey || entry.sessionId !== String(turn.sessionId || '')) return turn
    turn.awakeEpoch = entry.epoch
    return turn
  }

  async function close() {
    stopped = true
    await Promise.all([...bySession.keys()].map(sessionId => finish(sessionId, { reason: 'unload' })))
  }

  return {
    start, capture, flush, wait, finish, turnEnd, acknowledge, discardAdmission,
    cancel: sessionId => finish(sessionId, { reason: 'cancelled' }), close, snapshot, bindTurn,
    isActive: value => active(find(value)),
    isWaiting: value => !!find(value)?.waiters.size,
    epoch: value => find(value)?.epoch || '',
    state: value => find(value)?.context || null,
  }
}
