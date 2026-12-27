import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createStore } from '../plugins/long-memory/store.js'
import { createOrganizer } from '../plugins/long-memory/organize.js'

const quiet = { warn() {} }
const fixture = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-batch-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
const rowsOf = (n = 3) => Array.from({ length: n }, (_, i) => ({ ts: 1000 + i, messageId: i + 1, dir: 'in', text: '消息' + (i + 1) }))
const preparedOf = (scope = 'private:1', extra = {}) => {
  const batch = { scope, watermark: 1002, memories: [{ scope, key: scope, text: '约好周五去公园', importance: 0.7 }], updates: [], ...extra }
  return { ...batch, batchId: createHash('sha256').update(JSON.stringify(batch)).digest('hex') }
}
function organizerOf(store, answer, calls, cfg = {}) {
  return createOrganizer({
    store, archiveDirOf: () => '', cfgOf: () => ({ privateAll: true, minNewMessages: 0, useSessionModel: false, llmBaseUrl: 'https://example.invalid/v1', llmApiKey: 'test', llmModel: 'test', ...cfg }),
    fetchImpl: async (_url, request) => {
      calls.push(JSON.parse(request.body))
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: answer } }] }) }
    },
  })
}

test('整理批次：追加失败或回包未知后重启只恢复已保存结果，不再次调用模型', async (t) => {
  for (const mode of ['before', 'partial', 'after']) await t.test(mode, async (t) => {
    const dir = fixture(t)
    const store = createStore({ dir, log: quiet })
    const calls = []
    const organizer = organizerOf(store, '[{"text":"周五去公园","importance":0.7}]', calls)
    const append = fs.appendFileSync
    let injected = false
    t.mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
      if (String(file) === path.join(dir, 'memories.jsonl') && String(data).includes('"op":"organize_batch"') && !injected) {
        injected = true
        if (mode === 'partial') append(file, String(data).slice(0, Math.floor(String(data).length / 2)), ...rest)
        if (mode === 'after') append(file, data, ...rest)
        throw new Error('模拟写盘中断')
      }
      return append(file, data, ...rest)
    })
    const first = await organizer.organizeOne({ scope: 'private:1', rows: rowsOf() })
    assert.equal(first.code, 'commit_pending')
    assert.equal(store.watermarkOf('private:1'), 0, '未确认的写入不先修改当前视图水位')
    assert.equal(store.size(), 0)
    assert.equal(calls.length, 1)
    const reopened = createStore({ dir, log: quiet })
    const recovered = await organizerOf(reopened, '不应再调用', calls).organizeOne({ scope: 'private:1', rows: [] })
    assert.equal(recovered.ok, true)
    assert.equal(recovered.recovered, true)
    assert.equal(calls.length, 1)
    assert.equal(reopened.size(), 1)
    assert.equal(reopened.watermarkOf('private:1'), 1002)
    assert.equal(createStore({ dir, log: quiet }).size(), 1, '恢复后再次重开不重复落库')
  })
})

test('整理批次：快照写失败仍可从日志恢复整批计划、记忆和水位', (t) => {
  const dir = fixture(t)
  const store = createStore({ dir, log: quiet })
  const plan = store.add({ scope: 'private:1', text: '约好周五去公园', memoryType: 'plan' })
  store.save()
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to) === path.join(dir, 'memories.json')) throw Object.assign(new Error('模拟快照写满'), { code: 'ENOSPC' })
    return rename(from, to)
  })
  store.prepareOrganizeBatch(preparedOf('private:1', { memories: [{ scope: 'private:1', text: '已经平安回家' }], updates: [{ id: plan.id, state: 'completed' }] }))
  const result = store.commitOrganizeBatch('private:1')
  assert.equal(result.ok, true)
  const reopened = createStore({ dir, log: quiet })
  assert.equal(reopened.size(), 2)
  assert.equal(reopened.get(plan.id).state, 'completed')
  assert.equal(reopened.watermarkOf('private:1'), 1002)
})

