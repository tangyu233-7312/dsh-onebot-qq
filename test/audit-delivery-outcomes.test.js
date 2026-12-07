/** 发送确认/拒绝/未知的公开行为：真实本地HTTP，不连接QQ或模型。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { OneBotAdapter } from '../kernel/onebot-adapter.js'
import { createDeliver } from '../kernel/state-pipeline.js'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const GROUP = 'group:20001'
const rejected = () => Object.assign(new Error('协议明确拒绝了此请求'), { code: 'delivery_rejected', deliveryOutcome: 'rejected' })
const unknown = () => Object.assign(new Error('发送结果未确认'), { code: 'delivery_unknown', deliveryOutcome: 'unknown' })
const isUnknown = error => error?.code === 'delivery_unknown'
const json = (res, value, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

async function endpoint(t, respond) {
  const calls = []
  const server = http.createServer(async (req, res) => {
    res.on('error', () => {})
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const call = { action: req.url.slice(1), params: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
      calls.push(call)
      await respond(req, res, call, calls.length)
    } catch { if (!res.destroyed) res.destroy() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve))
    server.closeAllConnections()
    await closed
  })
  // 此组测试不用头像；显式给未使用的夹具路径，避免构造器解析/创建真实默认数据目录。
  return { calls, adapter: new OneBotAdapter({ httpUrl: `http://127.0.0.1:${server.address().port}`, log: quiet, avatarDir: 'unused-outbound-test-avatars' }) }
}

const send = (adapter, method, opts = {}) => method === 'forward'
  ? adapter.sendForward('private:10002', [{ type: 'node', data: { content: '验收' } }], opts)
  : adapter.sendMessage(GROUP, '验收', opts)

test('适配器：文本/卡片仅有合法非零回执ID才确认，负ID和字符串ID保留', async t => {
  for (const [method, id] of [['text', -51], ['forward', '52']]) {
    await t.test(method, async t => {
      const h = await endpoint(t, (_req, res) => json(res, { status: 'ok', retcode: 0, data: { message_id: id } }))
      assert.equal(await send(h.adapter, method), id)
      assert.equal(h.calls.length, 1)
    })
  }
})

test('适配器：协议称成功但缺少/无效ID为accepted_without_id，不宣称成功也不重试', async t => {
  for (const id of [undefined, null, 0, '', '0', false]) {
    await t.test(String(id), async t => {
      const h = await endpoint(t, (_req, res) => json(res, { status: 'ok', retcode: 0, data: { message_id: id } }))
      await assert.rejects(() => send(h.adapter, 'text', { retries: 1 }), error => {
        assert.equal(error.code, 'delivery_unknown')
        assert.equal(error.deliveryOutcome, 'accepted_without_id')
        return true
      })
      assert.equal(h.calls.length, 1)
    })
  }
})

test('适配器：坏/异步/矛盾回包及协议内超时均为未知，即使给重试预算也只请求一次', async t => {
  const cases = [
    ['坏JSON', (_req, res) => { res.writeHead(200); res.end('{bad') }],
    ['空对象', (_req, res) => json(res, {})],
    ['null', (_req, res) => json(res, null)],
    ['异步受理', (_req, res) => json(res, { status: 'async', retcode: 1, data: null })],
    ['成功但retcode矛盾', (_req, res) => json(res, { status: 'ok', retcode: 100, data: { message_id: 53 } })],
    ['失败但有回执ID', (_req, res) => json(res, { status: 'failed', retcode: 100, data: { message_id: 53 } })],
    ['协议内超时', (_req, res) => json(res, { status: 'failed', retcode: 1200, wording: 'Timeout waiting for send result' })],
    ['协议内连接中断', (_req, res) => json(res, { status: 'failed', retcode: 1200, wording: '发送后连接中断，响应丢失' })],
    ['次要错误字段仍有超时', (_req, res) => json(res, { status: 'failed', retcode: 1200, wording: 'failed', message: 'Timeout waiting for send result' })],
    ['拒绝状态却是坏retcode类型', (_req, res) => json(res, { status: 'failed', retcode: [100], wording: 'failed' })],
    ['拒绝状态却是坏wording类型', (_req, res) => json(res, { status: 'failed', retcode: 100, wording: { text: 'failed' } })],
    ['网关错误坏回包', (_req, res) => { res.writeHead(502); res.end('<html>gateway</html>') }],
  ]
  for (const [name, respond] of cases) {
    await t.test(name, async t => {
      const h = await endpoint(t, respond)
      await assert.rejects(() => send(h.adapter, 'text', { retries: 1 }), isUnknown)
      assert.equal(h.calls.length, 1)
    })
  }
})

test('适配器：对端已接收而响应体超时/连接中断，文本与卡片都不盲重发', async t => {
  for (const method of ['text', 'forward']) for (const kind of ['body-timeout', 'connection-reset']) {
    await t.test(method + '/' + kind, async t => {
      const h = await endpoint(t, (req, res) => {
        if (kind === 'connection-reset') req.socket.destroy()
        else { res.writeHead(200, { 'content-type': 'application/json' }); res.flushHeaders() }
      })
      await assert.rejects(() => send(h.adapter, method, { timeoutMs: 150, retries: 1 }), isUnknown)
      assert.equal(h.calls.length, 1, '协议端已看到的发送请求不得因客户端未拿到回包而重复')
    })
  }
})

test('适配器：明确协议拒绝允许有限策略，4xx拒绝与媒体仍不重试', async t => {
  await t.test('明确拒绝后一次安全重试成功', async t => {
    const h = await endpoint(t, (_req, res, _call, n) => n === 1
      ? json(res, { status: 'failed', retcode: 100, wording: '请求未接受' })
      : json(res, { status: 'ok', retcode: 0, data: { message_id: 54 } }))
    assert.equal(await send(h.adapter, 'text', { retries: 1 }), 54)
    assert.equal(h.calls.length, 2)
  })
  await t.test('4xx明确拒绝', async t => {
    const h = await endpoint(t, (_req, res) => json(res, { status: 'failed', retcode: 1403, wording: '权限不足' }, 403))
    await assert.rejects(() => send(h.adapter, 'text', { retries: 2 }), error => error.code === 'delivery_rejected' && error.deliveryOutcome === 'rejected')
    assert.equal(h.calls.length, 1)
  })
  await t.test('媒体覆盖调用方重试预算为零', async t => {
    const h = await endpoint(t, (_req, res) => json(res, { status: 'failed', retcode: 100, wording: '请求未接受' }))
    await assert.rejects(() => h.adapter.sendMedia(GROUP, '[CQ:image,file=unused]', { retries: 5 }), error => error.code === 'delivery_rejected')
    assert.equal(h.calls.length, 1)
  })
})

test('唯一出站：卡片未知、缺ID或未分类异常均不自动降级/留成功档', async t => {
  for (const [name, fail] of [['unknown', () => { throw unknown() }], ['missing-id', () => null], ['unclassified', () => { throw new Error('连接结果不明') }]]) {
    await t.test(name, async () => {
      let plain = 0, archived = 0
      const deliver = createDeliver({ onebot: { sendForward: async () => fail(), sendMessage: async () => { plain++; return 55 } }, log: quiet, longForward: { threshold: 2 }, onAfterSend: () => archived++ })
      await assert.rejects(() => deliver(GROUP, '这是卡片内容'), isUnknown)
      assert.equal(plain, 0)
      assert.equal(archived, 0)
    })
  }
})

test('唯一出站：卡片明确拒绝可分段，每段确认立即留档，留档异常不反报发送失败', async () => {
  const records = [], wires = []
  const text = '甲'.repeat(12) + '乙'.repeat(12) + '丙'.repeat(12)
  const deliver = createDeliver({
    onebot: { sendForward: async () => { throw rejected() }, sendMessage: async (_target, wire) => { wires.push(wire); return 60 + wires.length } },
    log: quiet, longForward: { threshold: 2 }, replyMaxLength: 12, onAfterSend: rec => {
      records.push(rec)
      if (records.length === 1) throw new Error('本地留档暂时不可用')
    },
  })
  const result = await deliver(GROUP, text)
  assert.equal(result.mode, 'forward-fallback')
  assert.equal(result.deliveryOutcome, 'acknowledged')
  assert.deepEqual(result.messageIds, [61, 62, 63])
  assert.deepEqual(records.map(r => r.messageId), [61, 62, 63])
  assert.equal(records.map(r => r.text).join(''), text)
  assert.equal(wires.length, 3)
})

test('唯一出站：分段后续未知/拒绝保留已确认ID和进度，停止余段且整体不安全重试', async t => {
  for (const [name, laterError] of [['unknown', unknown], ['rejected', rejected]]) {
    await t.test(name, async () => {
      const records = [], wires = []
      const deliver = createDeliver({
        onebot: { sendForward: async () => { throw rejected() }, sendMessage: async (_target, wire) => { wires.push(wire); if (wires.length === 2) throw laterError(); return 71 } },
        log: quiet, longForward: { threshold: 2 }, replyMaxLength: 12, onAfterSend: rec => records.push(rec),
      })
      await assert.rejects(() => deliver(GROUP, '甲'.repeat(12) + '乙'.repeat(12) + '丙'.repeat(12)), error => {
        assert.equal(error.code, 'delivery_unknown')
        assert.equal(error.deliveryOutcome, 'partial')
        assert.deepEqual(error.confirmedMessageIds, [71])
        assert.equal(error.deliveryProgress.nextPartIndex, 1)
        assert.equal(error.deliveryProgress.totalParts, 3)
        assert.equal(error.deliveryProgress.failedPartOutcome, name)
        return true
      })
      assert.equal(wires.length, 2)
      assert.deepEqual(records.map(r => r.messageId), [71])
      assert.equal(records[0].text, '甲'.repeat(12))
    })
  }
})

test('唯一出站：普通消息/媒体缺回执ID不留成功档案', async t => {
  for (const method of ['text', 'media']) {
    await t.test(method, async () => {
      let archived = 0
      const deliver = createDeliver({ onebot: { sendMessage: async () => null, sendMedia: async () => null }, log: quiet, onAfterSend: () => archived++ })
      await assert.rejects(() => method === 'text' ? deliver(GROUP, '验收') : deliver.media(GROUP, '[CQ:image,file=unused]'), isUnknown)
      assert.equal(archived, 0)
    })
  }
})
