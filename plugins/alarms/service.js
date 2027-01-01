import { createHash, randomUUID } from 'node:crypto'
import { readJsonFile, writeJsonFileSync } from '../../platform/atomic.js'
import { quoteFromTurn } from './private-quote.js'

const ACTIVE = new Set(['scheduled', 'dispatching', 'queued', 'sending'])
const BUSY = new Set(['dispatching', 'queued', 'sending'])
const HUMAN_WAKE = new Set(['at', 'quote', 'keyword', 'private', 'followup'])
const integer = (value, fallback, min, max) => Number.isFinite(Number(value))
  ? Math.max(min, Math.min(max, Math.floor(Number(value)))) : fallback
const copy = value => structuredClone(value)
const failure = (code, message) => Object.assign(new Error(message), { code })
export function alarmSettings(raw = {}) {
  let timezone = String(raw.timezone || 'Asia/Shanghai').trim()
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: timezone }).format() } catch { timezone = 'Asia/Shanghai' }
  return {
    enabled: raw.enabled !== false, groups: raw.allowGroups !== false, private: raw.allowPrivate !== false,
    autonomous: raw.allowAutonomous !== false, mention: raw.mentionRequester !== false,
    quotePrivate: raw.quotePrivate !== false,
    minSeconds: integer(raw.minDelaySeconds, 5, 1, 3600), maxDays: integer(raw.maxDelayDays, 30, 1, 365),
    perChat: integer(raw.maxPerChat, 20, 1, 200), total: integer(raw.maxTotal, 200, 1, 2000),
    graceMs: integer(raw.overdueGraceMinutes, 15, 0, 10080) * 60000,
    pollMs: integer(raw.pollSeconds, 1, 1, 30) * 1000,
    waitMs: integer(raw.wakeWaitSeconds, 180, 15, 3600) * 1000,
    maxConcurrentWake: integer(raw.maxConcurrentWake, 4, 1, 16),
    maxDepth: integer(raw.maxChainDepth, 3, 0, 20),
    historyDays: integer(raw.historyDays, 7, 1, 365), timezone,
  }
}