test('整理批次：准备文件保存失败可在同进程重试，已得到的模型结果不重烧', async (t) => {
  const dir = fixture(t)
  const store = createStore({ dir, log: quiet })
  const calls = []
  const organizer = organizerOf(store, '[{"text":"记住本次结果"}]', calls)
  const rename = fs.renameSync
  let failed = false
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to).includes(path.sep + '.organize-pending' + path.sep) && !failed) {
      failed = true
      throw Object.assign(new Error('模拟准备文件磁盘满'), { code: 'ENOSPC' })
    }
    return rename(from, to)
  })
  assert.equal((await organizer.organizeOne({ scope: 'private:1', rows: rowsOf() })).code, 'commit_pending')
  assert.equal((await organizer.organizeOne({ scope: 'private:1', rows: [] })).ok, true)
  assert.equal(calls.length, 1)
  assert.equal(store.size(), 1)
})

test('整理批次：合法空提取可靠确认，坏JSON不推进水位', async (t) => {
  for (const [answer, ok] of [['{"add":[],"update":[]}', true], ['这不是结构化结果', false]]) await t.test(String(ok), async (t) => {
    const dir = fixture(t)
    const store = createStore({ dir, log: quiet })
    const result = await organizerOf(store, answer, []).organizeOne({ scope: 'private:1', rows: rowsOf() })
    assert.equal(result.ok, ok)
    assert.equal(store.size(), 0)
    assert.equal(store.watermarkOf('private:1'), ok ? 1002 : 0)
    fs.rmSync(path.join(dir, 'memories.json'), { force: true })
    assert.equal(createStore({ dir, log: quiet }).watermarkOf('private:1'), ok ? 1002 : 0, '没有快照也能回放空批次水位')
  })
})

test('逐条记忆区分实际引用和批次来源，排除虚构编号、管理命令与机器人回复', async t => {
  const dir = fixture(t)
  const store = createStore({ dir, log: quiet })
  const calls = []
  const rows = rowsOf(5)
  rows[2].dir = 'out'
  rows[3].text = '/memory correct old 未确认的修正'
  rows[4].text = '你记错了，我不喜欢这个了'
  rows.push({ ts: 1005, dir: 'in', messageId: 6, text: '[表情:兰花]' })
  const answer = JSON.stringify([
    { text: '第一条', sourceMsgIds: [2, '2', 3, 4, 5, 99, {}] },
    { text: '无有效依据', sourceMsgIds: [3, 4, 5, 6, 99] },
    { text: '错误类型', sourceMsgIds: '2' },
    { text: '没有支持来信', sourceMsgIds: [] },
    { text: '旧格式省略编号' },
  ])
  const result = await organizerOf(store, answer, calls).organizeOne({ scope: 'private:1', rows })
  assert.equal(result.ok, true)
  const prompt = calls[0].messages.at(-1).content
  assert.match(prompt, /\[2\] 对方: 消息2/)
  assert.doesNotMatch(prompt, /未确认的修正|我不喜欢这个了|兰花/)
  assert.equal(result.added, 2)
  assert.equal(store.watermarkOf('private:1'), rows[2].ts)
  const entries = createStore({ dir, log: quiet }).all()
  assert.deepEqual(entries.map(m => [m.sourceKind, m.sourceMsgIds]), [['cited', [2]], ['batch', [1, 2]]])
})

