import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createQQWebLookupPolicy, webLookupHint } from '../kernel/web-lookup-policy.js'

const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done }); return { promise, resolve } }
const fetched = (url, statusCode = 200, text = '正文') => ({ isError: false,
  value: { url, statusCode, body: { kind: 'text', content: text }, truncated: false },
  content: [{ type: 'text', text }] })
const failed = (message) => ({ isError: true, error: { message }, content: [{ type: 'text', text: message }] })
const execution = (url, sid = 'session-1', signal = new AbortController().signal) => ({
  name: 'web_fetch', agent: { session: { id: sid } }, signal, arguments: Object.freeze({ url }), token: Symbol(),
})
const turnFor = (sid = 'session-1', chatKey = 'group:20001') => ({ sessionId: sid, chatKey })

test('同一QQ轮并发抓相同页面只取一次，返回值可独立按原工具schema渲染，fragment不造成重复', async (t) => {
  const gate = deferred(), started = deferred()
  let requests = 0
  const server = http.createServer(async (_req, res) => { requests++; started.resolve(); await gate.promise; res.end('真实本地HTTP正文') })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const url = 'http://127.0.0.1:' + server.address().port + '/article?q=1'
  const turn = turnFor(), policy = createQQWebLookupPolicy({ resolveTurn: () => turn })
  let delegated = 0
  const run = (exec) => policy.execute(exec, async () => {
    delegated++
    const response = await fetch(exec.arguments.url, { signal: exec.signal })
    return fetched(url, response.status, await response.text())
  })
  const first = run(execution(url + '#one'))
  await started.promise
  const second = run(execution(url + '#two'))
  gate.resolve()
  const [a, b] = await Promise.all([first, second])
  assert.deepEqual(b.value, a.value)
  assert.notEqual(b.value, a.value, '不向另一个执行暴露可变结果对象')
  b.value.body.content = '调用方局部修改'
  const again = await run(execution(url))
  assert.equal(again.value.body.content, '真实本地HTTP正文')
  assert.equal(requests, 1)
  assert.equal(delegated, 1, '不是仅在提示词宣称去重，实际next/HTTP仅一次')
})

test('完整query、当前轮、会话和工具注册身份分别隔离，不借模型target复用', async () => {
  let turn = turnFor(), calls = 0
  const policy = createQQWebLookupPolicy({ resolveTurn: () => turn })
  const run = (exec) => policy.execute(exec, async () => { calls++; return fetched(exec.arguments.url) })
  await run(execution('https://example.invalid/a?q=1'))
  await run(execution('https://example.invalid/a?q=2'))
  assert.equal(calls, 2)
  turn = turnFor()
  await run(execution('https://example.invalid/a?q=1'))
  assert.equal(calls, 3, '下一轮不复用上一轮网页正文')
  await run(execution('https://example.invalid/a?q=1', 'foreign-session'))
  assert.equal(calls, 4, '可信turn与执行会话不一致直接走原能力，不读取本轮缓存')
  const exec = execution('https://example.invalid/a?q=1')
  exec.arguments = Object.freeze({ url: exec.arguments.url, target: 'private:10001' })
  await run(exec)
  assert.equal(calls, 5, '模型附加target不能选择其他缓存域')
  let definition = {}
  const scoped = execution('https://example.invalid/registered')
  scoped.toolSet = { view: () => new Map([['web_fetch', definition]]) }
  await run(scoped); definition = {}; await run(scoped)
  assert.equal(calls, 7, '工具定义热换后不复用旧定义的结果')
  // DSH 0.3 不再提供 toolSet：执行记录上的 definition 即本轮解析到的定义，热换后仍要隔离
  let directDefinition = {}
  const direct = execution('https://example.invalid/direct-definition')
  direct.definition = directDefinition
  await run(direct)
  await run(direct)
  assert.equal(calls, 8, '同一轮相同 definition 复用')
  directDefinition = {}
  direct.definition = directDefinition
  await run(direct)
  assert.equal(calls, 9, 'definition 更换后不复用旧结果')
})

for (const [status, expectedCalls] of [[200, 1], [404, 1], [410, 1], [401, 2], [403, 2], [429, 2], [500, 2]]) {
  test('最终HTTP ' + status + '保持原状态，缓存语义明确且不自动重试', async () => {
    const turn = turnFor(), policy = createQQWebLookupPolicy({ resolveTurn: () => turn })
    let calls = 0
    const exec = execution('https://example.invalid/status')
    const next = async () => { calls++; return fetched(exec.arguments.url, status) }
    for (let n = 0; n < 2; n++) assert.equal((await policy.execute(exec, next)).value.statusCode, status)
    assert.equal(calls, expectedCalls)
  })
}

