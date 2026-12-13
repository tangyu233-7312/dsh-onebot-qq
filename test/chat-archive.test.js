import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createChatArchive } from '../kernel/chat-archive.js'
import { seedGroups, seedPrivate } from '../kernel/proactive-baseline.js'
import { turnStore } from '../kernel/state-pipeline.js'
import { bootKernel, emitRaw, tmpDir, groupAtEvent, ADMIN_QQ, GROUP_ID } from './helpers.mjs'

const group = `group:${GROUP_ID}`
const home = `private:${ADMIN_QQ}`
const read = (dir, key) => fs.readFileSync(path.join(dir, key.replace(':', '_') + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)

test('冷场起点读取最新有效分片，跳过残行，异步读取不覆盖新入站', async () => {
  const archiveDir = tmpDir('baseline')
  const file = path.join(archiveDir, 'private_10001.jsonl')
  fs.writeFileSync(file, JSON.stringify({ ts: 30 }))
  fs.writeFileSync(file + '.1', JSON.stringify({ ts: 42, text: '合成'.repeat(18000) }) + '\n坏行\n')
  fs.writeFileSync(file + '.bak', JSON.stringify({ ts: 100 }))
  const state = new Map([[home, {}], [group, { lastInboundAt: 9000 }]])
  const options = { state, archiveDir, log: { info() {}, debug() {} }, archive: { flush: async () => {} },
    onebot: { groupHistory: async () => [{ time: 5 }] },
    pacing: { allowedPrivateQqs: () => [ADMIN_QQ], allowedGroupIds: () => [GROUP_ID] } }
  await Promise.all([seedGroups(options), seedPrivate(options)])
  assert.equal(state.get(home).lastInboundAt, 42)
  assert.equal(state.get(group).lastInboundAt, 9000)
  const running = seedPrivate(options)
  state.get(home).lastInboundAt = 99
  await running
  assert.equal(state.get(home).lastInboundAt, 99)
})

test('交错收发按聊天保持顺序，排队后改对象或热改目录不改变已接收记录', async () => {
  const dir = tmpDir('archive')
  const config = { enabled: true, dir }
  const archive = createChatArchive(config)
  const record = { messageId: 1, sender: { name: '原名' } }
  archive(group, record)
  record.sender.name = '后来改名'
  archive(home, { messageId: 2 })
  await new Promise(resolve => setImmediate(resolve))
  for (let n = 3; n <= 503; n++) archive(group, { messageId: n })
  config.dir = path.join(dir, 'next')
  archive(group, { messageId: 504 })
  config.enabled = false
  archive(home, { messageId: 505 })
  await archive.close()
  const rows = read(dir, group)
  assert.equal(rows[0].sender.name, '原名')
  assert.deepEqual(rows.map(row => row.messageId), [1, ...Array.from({ length: 501 }, (_, i) => i + 3)])
  assert.deepEqual(read(dir, home), [{ messageId: 2 }])
  assert.deepEqual(read(config.dir, group), [{ messageId: 504 }])
  assert.equal(archive.status().written, 504)
})

test('压力、无效标识与目录故障可观测，后续批次可继续留档，诊断不含正文或地址', async () => {
  const dir = tmpDir('archive')
  const config = { enabled: true, dir: path.join(dir, 'occupied') }
  fs.writeFileSync(config.dir, '')
  const warnings = []
  const archive = createChatArchive(config, { warn: line => warnings.push(line) }, { maxRows: 2, maxBytes: 100 })
  assert.equal(archive(group, { text: '测试正文' }), true)
  config.dir = dir
  assert.equal(archive(home, { text: '成功' }), true)
  assert.equal(archive(group, {}), false)
  await archive.flush()
  assert.equal(archive(group, { text: '多'.repeat(40) }), false)
  assert.equal(archive('group:../unknown', {}), false)
  assert.equal(archive(group, { text: '恢复' }), true)
  await archive.close()
  assert.equal(archive(group, {}), false)
  assert.deepEqual(read(dir, group), [{ text: '恢复' }])
  assert.deepEqual(read(dir, home), [{ text: '成功' }])
  assert.deepEqual(archive.status(), { enabled: true, queued: 0, bytes: 0, written: 2, failed: 1, refused: 4 })
  assert.ok(warnings.length)
  assert.doesNotMatch(JSON.stringify([archive.status(), warnings]), /测试正文|occupied|20001/)
})

test('翻群和记忆整理能读到刚入队的消息，卸载等到已确认出站写完', async t => {
  const h = await bootKernel({ config: { archive: { enabled: true }, pluginConfig: { 'long-memory': { useSessionModel: false } } } })
  const { kernel } = h
  let disposed = false
  t.after(() => disposed ? undefined : h.dispose())
  await emitRaw(kernel, groupAtEvent({ at: false, text: '合成群消息', messageId: 100 }))
  const browse = await turnStore.run({ chatKey: group }, () => kernel.toolDefs.get('browse_groups').execute({}))
  assert.equal(browse.groups[0].humans, 1)
  const memory = kernel.shared.longMemory
  kernel.archive(home, { dir: 'in', ts: Date.now(), sender: { qq: ADMIN_QQ }, text: '合成私聊' })
  const preview = await memory.preview({ scope: home })
  assert.equal(preview.code, 'not_configured', '应读到留档并在无模型时明确降级')
  kernel.archive('private:10002', { dir: 'in', ts: Date.now(), sender: { qq: 10002 }, text: '其他会话' })
  assert.equal((await memory.organize({ force: true })).scopes, 2)
  const receipt = await kernel.deliver(group, '合成回复')
  kernel.onebot.sendMessage = async () => { throw new Error('协议拒绝') }
  await assert.rejects(kernel.deliver(group, '不应写入'))
  await h.dispose()
  disposed = true
  assert.deepEqual(read(kernel.archiveConfig.dir, group).map(row => [row.dir, row.messageId]), [['in', 100], ['out', receipt.messageId]])
  assert.equal(kernel.archive.status().queued, 0)
})
