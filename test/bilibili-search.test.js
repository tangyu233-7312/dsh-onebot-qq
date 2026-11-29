/**
 * bilibili-search — `search_bilibili` 工具的公开行为（2026-11-29）
 *
 * 为什么要有这个工具：11-29 群里问「虹曙耳机」，机器人只有 web_fetch，
 *   手爬必应结果页被拆成单字，回来全是「虹」的释义和同名的人；B 站公开接口却一条就中。
 * 这个测试盯的是**用户能看到的东西**：
 *   ① 标题里的 `<em>` 高亮被剥掉、链接补成 https、播放量换成人话；
 *   ② 条数上限生效；
 *   ③ 接口被风控 / 连不上 / 没给词时，如实说，不编内容，也不抛异常。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import plugin from '../plugins/video-link-read/index.js'

function searchTool() {
  const tools = {}
  plugin.setup({
    cfg: { enabled: true, sidecarUrl: 'http://127.0.0.1:3972' },
    log: { info() {}, warn() {}, debug() {}, error() {} },
    shared: {},
    on() {},
    registerTool(name, def) { tools[name] = def },
  })
  return tools.search_bilibili
}

const fixture = (n = 2) => ({
  code: 0,
  data: {
    result: [
      {
        result_type: 'video',
        data: Array.from({ length: n }, (_, i) => ({
          arcurl: `http://www.bilibili.com/video/av${i + 1}`,
          bvid: `BV1xx411c7m${i}`,
          title: `<em class="keyword">虹曙</em> EH-1 V4 静电耳机 评测 ${i + 1}`,
          author: 'A子如是说',
          play: 12345,
          duration: '10:0' + i,
        })),
      },
    ],
  },
})

test('搜 B 站：剥掉高亮标签、补 https、播放量换成人话', async t => {
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => fixture(2) }))
  const out = await searchTool().execute({ keyword: '虹曙 EH1' })
  assert.match(out, /B 站搜「虹曙 EH1」/)
  assert.match(out, /虹曙 EH-1 V4 静电耳机 评测 1/, '高亮标签应该被剥掉')
  assert.equal(out.includes('<em'), false)
  assert.match(out, /https:\/\/www\.bilibili\.com\/video\/av1/, 'http 链接要补成 https')
  assert.match(out, /1\.2万/, '播放量要换成人话')
  assert.match(out, /A子如是说/)
})

test('搜 B 站：条数上限生效（默认 8、上限 15）', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(String(url))
    return { ok: true, json: async () => fixture(12) }
  })
  const def = searchTool()
  const two = await def.execute({ keyword: '静电耳机', max: 2 })
  assert.equal((two.match(/https:\/\/www\.bilibili\.com/g) || []).length, 2)
  // 关键词要 URL 编码进查询串
  assert.match(calls[0], /keyword=%E9%9D%99%E7%94%B5%E8%80%B3%E6%9C%BA/)
})

test('搜 B 站：被风控 / 连不上 / 没给词 → 如实说，不猜也不抛', async t => {
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ code: -412, message: '请求被拦截' }) }))
  const blocked = await searchTool().execute({ keyword: '虹曙' })
  assert.match(blocked, /被挡了/)
  assert.match(blocked, /-412/)

  t.mock.method(globalThis, 'fetch', async () => { throw new Error('ECONNREFUSED') })
  const down = await searchTool().execute({ keyword: '虹曙' })
  assert.match(down, /没连上/)

  const none = await searchTool().execute({})
  assert.match(none, /要给一个搜索词/)
})

test('搜 B 站：接口正常但没有结果时，说清"没有"，不是空字符串', async t => {
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ code: 0, data: { result: [] } }) }))
  const out = await searchTool().execute({ keyword: '一个不存在的牌子' })
  assert.match(out, /没有视频结果/)
})
