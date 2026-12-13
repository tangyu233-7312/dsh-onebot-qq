/**
 * test/audit-self-log.test.js — 我自己的流水账（kernel/self-log.js，2026-10-30）
 *
 * 为什么要有它：DSH 的会话是一条 QQ 线一个，它在群里 / 看视频的地方 / 空间工作区
 * 干过什么，私聊里的它一概不知道，于是出现「唉？已经看了吗？」。
 * 这份流水账就是跨会话的唯一真相，坏了 → 撕裂感回来。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { createSelfLog } from '../kernel/self-log.js'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'selflog-'))
}

test('append → readDay：写进去的能原样读出来', () => {
  const dir = tmp()
  const log = createSelfLog({ dataDir: dir, log: quiet })
  assert.equal(log.append({ kind: 'watch', what: '看了个视频', why: '自己想看的', where: '私聊' }), true)
  const rows = log.readDay()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'watch')
  assert.equal(rows[0].what, '看了个视频')
  assert.match(rows[0].at, /^\d{2}:\d{2}$/, '要带人能看的时间')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('append 永远不抛：dataDir 不可写也只返回 false', () => {
  const log = createSelfLog({ dataDir: '/\u0000bad', log: quiet })
  assert.doesNotThrow(() => log.append({ kind: 'watch', what: 'x' }))
  assert.equal(log.append({ kind: 'watch', what: 'x' }), false)
})

test('换行会被压平，不会把 jsonl 撑坏', () => {
  const dir = tmp()
  const log = createSelfLog({ dataDir: dir, log: quiet })
  log.append({ kind: 'watch', what: '第一行\n第二行', why: 'a\r\nb' })
  const rows = log.readDay()
  assert.equal(rows.length, 1, '一条记录仍然是一行')
  assert.equal(rows[0].what.includes('\n'), false)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('countToday / recent：按类型计数、按条数取最近', () => {
  const dir = tmp()
  const log = createSelfLog({ dataDir: dir, log: quiet })
  log.append({ kind: 'watch', what: '视频1' })
  log.append({ kind: 'watch', what: '视频2' })
  log.append({ kind: 'qzone', what: '发了说说' })
  assert.equal(log.countToday('watch'), 2)
  assert.equal(log.countToday('qzone'), 1)
  assert.equal(log.recent(2).length, 2)
  assert.equal(log.recent(2)[1].what, '发了说说', 'recent 要按时间正序取最后几条')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('todayLine：只挑有信息量的几类，且带上时间', () => {
  const dir = tmp()
  const log = createSelfLog({ dataDir: dir, log: quiet })
  log.append({ kind: 'misc', what: '这条不该出现在经历里' })
  log.append({ kind: 'watch', what: '看了个视频', where: '私聊' })
  log.append({ kind: 'qzone', what: '发了条说说', where: '空间工作区' })
  const line = log.todayLine()
  assert.match(line, /看了个视频/)
  assert.match(line, /发了条说说/)
  assert.match(line, /空间工作区/, '不同场合的事要标出来，否则它会以为都在私聊发生')
  assert.equal(line.includes('这条不该出现在经历里'), false)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('没有任何记录时 todayLine 返回空串（别让提示词里出现空的「我今天的经历」）', () => {
  const dir = tmp()
  const log = createSelfLog({ dataDir: dir, log: quiet })
  assert.equal(log.todayLine(), '')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('重复观看在原条目合并时间，标题与长状态只显示一次，max按合并条目算', () => {
  const log = createSelfLog({ log: quiet })
  const rows = [
    { at: '07:20', kind: 'watch', what: '看完了「视频甲」', bvid: 'BV1xx411c7mD', thought: '感想' },
    { at: '09:05', kind: 'watch', what: '看完了（3:40）「视频乙」', bvid: 'BV1W3CGziEyk', thought: '感想' },
    { at: '09:07', kind: 'watch', what: '看了 B 站视频「视频乙」', bvid: 'http://www.bilibili.com/video/av12345', thought: '' },
    { at: '09:09', kind: 'watch', what: '看了 B 站视频「视频乙」', bvid: 'http://www.bilibili.com/video/av12345', thought: '' },
  ]
  const original = structuredClone(rows)
  const line = log.todayLine({ rows, max: 2 })
  assert.equal(line, '07:20 看完了「视频甲」；09:05、09:07、09:09 看完了（3:40）「视频乙」')
  assert.deepEqual(rows, original, '摘要合并不改写原始记录')
  assert.doesNotMatch(line, /看·无感想|只记了标题/)
  assert.equal(log.todayLine({ rows: [rows[2]] }), '09:07 看了 B 站视频「视频乙」')
  const distinct = log.todayLine({ rows: [rows[1], { ...rows[1], at: '10:00', bvid: 'BV1GJ411x7h7' }] })
  assert.equal(distinct.split('；').length, 2, '同标题的两个明确不同BV不混并')
})

test('坏行跳过、不抛（用户可能手改过日志）', () => {
  const dir = tmp()
  const log = createSelfLog({ dataDir: dir, log: quiet })
  log.append({ kind: 'watch', what: '好的这条' })
  fs.appendFileSync(log.fileOf(Date.now()), '{这不是JSON}\n', 'utf8')
  const rows = log.readDay()
  assert.equal(rows.length, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('经历按本地日隔离，追加和外部替换立即可见，修改读出的记录不会污染下一次读取', () => {
  let at = new Date(2026, 10, 8, 23, 59).getTime()
  const log = createSelfLog({ dataDir: tmp(), log: quiet, now: () => at })
  log.append({ kind: 'watch', what: '第一条' })
  const yesterday = at
  const file = log.fileOf(at)
  log.readDay()[0].what = '篡改'
  const rows = log.readDay()
  assert.equal(rows[0].what, '第一条')
  rows[0].what = '第二次篡改'
  assert.equal(log.readDay()[0].what, '第一条')
  log.append({ kind: 'browse', what: '第二条' })
  assert.equal(log.readDay().length, 2)
  fs.appendFileSync(file, `bad\n${JSON.stringify({ ts: at, what: '外部追加' })}\n`)
  assert.equal(log.readDay().at(-1).what, '外部追加')
  fs.writeFileSync(file, JSON.stringify({ ts: at, what: '新内容', extra: { tag: 1 } }) + '\n')
  log.readDay()[0].extra.tag = 2
  assert.deepEqual(log.readDay(), [{ ts: at, what: '新内容', extra: { tag: 1 } }])
  at += 120000
  assert.deepEqual(log.readDay(), [])
  log.append({ what: '今天' })
  assert.equal(log.readDay(yesterday)[0].what, '新内容')
  assert.deepEqual(log.recent(2).map(row => row.what), ['新内容', '今天'])
})
