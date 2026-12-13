import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeJsonFileSync } from '../platform/atomic.js'
import { createVoiceJobs } from '../plugins/voice/jobs.js'
import { waitFor } from './helpers.mjs'

const metadata = (over = {}) => ({ chatKey: 'private:10', requesterQq: 10,
  query: '测试歌曲', sessionId: 'session-1', turnCtx: { chatKey: 'private:10', sessionId: 'session-1' }, ...over })

test('提交前占位可立即取消并去重；只有请求者或主人能取消', async t => {
  let runs = 0
  const jobs = createVoiceJobs({ run: async () => { runs++ } })
  t.after(() => jobs.close())

  const reserved = jobs.reserve(metadata())
  assert.equal(reserved.ok, true)
  assert.match(reserved.taskId, /^S/)
  assert.equal(jobs.reserve(metadata({ query: '另一首' })).busy, true)
  assert.equal(jobs.cancel(reserved.taskId, { chatKey: 'private:10', requesterQq: 11 }).denied, true)
  assert.equal(jobs.cancel(reserved.taskId, { chatKey: 'private:10', requesterQq: 10 }).ok, true)
  assert.equal(reserved.signal.aborted, true)
  assert.equal(jobs.activate(reserved.taskId, 'remote-1'), false)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(runs, 0, '取消后不能启动轮询/投递')
  assert.equal(jobs.list(metadata())[0].state, 'cancelled')
})

test('远端任务号登记后后台运行并记录确认投递', async t => {
  let started = 0
  const jobs = createVoiceJobs({ run: async (_task, ctx) => { started++; ctx.markSending() } })
  t.after(() => jobs.close())

  const reserved = jobs.reserve(metadata())
  assert.equal(jobs.activate(reserved.taskId, 'remote-1'), true)
  await waitFor(() => jobs.list(metadata())[0]?.state === 'sent', { label: '后台任务完成' })
  assert.equal(started, 1)
})

test('恢复远端轮询；提交期间或发送期间中断的任务不重提、不重发', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-jobs-'))
  const file = path.join(dir, 'jobs.json')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const base = metadata({ acceptedAt: Date.now(), updatedAt: Date.now(), reason: '' })
  writeJsonFileSync(file, [
    { ...base, id: 'S12345678', state: 'queued', remoteJobId: 'remote-1' },
    { ...base, id: 'S87654321', state: 'sending', remoteJobId: 'remote-2' },
    { ...base, id: 'S00000003', state: 'submitting', remoteJobId: '' },
  ], { mode: 0o600 })
  let started = 0
  const recovered = createVoiceJobs({ file, run: async (_task, ctx) => { started++; ctx.markSending() } })
  t.after(() => recovered.close())
  await waitFor(() => recovered.list({ ...metadata(), isMaster: true }).find(task => task.id === 'S12345678')?.state === 'sent',
    { label: '已入队远端任务恢复' })
  const rows = recovered.list({ ...metadata(), isMaster: true })
  assert.equal(started, 1, '只恢复已有远端任务号的轮询')
  assert.equal(rows.find(task => task.id === 'S87654321').state, 'delivery_unknown')
  assert.equal(rows.find(task => task.id === 'S00000003').state, 'submission_unknown')
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(persisted.find(task => task.id === 'S87654321').state, 'delivery_unknown')
  assert.equal(persisted.find(task => task.id === 'S00000003').state, 'submission_unknown')
})

test('发送已开始但确认丢失时标为未知，避免自动重试', async t => {
  const jobs = createVoiceJobs({ run: async (_task, ctx) => { ctx.markSending(); throw new Error('协议确认超时') } })
  t.after(() => jobs.close())
  const reserved = jobs.reserve(metadata())
  jobs.activate(reserved.taskId, 'remote-1')
  await waitFor(() => jobs.list(metadata())[0]?.state === 'delivery_unknown', { label: '投递状态未知' })
  assert.match(jobs.list(metadata())[0].reason, /避免重复发送/)
})

test('任务错误原因入库、查询和日志前统一隐藏地址、认证信息与本机路径', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-jobs-reason-'))
  const file = path.join(dir, 'jobs.json')
  const raw = 'request failed https://user:pass@pc.example.invalid/api?token=url-secret; '
    + 'Authorization: Bearer bearer-secret; API_KEY=key-secret; '
    + 'C:\\Users\\TestOwner\\private.json; "/home/testowner/private file/config.json"'
  const warnings = []
  const jobs = createVoiceJobs({ file, run: async () => { throw new Error(raw) }, onError: message => warnings.push(message) })
  t.after(() => { jobs.close(); fs.rmSync(dir, { recursive: true, force: true }) })

  const reserved = jobs.reserve(metadata())
  jobs.activate(reserved.taskId, 'remote-1')
  await waitFor(() => jobs.list(metadata())[0]?.state === 'failed', { label: '任务失败原因完成脱敏' })

  const state = fs.readFileSync(file, 'utf8')
  const visible = JSON.stringify(jobs.list(metadata())) + warnings.join('\n')
  for (const secret of ['pc.example.invalid', 'url-secret', 'user:pass', 'bearer-secret', 'key-secret',
    'C:\\Users\\TestOwner', '/home/testowner', 'private file']) {
    assert.equal(state.includes(secret), false, `持久化状态不应包含 ${secret}`)
    assert.equal(visible.includes(secret), false, `查询或日志不应包含 ${secret}`)
  }
  assert.match(jobs.list(metadata())[0].reason, /\[PC 网关\]/)
  assert.match(jobs.list(metadata())[0].reason, /\[已隐藏\]/)
  assert.match(jobs.list(metadata())[0].reason, /\[本机路径\]/)
})

test('加载旧任务记录时也清洗并回写已有错误原因', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-jobs-legacy-reason-'))
  const file = path.join(dir, 'jobs.json')
  writeJsonFileSync(file, [{ ...metadata(), id: 'SOLD00001', state: 'failed',
    reason: 'https://user:pass@pc.example.invalid Authorization: Bearer legacy-secret C:\\Users\\TestOwner\\old.json' }], { mode: 0o600 })
  const jobs = createVoiceJobs({ file, run: async () => assert.fail('终态旧任务不应运行') })
  t.after(() => { jobs.close(); fs.rmSync(dir, { recursive: true, force: true }) })

  const persisted = fs.readFileSync(file, 'utf8')
  const visible = JSON.stringify(jobs.list(metadata()))
  for (const secret of ['pc.example.invalid', 'user:pass', 'legacy-secret', 'TestOwner']) {
    assert.equal(persisted.includes(secret), false, `回写状态不应包含 ${secret}`)
    assert.equal(visible.includes(secret), false, `查询结果不应包含 ${secret}`)
  }
})

test('远端提交响应不明时保留 submission_unknown，不自动再次提交', () => {
  const jobs = createVoiceJobs({ run: async () => { assert.fail('提交未知任务不应启动轮询') } })
  const reserved = jobs.reserve(metadata())
  assert.equal(jobs.markSubmissionUnknown(reserved.taskId, 'PC 接单状态无法确认'), true)
  assert.equal(jobs.list(metadata())[0].state, 'submission_unknown')
  assert.equal(jobs.activate(reserved.taskId, 'remote-1'), false)
  jobs.close()
})
