import { readJsonFile, writeJsonFileSync } from '../../platform/atomic.js'
import { randomUUID } from 'node:crypto'
import { sanitizeTaskReason } from './sanitize-task-reason.js'

const ACTIVE = new Set(['submitting', 'queued', 'running', 'sending'])
const TERMINAL = new Set(['sent', 'failed', 'cancelled', 'delivery_unknown', 'submission_unknown'])
const UNKNOWN_DELIVERY = '进程在发送期间退出，QQ 是否收到无法确认；为避免重复发送未自动重试'
const UNKNOWN_SUBMISSION = '进程在提交远端任务期间退出，PC 是否已接单无法确认；为避免重复计算未自动重试'

const copy = task => ({ ...task })

// 自主点歌没有用户身份，仅同一段自由时间可以继续管理。门禁复查用的 senderQq 不参与归属判断。
function ownedBy(task, requesterQq, autonomousEpoch) {
  return Number(requesterQq) > 0
    ? Number(task.requesterQq) === Number(requesterQq)
    : Boolean(autonomousEpoch && task.free && task.requesterQq === 0 && task.turnCtx?.awakeEpoch === autonomousEpoch)
}

export function createVoiceJobs({ file, run, now = Date.now, onError = () => {}, id = () => 'S' + randomUUID().slice(0, 8).toUpperCase(), historyLimit = 30 } = {}) {
  if (typeof run !== 'function') throw new Error('唱歌后台任务需要 run')
  let tasks = []
  let closed = false
  const controllers = new Map()
  const workers = new Map()

  function reportError(message, task) {
    try {
      onError(sanitizeTaskReason(message), task ? { ...copy(task), reason: sanitizeTaskReason(task.reason) } : undefined)
    } catch { /* 错误观察器不能改变任务结果 */ }
  }

  let sanitizedOnLoad = false
  if (file) {
    try {
      const value = readJsonFile(file)
      if (Array.isArray(value)) tasks = value.filter(row => row && typeof row.id === 'string' && typeof row.state === 'string')
        .map(row => {
          const reason = sanitizeTaskReason(row.reason)
          if (reason !== String(row.reason ?? '')) sanitizedOnLoad = true
          return { ...row, reason }
        })
    } catch (error) { if (error.code !== 'ENOENT') reportError('读取任务记录失败：' + error.message) }
  }

  function persist() {
    const terminal = tasks.filter(task => TERMINAL.has(task.state))
    if (terminal.length > historyLimit) {
      const remove = new Set(terminal.slice(0, terminal.length - historyLimit).map(task => task.id))
      tasks = tasks.filter(task => !remove.has(task.id))
    }
    if (file) writeJsonFileSync(file, tasks, { mode: 0o600 })
  }

  function update(task, state, reason = '') {
    task.state = state
    task.reason = sanitizeTaskReason(reason)
    task.updatedAt = now()
    persist()
  }

  let recovered = false
  for (const task of tasks) {
    if (task.state === 'sending') {
      task.state = 'delivery_unknown'
      task.reason = UNKNOWN_DELIVERY
      task.updatedAt = now()
      recovered = true
    } else if (task.state === 'submitting') {
      task.state = 'submission_unknown'
      task.reason = UNKNOWN_SUBMISSION
      task.updatedAt = now()
      recovered = true
    } else if (task.state === 'running') {
      task.state = task.remoteJobId ? 'queued' : 'submission_unknown'
      task.reason = task.remoteJobId ? '' : UNKNOWN_SUBMISSION
      task.updatedAt = now()
      recovered = true
    }
  }
  if (recovered || sanitizedOnLoad) persist()

  function execute(task) {
    if (closed || task.state !== 'queued' || !task.remoteJobId) return
    const controller = new AbortController()
    workers.set(task.id, controller)
    update(task, 'running')
    return (async () => {
      try {
        await run(copy(task), {
          signal: controller.signal,
          markSending: () => {
            if (closed || controller.signal.aborted || task.state !== 'running') {
              throw Object.assign(new Error('唱歌任务已取消'), { name: 'AbortError' })
            }
            update(task, 'sending')
          },
        })
        if (task.state === 'sending') update(task, 'sent')
        else if (task.state === 'running') update(task, 'failed', '任务结束时没有确认发送')
      } catch (error) {
        if (task.state === 'cancelled') return
        if (closed) {
          if (task.state === 'sending') update(task, 'delivery_unknown', UNKNOWN_DELIVERY)
          else if (task.state !== 'queued') update(task, 'queued')
        } else if (controller.signal.aborted) {
          update(task, 'cancelled', '已取消；PC 端已经接收的计算可能仍会继续')
        } else if (task.state === 'sending' && error?.code === 'delivery_rejected' && error.deliveryOutcome === 'rejected') {
          update(task, 'failed', 'QQ 明确拒绝了歌曲投递，未自动重发')
          reportError(`任务 ${task.id} 失败：${task.reason}`, task)
        } else if (task.state === 'sending') {
          update(task, 'delivery_unknown', `发送已开始但未收到确认；为避免重复发送不自动重试（${error?.message || error}）`)
          reportError(`任务 ${task.id} 投递结果未知：${task.reason}`, task)
        } else {
          update(task, 'failed', error?.message || String(error))
          reportError(`任务 ${task.id} 失败：${task.reason}`, task)
        }
      } finally {
        workers.delete(task.id)
        controller.abort()
      }
    })()
  }

  function schedule(task) { setImmediate(() => { void execute(task) }) }

  for (const task of tasks) if (task.state === 'queued' && task.remoteJobId) schedule(task)

  function reserve(metadata) {
    if (closed) return { ok: false, reason: '唱歌任务服务正在关闭' }
    const existing = tasks.find(task => ACTIVE.has(task.state) && task.chatKey === String(metadata.chatKey)
      && ownedBy(task, metadata.requesterQq, metadata.free && metadata.turnCtx?.awakeEpoch))
    if (existing) return { ok: false, busy: true, taskId: existing.id,
      reason: `你在这个会话已有唱歌任务 ${existing.id}（${existing.state}）` }
    const task = {
      ...metadata,
      chatKey: String(metadata.chatKey), requesterQq: Number(metadata.requesterQq) || 0,
      remoteJobId: '', id: id(), state: 'submitting', acceptedAt: now(), updatedAt: now(), reason: '',
    }
    tasks.push(task)
    persist()
    const controller = new AbortController()
    controllers.set(task.id, controller)
    return { ok: true, taskId: task.id, signal: controller.signal }
  }

  function activate(taskId, remoteJobId) {
    const task = tasks.find(item => item.id === String(taskId))
    const controller = controllers.get(String(taskId))
    const job = String(remoteJobId || '').trim()
    if (!task || task.state !== 'submitting' || !job || closed || controller?.signal.aborted) return false
    task.remoteJobId = job
    update(task, 'queued')
    controllers.delete(task.id)
    schedule(task)
    return true
  }

  function failSubmission(taskId, reason) {
    const task = tasks.find(item => item.id === String(taskId))
    if (!task || task.state !== 'submitting') return false
    update(task, 'failed', reason || 'PC 网关未接下任务')
    controllers.get(task.id)?.abort()
    controllers.delete(task.id)
    return true
  }

  function markSubmissionUnknown(taskId, reason) {
    const task = tasks.find(item => item.id === String(taskId))
    if (!task || task.state !== 'submitting') return false
    update(task, 'submission_unknown', reason || UNKNOWN_SUBMISSION)
    controllers.get(task.id)?.abort()
    controllers.delete(task.id)
    return true
  }

  function cancel(taskId, { chatKey, requesterQq, isMaster = false, autonomousEpoch } = {}) {
    const task = taskId ? tasks.find(item => item.id === String(taskId))
      : [...tasks].reverse().find(item => ACTIVE.has(item.state) && item.chatKey === String(chatKey)
        && ownedBy(item, requesterQq, autonomousEpoch))
    if (!task) return { ok: false, reason: '没有找到可取消的唱歌任务' }
    if (task.chatKey !== String(chatKey) || (!isMaster && !ownedBy(task, requesterQq, autonomousEpoch))) {
      return { ok: false, denied: true, reason: '只能取消自己在本会话发起的唱歌任务' }
    }
    if (task.state === 'sending') return { ok: false, tooLate: true, taskId: task.id, reason: '歌曲正在发送，无法确认撤销' }
    if (!ACTIVE.has(task.state)) return { ok: false, reason: `任务 ${task.id} 已结束（${task.state}）` }
    update(task, 'cancelled', '已取消；PC 端已经接收的计算可能仍会继续')
    controllers.get(task.id)?.abort()
    workers.get(task.id)?.abort()
    controllers.delete(task.id)
    return { ok: true, taskId: task.id, state: task.state, reason: task.reason }
  }

  function list({ chatKey, requesterQq, isMaster = false, autonomousEpoch } = {}) {
    return tasks.filter(task => task.chatKey === String(chatKey)
      && (isMaster || ownedBy(task, requesterQq, autonomousEpoch)))
      .slice(-10).reverse().map(task => ({ id: task.id, state: task.state, reason: task.reason,
        acceptedAt: task.acceptedAt, updatedAt: task.updatedAt, song: task.query || '' }))
  }

  function close() {
    closed = true
    for (const task of tasks) {
      if (task.state === 'submitting') update(task, 'submission_unknown', UNKNOWN_SUBMISSION)
      else if (task.state === 'running') update(task, 'queued')
    }
    for (const controller of controllers.values()) controller.abort()
    for (const controller of workers.values()) controller.abort()
    controllers.clear()
  }

  const snapshot = () => tasks.slice(-8).reverse().map(({ id, state, acceptedAt }) => ({ id, state, at: acceptedAt, label: '唱歌' }))
  return { reserve, activate, failSubmission, markSubmissionUnknown, cancel, list, snapshot, close }
}