/** 单实例、单写者的持久闹钟。先落盘再唤醒；不对未知的模型/QQ副作用自动重放。 */
export function createAlarmService({ file, config = () => ({}), wake, online = () => true,
  now = Date.now, persist = writeJsonFileSync, log = console, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let db = { version: 1, alarms: [] }, timer = null, closed = false, ticking = false
  const inFlight = new Map()
  const recalled = new Set() // 撤回可能先于本轮设钟。只留近期消息号，已保存的钟另行解除绑定。
  const observed = new Map() // 仅本进程在到点前在线观察过的钟；重启不继承补响资格
  try {
    const value = readJsonFile(file)
    if (value?.version !== 1 || !Array.isArray(value.alarms)) throw failure('alarm_store_invalid', '闹钟状态格式不正确，保留原文件并停止装配')
    db = value
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const cfg = () => alarmSettings(config())
  const get = id => db.alarms.find(row => row.id === String(id))
  function commit(fn) {
    const next = copy(db)
    const result = fn(next.alarms)
    const cutoff = now() - cfg().historyDays * 86400000
    const active = [], history = []
    for (const row of next.alarms) {
      if (ACTIVE.has(row.status)) active.push(row)
      else if ((row.updatedAt || row.createdAt) >= cutoff) {
        delete row.quote
        history.push(row)
      }
    }
    next.alarms = [...active, ...history.slice(-Math.max(1, 4000 - active.length))]
    persist(file, next, { mode: 0o600 })
    db = next
    return copy(result)
  }
  function allowed(chatKey) {
    const c = cfg()
    if (!c.enabled) throw failure('alarms_disabled', '自主闹钟已关闭')
    if (!/^(group|private):[1-9]\d{0,11}$/.test(String(chatKey))) throw failure('alarm_scope', '没有可信的当前群聊或私聊')
    if (chatKey.startsWith('group:') ? !c.groups : !c.private) throw failure('alarm_scope_disabled', '此类会话的闹钟已关闭')
  }
  function connected() {
    try { return online() === true } catch (error) { log.warn?.('[闹钟] 在线状态未知，暂不分发：' + error.message); return false }
  }
  function observe(row) {
    try {
      allowed(row.chatKey)
      if (!closed && row.status === 'scheduled' && row.dueAt > now() && connected()) {
        observed.set(row.id, { version: row.version, at: now() })
        return
      }
    } catch { /* 关闭或该类会话未启用时不取得在线资格 */ }
    observed.delete(row.id)
  }
  function timeInput(args) {
    const relative = args.delaySeconds != null
    const absolute = args.at != null && String(args.at).trim() !== ''
    if (relative === absolute) throw failure('alarm_time', 'delaySeconds与at必须且只能给一项')
    if (relative) {
      const seconds = typeof args.delaySeconds === 'boolean' ? NaN : Number(args.delaySeconds)
      if (!Number.isFinite(seconds)) throw failure('alarm_time', 'delaySeconds必须是有限秒数')
      return { kind: 'relative', value: seconds }
    }
    const text = String(args.at).trim()
    const value = /(?:Z|[+-]\d\d:\d\d)$/i.test(text) ? Date.parse(text) : NaN
    if (!Number.isFinite(value)) throw failure('alarm_time', '绝对时间须为有效时间并含时区偏移或Z')
    return { kind: 'absolute', value }
  }
  function due(args) {
    const time = timeInput(args)
    const atNow = now()
    const ms = time.kind === 'relative' ? atNow + time.value * 1000 : time.value
    const delta = ms - atNow, c = cfg()
    if (!Number.isFinite(ms) || delta < c.minSeconds * 1000 || delta > c.maxDays * 86400000) {
      throw failure('alarm_time', '闹钟必须在' + c.minSeconds + '秒至' + c.maxDays + '天内；绝对时间须含时区偏移或Z')
    }
    return Math.round(ms)
  }
  const view = ({ quote, ...row }) => ({ ...copy(row), at: new Date(row.dueAt).toISOString(),
    localTime: new Intl.DateTimeFormat('zh-CN', { timeZone: cfg().timezone, dateStyle: 'full', timeStyle: 'long' }).format(row.dueAt), timezone: cfg().timezone })
  function actor(turn, recipient, { creating = false } = {}) {
    if (!turn?.chatKey) throw failure('alarm_scope', '必须在可信QQ会话轮次内操作闹钟')
    if (!/^(group|private):[1-9]\d{0,11}$/.test(String(turn.chatKey))) throw failure('alarm_scope', '当前会话无效')
    const participants = !turn.awakeEpoch && turn._replyAuthors?.size && !turn._selectedRequest
      ? [...turn._replyAuthors.values()] : turn.participants || []
    const people = [...new Set(participants.map(String).filter(s => /^[1-9]\d{0,11}$/.test(s)))]
    const kind = String(turn.wakeKind || '')
    const human = HUMAN_WAKE.has(kind)
    if (creating && !human && !cfg().autonomous) throw failure('alarm_autonomous_disabled', '无人请求的自主闹钟已关闭')
    if (kind === 'alarm' && /^(0|[1-9]\d{0,11})$/.test(String(turn.alarmOwnerQq))) {
      const owner = String(turn.alarmOwnerQq)
      if (recipient != null && String(recipient) && String(recipient) !== owner) throw failure('alarm_owner', '闹钟轮不能更换原请求者')
      return owner
    }
    if (kind && !human) {
      if (recipient != null && String(recipient)) throw failure('alarm_owner', '合成轮没有本轮实际请求者，不能指定recipientQq')
      return '0'
    }
    if (recipient != null && String(recipient)) {
      if (!people.includes(String(recipient))) throw failure('alarm_owner', '只能选择本轮实际参与者')
      return String(recipient)
    }
    if (people.length === 1) return people[0]
    if (people.length > 1) throw failure('alarm_owner', '本轮多人参与，请指定本轮实际请求者recipientQq')
    if (creating && !cfg().autonomous) throw failure('alarm_autonomous_disabled', '无人请求的自主闹钟已关闭')
    return '0'
  }
  function manageable(row, turn, owner) {
    if (!row || row.chatKey !== turn.chatKey || (row.ownerQq !== owner && turn.isMaster !== true)) {
      throw failure('alarm_not_found', '当前会话没有你可管理的这个闹钟')
    }
  }
  function create(args, turn) {
    const ownerQq = actor(turn, args.recipientQq)
    const note = String(args.note || '').trim()
    if (!note || note.length > 1000) throw failure('alarm_note', '请给出1—1000字的提醒事项')
    const time = timeInput(args)
    const requestKey = args._requestKey ? String(args._requestKey) : ''
    const requestFingerprint = createHash('sha256').update(JSON.stringify({ ownerQq, note, time })).digest('hex')
    const previous = requestKey && db.alarms.find(row => row.requestKey === requestKey && row.chatKey === turn.chatKey)
    if (previous) {
      const legacySame = !previous.requestFingerprint && previous.ownerQq === ownerQq && previous.note === note
        && Math.round(time.kind === 'relative' ? previous.createdAt + time.value * 1000 : time.value) === previous.dueAt
      if (previous.requestFingerprint !== requestFingerprint && !legacySame) throw failure('alarm_request_conflict', '同一次工具调用的闹钟参数或请求者发生冲突，未新建闹钟')
      return view(previous)
    }
    actor(turn, args.recipientQq, { creating: true })
    allowed(turn.chatKey)
    const c = cfg(), depth = Number(turn.alarmDepth || 0)
    if (depth > c.maxDepth) throw failure('alarm_chain_limit', '连续自主唤醒已到配置上限，请等待新的用户消息')
    const dueAt = due(args)
    const active = db.alarms.filter(row => ACTIVE.has(row.status))
    if (active.length >= c.total || active.filter(row => row.chatKey === turn.chatKey).length >= c.perChat) throw failure('alarm_limit', '待办闹钟已到控制台配置上限')
    const row = { id: randomUUID(), chatKey: turn.chatKey, ownerQq, note, dueAt, status: 'scheduled', version: 1,
      depth, createdAt: now(), updatedAt: now(), requestKey, requestFingerprint }
    const quote = c.quotePrivate && quoteFromTurn(turn, ownerQq)
    if (quote && !wasRecalled(row.chatKey, quote)) row.quote = copy(quote)
    commit(rows => { rows.push(row); return row })
    observe(row)
    return view(row)
  }
  function list(turn, recipient) {
    const owner = actor(turn, recipient)
    return db.alarms.filter(row => row.chatKey === turn.chatKey && (row.ownerQq === owner || turn.isMaster === true))
      .sort((a, b) => a.dueAt - b.dueAt).map(view)
  }
  function change(args, turn, cancel = false) {
    const owner = actor(turn, args.recipientQq), old = get(args.id)
    manageable(old, turn, owner)
    if (!cancel) allowed(turn.chatKey)
    if (!ACTIVE.has(old.status)) throw failure('alarm_finished', '这个闹钟已结束，不能再次修改；需要时新设一个')
    const dueAt = cancel ? old.dueAt : due(args)
    const note = args.note == null ? old.note : String(args.note).trim()
    if (!note || note.length > 1000) throw failure('alarm_note', '提醒事项须为1—1000字')
    const row = commit(rows => {
      const next = rows.find(row => row.id === old.id)
      Object.assign(next, { version: next.version + 1, updatedAt: now(), status: cancel ? 'cancelled' : 'scheduled', dueAt, note })
      if (note !== old.note || !cfg().quotePrivate) delete next.quote
      delete next.wakeAt
      delete next.dispatchDeadline
      delete next.deliveryClaimedAt
      return next
    })
    const job = inFlight.get(old.id)
    if (job) release(job)
    if (cancel) observed.delete(old.id)
    else observe(row)
    return view(row)
  }
  const deadlineOf = row => Math.min(Number(row.dispatchDeadline) || Infinity,
    Number(row.wakeAt ?? row.updatedAt) + cfg().waitMs)
  function valid(id, version, target) {
    const row = get(id)
    if (closed) return false
    try { allowed(target) } catch { return false }
    return !!row && row.version === Number(version) && row.chatKey === target && ['dispatching', 'queued'].includes(row.status)
      && now() < deadlineOf(row)
  }
  function needsMention(turn) {
    return Boolean(turn?.alarmId && cfg().mention && turn.chatKey?.startsWith('group:') && Number(turn.alarmOwnerQq) > 0)
  }
  function wasRecalled(chat, quote) {
    return [quote.id, quote.request].some(id => recalled.has(chat + '/' + id) || recalled.has('*/' + id))
  }
  function forgetQuote(chat, id) {
    if (chat && !chat.startsWith('private:')) return
    if (id != null) {
      recalled.add((chat || '*') + '/' + id)
      if (recalled.size > 512) recalled.delete(recalled.values().next().value)
    }
    const matches = row => row.quote && (!chat || row.chatKey === chat)
      && (id == null || row.quote.id === Number(id) || row.quote.request === Number(id))
    if (!db.alarms.some(matches)) return
    const drop = rows => { for (const row of rows) if (matches(row)) delete row.quote }
    try { commit(drop) } catch {
      drop(db.alarms)
      log.warn?.('[闹钟] 已停用本次引用，解除绑定未能保存')
    }
  }
  function quoteFor(turn) {
    const row = get(turn?.alarmId)
    // 协议明确拒绝后如获准纠正，仅发送文字，避免重复使用可能失效的引用。
    return row?.quote && row.deliveryClaimedAt == null && turn.chatKey === 'private:' + row.ownerQq && row.chatKey === turn.chatKey
      && row.ownerQq === String(turn.alarmOwnerQq) && row.version === turn.alarmVersion
      && cfg().quotePrivate && !wasRecalled(row.chatKey, row.quote) ? row.quote : null
  }
  const needsText = turn => needsMention(turn) || !!quoteFor(turn)
  function beginDelivery(id, version, target) {
    if (!valid(id, version, target)) return false
    commit(rows => Object.assign(rows.find(row => row.id === String(id)), { status: 'sending', deliveryClaimedAt: now(), updatedAt: now() }))
    return true
  }
  function deliveryFailed(id, version, error) {
    const row = get(id)
    if (!row || row.version !== Number(version)) return
    const confirmed = [...new Set((Array.isArray(error?.confirmedMessageIds) ? error.confirmedMessageIds : [])
      .map(Number).filter(value => Number.isInteger(value) && value !== 0))]
    const partial = error?.deliveryOutcome === 'partial' && confirmed.length > 0
    if (partial && ['sending', 'fired'].includes(row.status)) {
      terminal(row, 'unknown', '仅部分提醒取得协议确认；不自动重放', { confirmedMessageIds: confirmed,
        ...(error?.deliveryProgress ? { deliveryProgress: copy(error.deliveryProgress) } : {}) })
      return
    }
    if (row.status !== 'sending') return
    let retryAllowed = false
    try { allowed(row.chatKey); retryAllowed = !closed && now() < deadlineOf(row) } catch { /* 关闭/过期不恢复许可 */ }
    const rejected = error?.code === 'delivery_rejected' && error?.deliveryOutcome === 'rejected'
    terminal(row, rejected && retryAllowed ? 'queued' : 'unknown',
      rejected && retryAllowed ? '协议明确拒绝，本次未发送，可在原等待期限内纠正' : '投递结果未确认，可能已送达；不自动重放')
  }
  function delivered(id, version, messageId) {
    const row = get(id)
    if (closed || !row || row.version !== Number(version) || !BUSY.has(row.status)) return
    try { commit(rows => Object.assign(rows.find(r => r.id === row.id), { status: 'fired', messageId, updatedAt: now() })) }
    catch (error) {
      // 已有协议确认，不因状态写盘失败再提醒一次；重启时旧dispatching也转unknown。
      Object.assign(row, { status: 'fired', messageId, updatedAt: now() })
      log.error?.('[闹钟] 已发送但确认状态保存失败：' + error.message)
    }
    const job = inFlight.get(row.id)
    if (job) release(job)
  }
  function terminal(row, status, reason, extra = {}) {
    const update = { status, updatedAt: now(), reason, ...extra }
    try { commit(rows => Object.assign(rows.find(current => current.id === row.id), update)) }
    catch (error) {
      // dispatching/sending已先保存；本地失败也不恢复scheduled，重启将保守转unknown。
      const current = get(row.id)
      if (current?.version === row.version) Object.assign(current, update)
      log.error?.('[闹钟] 终态保存失败，禁止自动重放：' + error.message)
    }
  }
  function release(job) {
    if (job.done) return
    job.done = true
    if (job.timer) clearTimer(job.timer)
    if (inFlight.get(job.id) === job) inFlight.delete(job.id)
    job.resolve()
  }
  function finishWake(job, result, error, timeout = false) {
    if (job.done) return
    try {
      const row = get(job.id)
      if (closed || !row || row.version !== job.version) return
      // wake还在等待时核心可能已取得发送claim；独立截止也必须覆盖sending。
      if (timeout ? !BUSY.has(row.status) : row.status !== 'dispatching') return
      if (timeout || now() >= deadlineOf(row)) {
        terminal(row, 'unknown', '唤醒等待超过期限，结果未知；不自动重复唤醒')
      } else if (error) {
        terminal(row, 'unknown', '唤醒结果未知：' + String(error?.code || error?.name || 'error'))
        log.warn?.('[闹钟] 唤醒失败，保留未知态：' + error.message)
      } else if (result?.deferred === true) {
        // core保证提交前确定未入队；仅此结果允许回到scheduled，不重新计算dueAt。
        commit(rows => {
          const next = rows.find(current => current.id === row.id)
          Object.assign(next, { status: 'scheduled', updatedAt: now(), reason: result.reason || '当前会话忙，尚未提交' })
          delete next.wakeAt
          delete next.dispatchDeadline
        })
      } else {
        let isAllowed = true
        try { allowed(row.chatKey) } catch { isAllowed = false }
        commit(rows => Object.assign(rows.find(current => current.id === row.id), {
          status: !isAllowed || result?.blocked ? 'blocked' : result?.ok ? 'queued' : 'unknown',
          requestId: result?.requestId || '', updatedAt: now(), reason: !isAllowed ? '准备期间闹钟已关闭' : result?.reason || '',
        }))
      }
    } catch (failure) {
      const current = get(job.id)
      if (current?.version === job.version && current.status === 'dispatching') terminal(current, 'unknown', '唤醒完成状态无法可靠保存；不自动重放')
      log.error?.('[闹钟] 分发状态保存失败：' + failure.message)
    } finally { release(job) }
  }
  function dispatch(row) {
    let resolve
    const promise = new Promise(done => { resolve = done })
    const job = { id: row.id, version: row.version, promise, resolve, done: false, timer: null }
    inFlight.set(row.id, job)
    try {
      job.timer = setTimer(() => finishWake(job, null, null, true), Math.max(0, deadlineOf(row) - now()))
      job.timer?.unref?.()
      Promise.resolve(wake(copy(row))).then(result => finishWake(job, result), error => finishWake(job, null, error))
    } catch (error) { finishWake(job, null, error) }
    return promise
  }
  async function tick() {
    if (closed || ticking) return
    ticking = true
    const started = []
    try {
      const c = cfg()
      const isOnline = connected()
      if (!c.enabled) { observed.clear(); return }
      // 先结束到期在途状态；不能让一个挂起的wake占住整个实例。
      for (const snapshot of [...db.alarms]) {
        const row = get(snapshot.id)
        if (row && BUSY.has(row.status) && now() >= deadlineOf(row)) {
          terminal(row, 'unknown', '已唤醒但未取得发送确认；不自动重复唤醒')
          const job = inFlight.get(row.id)
          if (job) release(job)
        }
      }
      const busyChats = new Set(db.alarms.filter(row => BUSY.has(row.status)).map(row => row.chatKey))
      for (const snapshot of [...db.alarms].sort((a, b) => a.dueAt - b.dueAt || a.createdAt - b.createdAt)) {
        if (closed) break
        const row = get(snapshot.id)
        if (!row || row.status !== 'scheduled') continue
        try { allowed(row.chatKey) } catch { observed.delete(row.id); continue }
        if (!isOnline) observed.delete(row.id)
        if (row.dueAt > now()) { if (isOnline) observe(row); continue }
        const previous = observed.get(row.id)
        const continuouslyObserved = isOnline && previous?.version === row.version && previous.at <= row.dueAt
          && row.dueAt - previous.at <= c.pollMs * 2 && now() - previous.at <= c.pollMs * 2
        const lateness = c.graceMs || (continuouslyObserved ? c.pollMs : 0)
        if (now() - row.dueAt > lateness) {
          commit(rows => Object.assign(rows.find(r => r.id === row.id), { status: 'expired', updatedAt: now(), reason: '超过补响宽限' })); continue
        }
        if (!isOnline || busyChats.has(row.chatKey) || inFlight.size >= c.maxConcurrentWake) continue
        try {
          const current = commit(rows => Object.assign(rows.find(r => r.id === row.id), { status: 'dispatching', wakeAt: now(),
            dispatchDeadline: now() + c.waitMs, updatedAt: now() }))
          busyChats.add(row.chatKey)
          started.push(dispatch(current))
        } catch (error) {
          log.error?.('[闹钟] 分发前保存失败，尚未唤醒：' + error.message)
        }
      }
    } finally { ticking = false }
    // 调用方可等本轮启动的有界wake；后台poll不等待它，其他会话仍能被调度。
    await Promise.allSettled(started)
  }
  // 上次进程已开始分发，是否执行过不再可知；只恢复尚未分发的scheduled。
  if (db.alarms.some(row => BUSY.has(row.status))) {
    commit(rows => { for (const row of rows) if (BUSY.has(row.status)) Object.assign(row, { status: 'unknown', updatedAt: now(), reason: '重启前已分发，结果未确认；未重复唤醒' }) })
  }
  for (const row of db.alarms) observe(row)
  function start() {
    if (closed || timer) return
    timer = setTimer(() => {
      timer = null
      Promise.resolve(tick()).catch(error => log.error?.('[闹钟] 调度失败：' + error.message))
      if (!closed) start()
    }, cfg().pollMs)
    timer?.unref?.()
  }
  return { create, list, update: (a, t) => change(a, t), cancel: (a, t) => change(a, t, true),
    tick, start, valid, needsMention, needsText, quoteFor, forgetQuote, beginDelivery, deliveryFailed, delivered,
    snapshot: () => copy(db.alarms), settings: cfg,
    close() { closed = true; if (timer) clearTimer(timer); timer = null; observed.clear(); for (const job of [...inFlight.values()]) release(job) },
  }
}