test('复合provider错误不猜成404，不缓存错误、不自动重试；throw后也可再次请求', async () => {
  const turn = turnFor(), policy = createQQWebLookupPolicy({ resolveTurn: () => turn })
  const exec = execution('https://example.invalid/missing')
  let calls = 0
  const next = async () => { calls++; return failed('direct HTTP 404; exa unavailable; all tiers failed') }
  assert.equal((await policy.execute(exec, next)).isError, true)
  assert.equal(calls, 1)
  await policy.execute(exec, next)
  assert.equal(calls, 2)
  await assert.rejects(policy.execute(exec, async () => { throw Error('pipeline失败') }), /pipeline失败/)
  assert.equal((await policy.execute(exec, async () => fetched(exec.arguments.url))).isError, false)
})

test('跟随者取消只停止自身等待，不取消leader；leader取消不偷偷重新发请求', async () => {
  const turn = turnFor(), policy = createQQWebLookupPolicy({ resolveTurn: () => turn })
  const gate = deferred(), entered = deferred()
  let calls = 0
  const followerController = new AbortController()
  const leader = policy.execute(execution('https://example.invalid/wait'), async () => { calls++; entered.resolve(); await gate.promise; return fetched('https://example.invalid/wait') })
  await entered.promise
  const follower = policy.execute(execution('https://example.invalid/wait', 'session-1', followerController.signal), async () => { calls++; throw Error('不应独立派发') })
  const rejected = assert.rejects(follower, { name: 'AbortError' })
  followerController.abort()
  await rejected
  gate.resolve()
  assert.equal((await leader).isError, false)
  assert.equal(calls, 1)

  const controller = new AbortController(), active = deferred()
  const first = policy.execute(execution('https://example.invalid/abort', 'session-1', controller.signal), async () => {
    calls++; active.resolve()
    await new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }))
    return failed('源请求已取消')
  })
  await active.promise
  const second = policy.execute(execution('https://example.invalid/abort'), async () => { calls++; throw Error('不自动重发') })
  controller.abort()
  assert.equal((await first).isError, true)
  assert.equal((await second).isError, true)
  assert.equal(calls, 2)
  assert.equal((await policy.execute(execution('https://example.invalid/abort'), async () => { calls++; return fetched('https://example.invalid/abort') })).isError, false)
  assert.equal(calls, 3, '后续显式调用可以重新请求，wrapper自身不重试')
})

test('同一轮缓存到期、超大正文、附加上下文和非QQ会话都不错误复用', async () => {
  const turn = turnFor()
  let now = 1, calls = 0
  const policy = createQQWebLookupPolicy({ resolveTurn: () => turn, now: () => now, ttlMs: 100, maxBytes: 200 })
  const exec = execution('https://example.invalid/fresh')
  const next = async () => { calls++; return fetched(exec.arguments.url) }
  await policy.execute(exec, next); now += 101; await policy.execute(exec, next)
  assert.equal(calls, 2)
  for (let i = 0; i < 2; i++) await policy.execute(execution('https://example.invalid/large'), async () => { calls++; return fetched('https://example.invalid/large', 200, 'x'.repeat(300)) })
  assert.equal(calls, 4)
  for (let i = 0; i < 2; i++) await policy.execute(execution('https://example.invalid/context'), async () => { calls++; return { ...fetched('https://example.invalid/context'), additionalContexts: [{ role: 'user', content: '独立上下文' }] } })
  assert.equal(calls, 6)
  const unowned = createQQWebLookupPolicy({ resolveTurn: () => null })
  for (let i = 0; i < 2; i++) await unowned.execute(exec, next)
  assert.equal(calls, 8)
})

test('相同搜索批次只在本轮复用，查询顺序/内容保留，不叠加provider重试', async () => {
  const turn = turnFor(), policy = createQQWebLookupPolicy({ resolveTurn: () => turn })
  let calls = 0
  const next = async () => { calls++; return { isError: false, value: { sources: [{ url: 'https://example.invalid/source' }], truncated: false }, content: [] } }
  const exec = { ...execution('unused'), name: 'web_search', arguments: Object.freeze({ queries: ['甲', '乙'] }) }
  await policy.execute(exec, next); await policy.execute(exec, next)
  assert.equal(calls, 1)
  await policy.execute({ ...exec, arguments: { queries: ['乙', '甲'] } }, next)
  assert.equal(calls, 2)
  assert.ok(webLookupHint('OneBot get_msg').includes('https://11.onebot.dev/'))
  assert.equal(webLookupHint('早上好'), '', '普通聊天不增加联网提示负担')
  assert.equal(webLookupHint('OneBot v12').includes('11.onebot.dev'), false)
  assert.match(webLookupHint('ComfyUI'), /云端API和本机服务/)
})