test('纯媒体不触发提炼，混合文字保留编号，手动转历史的计划不再交给整理模型', async t => {
  const store = createStore({ dir: fixture(t), log: quiet })
  const scope = 'private:1'
  const id = store.add({ scope, text: '旧展览计划', memoryType: 'plan' }).id
  store.setLifecycle(id, 'history')
  const calls = []
  const org = organizerOf(store, JSON.stringify({ update: [{ id, state: 'completed' }] }), calls)
  const rows = rowsOf().map(row => ({ ...row, text: '[图片][视频]' }))
  rows[0] = { ...rows[0], dir: 'out', text: '机器人的推断' }
  await org.organizeOne({ scope, rows })
  assert.equal(calls.length, 0)
  rows[2].text = '[图片]新画册到了'
  const result = await org.organizeOne({ scope, rows })
  assert.equal(result.ok, true)
  assert.equal(result.updated, 0)
  const prompt = calls[0].messages.at(-1).content
  assert.match(prompt, /\[3\] 对方: 新画册到了/)
  assert.doesNotMatch(prompt, /旧展览计划|\[图片\]|\[视频\]/)
})

test('跨午夜整理按原消息确定日期，跳过日常与低分见闻，保留明示请求和限时事实', async t => {
  const dir = fixture(t)
  const store = createStore({ dir, log: quiet })
  const calls = []
  const scope = 'private:1'
  const ts = Date.parse('2025-05-01T23:59:00+08:00')
  const rows = ['去洗漱了', '吃了面', '帮我记住蓝色标签', '今天临时换教室', '偏好简短回答'].map((text, i) =>
    ({ dir: 'in', text, ts: ts + i * 16000, messageId: i + 1 }))
  const answer = JSON.stringify([
    { text: '准备去洗漱', type: 'event', importance: 0.85, sourceMsgIds: [1] },
    { text: '吃了面', type: 'fact', importance: 0.5, sourceMsgIds: [2] },
    { text: '蓝色标签', type: 'fact', importance: 0.45, sourceMsgIds: [3] },
    { text: '换教室', type: 'fact', importance: 0.7, dueAt: '2025-05-01', sourceMsgIds: [4] },
    { text: '偏好简短回答', type: 'preference', lifetime: 'durable', importance: 0.7, sourceMsgIds: [5] },
  ])
  const org = organizerOf(store, answer, calls)
  const preview = await org.organizeOne({ scope, rows, dryRun: true })
  assert.equal(preview.wouldAdd, 3)
  assert.equal(store.size(), 0)
  const result = await org.organizeOne({ scope, rows })
  assert.equal(result.added, 3)
  assert.match(calls[0].messages.at(-1).content, /2025-05-01 23:59 \[4\].*换教室\n2025-05-02 00:00 \[5\]/)
  const reopened = createStore({ dir, log: quiet })
  const entries = reopened.all()
  assert.deepEqual(entries.map(m => m.text), ['蓝色标签', '换教室', '偏好简短回答'])
  assert.equal(entries[1].sourceAt, rows[3].ts)
  assert.equal(entries[1].dueAt, ts + 60000)
  assert.equal(reopened.watermarkOf(scope), rows[4].ts)
})

test('整理批次：来源仅包含正文实际纳入的消息，省略窗口不伪装下一轮补齐', async (t) => {
  const dir = fixture(t)
  const store = createStore({ dir, log: quiet })
  const calls = []
  const rows = rowsOf(15).map((row, i) => ({ ...row, text: '唯一消息' + i + '段落' + '内容'.repeat(65) }))
  const result = await organizerOf(store, '[{"text":"最后一段的记忆"}]', calls, { maxMessagesPerRound: 10, maxCharsPerRound: 500 }).organizeOne({ scope: 'private:1', rows })
  assert.equal(result.ok, true)
  const prompt = calls[0].messages.at(-1).content
  const actuallyIncluded = rows.filter((row) => prompt.includes(row.text)).map((row) => row.messageId)
  assert.ok(actuallyIncluded.length > 0 && actuallyIncluded.length < rows.length)
  assert.deepEqual(store.all()[0].sourceMsgIds, actuallyIncluded)
  assert.equal(result.inputMessages, actuallyIncluded.length)
  assert.equal(result.omittedMessages, rows.length - actuallyIncluded.length)
  assert.equal(store.watermarkOf('private:1'), rows.at(-1).ts)
})

