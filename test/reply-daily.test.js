import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { tmpDir } from './helpers.mjs'
import { createReplyTrace } from '../kernel/reply-trace.js'

test('按北京时间保留 30 天统计，合批工具只计一次，重复发送不重复统计', async t => {
  const dir = tmpDir('reply-daily')
  const file = path.join(dir, 'stats.json')
  const trace = createReplyTrace(file)
  const now = Date.parse('2026-12-13T00:01:00+08:00')
  t.mock.timers.enable({ apis: ['Date'], now })
  const begin = at => trace.begin({ chatKey: 'private:987654', text: '不能存储', isGroup: false }, at)
  for (let n = 36; n > 0; n--) begin(now - n * 86400000)
  const ids = [begin(now - 50), begin(now - 25)]
  await trace.runTool(ids, async () => ({ ok: false }))
  trace.mark(ids, 'sent', 'sent')
  trace.mark(ids, 'sent', 'sent')
  await trace.flush()
  const days = createReplyTrace(file).daily()
  assert.equal(days.length, 30)
  assert.deepEqual(days[0], { day: '2026-12-13', incoming: 2, proactive: 0, tools: 1, failedTools: 1, sent: 2, elapsedMs: 75, gated: 0, notWoken: 0 })
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /不能存储|987654|private/)
})