test('整理批次：同批重复文本可合并，范围错误整批拒绝', (t) => {
  const dir = fixture(t)
  const store = createStore({ dir, log: quiet })
  const batch = preparedOf('private:1')
  batch.memories.push({ scope: 'private:1', text: batch.memories[0].text, importance: 0.9 })
  store.prepareOrganizeBatch(batch)
  assert.equal(store.commitOrganizeBatch('private:1').ok, true)
  assert.equal(store.size(), 1)
  assert.equal(store.all()[0].importance, 0.9)
  assert.equal(createStore({ dir, log: quiet }).size(), 1)
  assert.throws(() => store.prepareOrganizeBatch(preparedOf('group:2', { memories: [{ scope: 'private:1', text: '不能借权' }] })), /来源不匹配/)
  const other = store.add({ scope: 'private:9', text: '另一私聊计划', memoryType: 'plan' })
  store.prepareOrganizeBatch(preparedOf('group:2', { updates: [{ id: other.id, state: 'completed' }] }))
  assert.throws(() => store.commitOrganizeBatch('group:2'), /不属于当前会话/)
  assert.equal(store.get(other.id).state, 'active')
  assert.equal(store.watermarkOf('group:2'), 0)
})

test('整理批次：待提交文件清理失败、重启及定时门槛提高不导致重复模型调用', async (t) => {
  const dir = fixture(t)
  const store = createStore({ dir, log: quiet })
  const calls = []
  const unlink = fs.unlinkSync
  t.mock.method(fs, 'unlinkSync', (file) => {
    if (String(file).includes(path.sep + '.organize-pending' + path.sep)) throw Object.assign(new Error('模拟文件占用'), { code: 'EBUSY' })
    return unlink(file)
  })
  assert.equal((await organizerOf(store, '[{"text":"同一份结果"}]', calls).organizeOne({ scope: 'private:1', rows: rowsOf() })).ok, true)
  const reopened = createStore({ dir, log: quiet })
  const organizer = organizerOf(reopened, '不应再调用', calls, { minNewMessages: 200 })
  const result = await organizer.run()
  assert.equal(result.failed.length, 0)
  assert.equal(result.scopes, 1)
  assert.equal(calls.length, 1)
  assert.equal(reopened.size(), 1)
})

test('整理批次：压缩日志替换后快照失败，旧快照代号不能跳过新日志', (t) => {
  const dir = fixture(t)
  const store = createStore({ dir, log: quiet, maxEventsBeforeCompact: 1 })
  store.prepareOrganizeBatch(preparedOf())
  store.commitOrganizeBatch('private:1')
  store.save()
  store.add({ scope: 'private:1', text: '压缩前的新记忆' })
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to) === path.join(dir, 'memories.json')) throw Object.assign(new Error('模拟替换后快照失败'), { code: 'ENOSPC' })
    return rename(from, to)
  })
  assert.throws(() => store.save(), /快照失败/)
  const reopened = createStore({ dir, log: quiet })
  assert.equal(reopened.size(), 2)
  assert.equal(reopened.watermarkOf('private:1'), 1002)
})

test('整理批次：旧JSONL和旧快照仍可读取，快照失效后新水位从事件恢复', (t) => {
  const dir = fixture(t)
  const memory = { id: 'old-1', scope: 'private:1', text: '旧记忆' }
  const line = JSON.stringify({ op: 'add', memory }) + '\n'
  fs.writeFileSync(path.join(dir, 'memories.jsonl'), line)
  fs.writeFileSync(path.join(dir, 'memories.json'), JSON.stringify({ version: 1, eventBytes: Buffer.byteLength(line), memories: [memory], watermarks: { 'private:1': 7 } }))
  const store = createStore({ dir, log: quiet })
  assert.equal(store.get('old-1').text, '旧记忆')
  assert.equal(store.watermarkOf('private:1'), 7)
  store.setWatermark('private:1', 9)
  fs.rmSync(path.join(dir, 'memories.json'))
  assert.equal(createStore({ dir, log: quiet }).watermarkOf('private:1'), 9)
})

test('整理批次：损坏的待提交文件阻止重复请求模型', async (t) => {
  const dir = fixture(t)
  const store = createStore({ dir, log: quiet })
  store.prepareOrganizeBatch(preparedOf())
  const file = path.join(dir, '.organize-pending', fs.readdirSync(path.join(dir, '.organize-pending'))[0])
  fs.writeFileSync(file, '{损坏')
  const calls = []
  const result = await organizerOf(createStore({ dir, log: quiet }), '[{"text":"不应出现"}]', calls).organizeOne({ scope: 'private:1', rows: rowsOf() })
  assert.equal(result.code, 'pending_unreadable')
  assert.equal(calls.length, 0)
})

test('整理批次：一次未确认追加不会被随后普通记忆写入掩盖或重复', async (t) => {
  const dir = fixture(t)
  const store = createStore({ dir, log: quiet })
  const append = fs.appendFileSync
  let failed = false
  t.mock.method(fs, 'appendFileSync', (file, data, ...rest) => {
    const result = append(file, data, ...rest)
    if (String(data).includes('"op":"organize_batch"') && !failed) { failed = true; throw new Error('完整写入后未确认') }
    return result
  })
  const calls = []
  const organizer = organizerOf(store, '[{"text":"已经写完的记忆"}]', calls)
  assert.equal((await organizer.organizeOne({ scope: 'private:1', rows: rowsOf() })).ok, false)
  store.add({ scope: 'private:1', text: '已经写完的记忆' })
  store.save()
  assert.equal((await organizer.organizeOne({ scope: 'private:1', rows: [] })).ok, true)
  assert.equal(calls.length, 1)
  assert.equal(createStore({ dir, log: quiet }).size(), 1)
})

test('整理批次：提交回执不使硬删正文永久残留在当前压缩文件', (t) => {
  const dir = fixture(t)
  const store = createStore({ dir, log: quiet, maxEventsBeforeCompact: 1 })
  store.prepareOrganizeBatch(preparedOf())
  const result = store.commitOrganizeBatch('private:1')
  store.purge(result.ids[0])
  store.save()
  for (const name of ['memories.json', 'memories.jsonl']) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, name), 'utf8'), /约好周五去公园/)
  }
  assert.equal(createStore({ dir, log: quiet }).size(), 0)
})

test('整理批次：预览可复用待提交结果但不提交，也不重复调用模型', async (t) => {
  const dir = fixture(t)
  const store = createStore({ dir, log: quiet })
  store.prepareOrganizeBatch(preparedOf())
  const calls = []
  const result = await organizerOf(store, '不应调用', calls).organizeOne({ scope: 'private:1', dryRun: true })
  assert.equal(result.ok, true)
  assert.equal(result.dryRun, true)
  assert.equal(result.wouldAdd, 1)
  assert.equal(calls.length, 0)
  assert.equal(store.size(), 0)
  assert.equal(store.watermarkOf('private:1'), 0)
})

test('整理批次：同一会话的并发整理不会双重请求模型', async (t) => {
  const dir = fixture(t)
  const store = createStore({ dir, log: quiet })
  let release
  let calls = 0
  const response = new Promise((resolve) => { release = resolve })
  const organizer = createOrganizer({
    store, cfgOf: () => ({ privateAll: true, useSessionModel: false, llmBaseUrl: 'https://example.invalid/v1', llmApiKey: 'test', llmModel: 'test' }),
    archiveDirOf: () => '', fetchImpl: async () => { calls += 1; return response },
  })
  const first = organizer.organizeOne({ scope: 'private:1', rows: rowsOf() })
  assert.equal((await organizer.organizeOne({ scope: 'private:1', rows: rowsOf() })).code, 'busy')
  release({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '[]' } }] }) })
  assert.equal((await first).ok, true)
  assert.equal(calls, 1)
})
