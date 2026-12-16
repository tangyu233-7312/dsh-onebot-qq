/**
 * test/long-memory-admin.test.js — 「记忆」页的后端契约（控制台 RPC 端点 mem + schema 控件）。
 *
 * 盯三件事：
 *   ① 控件都在 schema 里、key 是扁平 `long-memory.<字段>`、secret 字段不回显明文；
 *   ② 端点 mem 的每个 op 都能用（status/list/get/forget/restore/boost/export/import/organize/testLlm）；
 *   ③ 破坏性 op 要 confirm / 有备份；插件没加载时如实报错，不假装成功。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createStore } from '../plugins/long-memory/store.js'

import { bootKernel, ADMIN_QQ } from './helpers.mjs'
import { createAdminEndpoints } from '../admin/endpoints.js'
import { collectSchema } from '../admin/schema.js'

async function boot(t) {
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false } }, pluginConfig: { 'long-memory': { autoOrganize: false } } } })
  const api = createAdminEndpoints({ kernel: h.kernel, configPath: h.configPath, dataDir: h.dataDir, log: { warn() {}, info() {}, debug() {}, error() {} } })
  t.after(() => h.dispose())
  return { h, api, lm: h.kernel.shared.longMemory }
}

test('schema：「记忆」页控件齐全，扁平 key，Key 不回显', async (t) => {
  const { h } = await boot(t)
  const schema = collectSchema(h.kernel, h.raw)
  const mine = schema.controls.filter((c) => c.plugin === 'long-memory')
  assert.ok(mine.length >= 20, `控件数=${mine.length}`)
  for (const c of mine) assert.match(c.key, /^long-memory\.[A-Za-z0-9]+$/, `key 要是扁平段：${c.key}`)
  const keys = mine.map((c) => c.field)
  for (const want of ['privateAll', 'privateInclude', 'groupsMode', 'groupsInclude', 'llmBaseUrl', 'llmApiKey', 'llmModel', 'organizePrompt', 'topK', 'graceDays']) {
    assert.ok(keys.includes(want), `缺少控件 ${want}`)
  }
  const secret = mine.find((c) => c.field === 'llmApiKey')
  assert.equal(secret.secret, true, 'API Key 必须按 secret 处理')
  // group 落在「记忆」或「记忆（高级）」两页
  assert.ok(mine.every((c) => c.group === '记忆' || c.group === '记忆（高级）'))
  const info = schema.controls.find((c) => c.plugin === 'long-memory' && c.type === 'info')
  // info 块是纯说明（schema 聚合不换算它），它的“现状”由 `mem.status` 在页面上现算
  assert.equal(info, undefined)
})

test('mem：status / list / get / forget / restore / boost / export / import 全走通', async (t) => {
  const { api, lm } = await boot(t)
  const scope = `private:${ADMIN_QQ}`
  const s0 = await api.handle('mem', { op: 'status' })
  assert.equal(s0.ok, true)
  assert.equal(s0.entries, 0)
  assert.equal(s0.llm.configured, false, '没填接口时如实说未配置')

  const add = lm.store.add({ scope, text: '主人喜欢下雨天', importance: 0.7, tags: ['天气'] })
  const list = await api.handle('mem', { op: 'list' })
  assert.equal(list.ok, true)
  assert.equal(list.total, 1)
  assert.equal(list.items[0].id, add.id)

  const q = await api.handle('mem', { op: 'list', q: '下雨' })
  assert.equal(q.filtered, 1)
  const q0 = await api.handle('mem', { op: 'list', q: '不存在的词' })
  assert.equal(q0.filtered, 0)

  const one = await api.handle('mem', { op: 'get', id: add.id })
  assert.equal(one.ok, true)
  assert.ok(one.score && typeof one.score.score === 'number', '要给出“为什么会被想起来”的分项')

  assert.equal((await api.handle('mem', { op: 'forget', id: add.id })).ok, true)
  assert.equal((await api.handle('mem', { op: 'list' })).total, 0, '忘掉后默认列表里看不到')
  assert.equal((await api.handle('mem', { op: 'list', forgotten: true })).total, 1, '勾选“看已遗忘的”能看到')
  assert.equal((await api.handle('mem', { op: 'restore', id: add.id })).ok, true)

  assert.equal((await api.handle('mem', { op: 'boost', id: add.id, importance: 0.95 })).ok, true)
  assert.equal(lm.store.get(add.id).importance, 0.95)
  assert.equal((await api.handle('mem', { op: 'boost', id: add.id, importance: 3 })).ok, false, '越界要拒绝')

  const ex = await api.handle('mem', { op: 'export', format: 'json' })
  assert.equal(ex.ok, true)
  const im = await api.handle('mem', { op: 'import', text: JSON.stringify([{ scope, text: '饭点到了要吃饭', importance: 0.4 }]) })
  assert.equal(im.ok, true)
  assert.equal(im.added, 1)
  assert.equal(lm.store.size(), 2)
})

test('记忆页先分状态再分页，按遗忘时间查找和恢复，清晰度随时间变化', async t => {
  const { lm, api } = await boot(t)
  const scope = `private:${ADMIN_QQ}`
  const now = Date.now()
  const list = payload => api.handle('mem', { op: 'list', ...payload })
  const old = lm.store.add({ scope, text: '旧偏好', importance: 0.8, memoryType: 'preference', createdAt: now - 25 * 86400000 })
  const expired = lm.store.add({ scope, text: '到期事实', importance: 0.7 })
  assert.equal((await api.handle('mem', { op: 'edit', id: expired.id, dueAt: now - 1 })).ok, true)
  const other = lm.store.add({ scope: 'group:20001', text: '另一条', createdAt: now })
  lm.store.forget(other.id, '手动', now - 1000)
  lm.store.forget(old.id, '测试恢复', now)
  for (let i = 0; i < 201; i++) lm.store.add({ scope, text: '普通记忆' + i, createdAt: now + i })
  const forgotten = await list({ view: 'forgotten', limit: 1 })
  assert.deepEqual(forgotten.counts, { current: 201, history: 1, forgotten: 2 })
  assert.equal(forgotten.items[0].id, old.id)
  assert.ok(forgotten.items[0].effective > 0 && forgotten.items[0].effective < 0.8)
  assert.equal((await list({ forgotten: true, q: '测试恢复', scope })).filtered, 1)
  assert.deepEqual((await list({ view: 'history' })).items.map(m => m.id), [expired.id])
  assert.equal((await list({ page: 1 })).items.length, 1)
  await api.handle('mem', { op: 'restore', id: old.id })
  assert.equal((await list({ view: 'forgotten', page: 1, limit: 1 })).page, 0)
  assert.equal((await list({ q: '旧偏好' })).items[0].effective, 0.8)
})

test('mem.edit：控制台能改正文、标签和类型字段，并拒绝越界作用域', async (t) => {
  const { api, lm } = await boot(t)
  const scope = 'private:' + ADMIN_QQ
  const add = lm.store.add({ scope, text: '旧内容', importance: 0.5, tags: ['旧'] })
  const edited = await api.handle('mem', {
    op: 'edit', id: add.id, text: '新内容', tags: '游戏, Godot', importance: 0.8,
    memoryType: 'plan', state: 'active', dueAt: Date.now() + 3600000,
    entities: String(ADMIN_QQ) + ': 主人',
  })
  assert.equal(edited.ok, true, String(edited.error || ''))
  assert.equal(edited.item.text, '新内容')
  assert.deepEqual(edited.item.tags, ['游戏', 'Godot'])
  assert.equal(edited.item.memoryType, 'plan')
  assert.deepEqual(edited.item.entities, [{ qq: String(ADMIN_QQ), name: '主人' }])

  const bad = await api.handle('mem', { op: 'edit', id: add.id, scope: 'group:99999' })
  assert.equal(bad.ok, false)
  assert.match(String(bad.error || ''), /不在长期记忆存储范围/)
  const sameScope = await api.handle('mem', { op: 'edit', id: add.id, scope })
  assert.equal(sameScope.ok, true)
})

test('mem.edit：控制台状态可在进行中、仅历史、已遗忘间切换并回放', async t => {
  const { api, lm } = await boot(t)
  const scope = `private:${ADMIN_QQ}`
  const add = lm.store.add({ scope, text: '可编辑状态的记忆', dueAt: Date.now() - 1000 })
  const edit = viewState => api.handle('mem', { op: 'edit', id: add.id, viewState })
  const list = view => api.handle('mem', { op: 'list', view, scope })

  assert.equal((await list('current')).total, 0, '过期记忆默认仅历史')
  assert.equal((await edit('current')).ok, true)
  assert.equal((await list('current')).items[0].id, add.id, '手动进行中覆盖自动过期分类')
  assert.equal(lm.recall(scope, { text: '可编辑状态的记忆', currentOnly: true }).hits[0]?.memory.id, add.id, '进行中记忆允许进入当前召回')

  assert.equal((await edit('history')).ok, true)
  const history = await list('history')
  assert.equal(history.items[0].viewState, 'history')
  assert.equal(history.items[0].reason, '手动设为仅历史')
  assert.equal(lm.recall(scope, { text: '可编辑状态的记忆', currentOnly: true }).hits.length, 0, '仅历史记忆不进入当前召回')

  assert.equal((await edit('forgotten')).ok, true)
  assert.equal((await list('forgotten')).items[0].id, add.id)
  assert.equal((await api.handle('mem', { op: 'restore', id: add.id })).ok, true)
  assert.equal((await list('history')).items[0].id, add.id, '恢复后保留上次的仅历史状态')
  assert.equal((await edit('current')).ok, true)
  assert.equal((await list('current')).items[0].id, add.id, '编辑可将历史记录重新设为进行中')

  const reopened = createStore({ dir: lm.store.dir, log: { warn() {} } })
  assert.equal(reopened.get(add.id).viewState, 'current', '重启回放保留手动状态')
  assert.equal((await edit('invalid')).ok, false)
})

test('mem.purgeMany：批量删除去重、一次备份并在备份失败时完整停止', async t => {
  const { api, lm } = await boot(t)
  const scope = `private:${ADMIN_QQ}`
  const a = lm.store.add({ scope, text: '批量删除甲' })
  const b = lm.store.add({ scope, text: '批量删除乙' })
  const removed = await api.handle('mem', { op: 'purgeMany', ids: [a.id, a.id, 'missing', b.id] })
  assert.equal(removed.ok, true)
  assert.equal(removed.deleted, 2)
  assert.equal(lm.store.size(), 0)
  const revisions = path.join(lm.store.dir, '.revisions')
  const files = fs.readdirSync(revisions).filter(file => file.endsWith('.json'))
  assert.equal(files.length, 1, '整批只生成一份删前快照')
  assert.match(files[0], /^purge-/)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(revisions, files[0]), 'utf8')).memories.map(m => m.text), ['批量删除甲', '批量删除乙'])
  assert.equal(files.some(file => file.startsWith('book-')), false, '批量删除不能备份整个记忆库')
  assert.equal(createStore({ dir: lm.store.dir }).size(), 0, '批次事件重启后仍完整生效')

  const second = await boot(t)
  const c = second.lm.store.add({ scope, text: '备份失败时保留' })
  fs.writeFileSync(path.join(second.lm.store.dir, '.revisions'), '阻止创建备份目录')
  const failed = await second.api.handle('mem', { op: 'purgeMany', ids: [c.id] })
  assert.equal(failed.ok, false)
  assert.ok(second.lm.store.get(c.id), '备份失败不能删除任何记忆')
  assert.equal((await second.api.handle('mem', { op: 'purgeMany', ids: Array(101).fill(c.id) })).ok, false)
})

test('记忆导入保留整库恢复点，彻底删除只保存被删记录；快照失败时操作停止', async t => {
  const { api, lm } = await boot(t)
  const scope = `private:${ADMIN_QQ}`
  const { dir } = lm.store
  const { id } = lm.store.add({ scope, text: '原记录' })
  const revisions = path.join(dir, '.revisions')
  const payloads = [{ op: 'import', text: JSON.stringify([{ scope, text: '新增记录' }]) }, { op: 'purge', id }]
  const blocker = fs.openSync(revisions, 'wx')
  fs.closeSync(blocker)
  for (const payload of payloads) {
    const result = await api.handle('mem', payload)
    assert.equal(result.ok, false)
    assert.match(result.error, /备份|快照/)
    assert.deepEqual(createStore({ dir }).all().map(m => m.text), ['原记录'])
  }
  fs.unlinkSync(revisions)
  for (const payload of payloads) assert.equal((await api.handle('mem', payload)).ok, true)
  const copies = fs.readdirSync(revisions).map(file => JSON.parse(fs.readFileSync(path.join(revisions, file), 'utf8')))
  assert.deepEqual(copies.find(b => b.tag === 'import').memories.map(m => m.text), ['原记录'])
  assert.deepEqual(copies.find(b => b.tag === 'purge').memories.map(m => m.text), ['原记录'])
  assert.equal(copies.find(b => b.tag === 'purge').memories.some(m => m.text === '新增记录'), false)
  assert.deepEqual(createStore({ dir }).all().map(m => m.text), ['新增记录'])
})

test('mem：整理须确认，没配接口时测试如实失败', async (t) => {
  const { api } = await boot(t)

  const noConfirm = await api.handle('mem', { op: 'organize' })
  assert.equal(noConfirm.ok, false, '没 confirm 不许花 token')
  const r = await api.handle('mem', { op: 'organize', confirm: true })
  assert.equal(r.ok, true)
  // 没有留档 → 没有要处理的会话；即便有也不会成功（接口没配）
  assert.ok(r.result && Array.isArray(r.result.failed))

  const test1 = await api.handle('mem', { op: 'testLlm' })
  assert.equal(test1.ok, false)
  assert.match(String(test1.reason || ''), /没填全/)
})

test('mem：未知 op 明确报错；插件没加载时不假装成功', async (t) => {
  const { h, api } = await boot(t)
  assert.equal((await api.handle('mem', { op: 'nope' })).ok, false)
  delete h.kernel.shared.longMemory
  const r = await api.handle('mem', { op: 'status' })
  assert.equal(r.ok, false)
  assert.match(String(r.error || ''), /没加载/)
})

test('schema 的 set 能热写存储范围（改完下一轮注入就按新范围走）', async (t) => {
  const { h, api, lm } = await boot(t)
  const r = await api.handle('set', { key: 'long-memory.groupsMode', value: 'list' })
  assert.equal(r.ok, true, String(r.error || ''))
  const r2 = await api.handle('set', { key: 'long-memory.groupsInclude', value: ['20001'] })
  assert.equal(r2.ok, true, String(r2.error || ''))
  // 热改：插件的 cfg 由控制台原地同步；这里直接断言运行时读到的值变了
  await new Promise((res) => setTimeout(res, 50))
  const plug = h.kernel.plugins.find((p) => (p.id || p.plugin?.id) === 'long-memory')
  assert.equal(String(plug.cfg.groupsMode), 'list')
  assert.deepEqual(plug.cfg.groupsInclude.map(String), ['20001'])
  assert.equal(lm.scopeAllowed('group:20001'), true)
  assert.equal(lm.scopeAllowed('group:99999'), false)
})

test('接口配置：控制台 set 的三项，插件里必须真的读到（状态灯必须变已配置）', async (t) => {
  // 2026-11-10 的事故：字段没写 configPath → 控制台存到插件读不到的位置，
  // 页面上看着填好了，插件里 llmBaseUrl/llmModel/llmApiKey 全是空，状态灯一路报「未配置」。
  const { h, api } = await boot(t)
  const set = async (key, value) => {
    const r = await api.handle('set', { key, value })
    assert.equal(r.ok, true, `${key}: ${r.error || ''}`)
  }
  // 先看基线：没填之前必须如实说未配置
  const s0 = await api.handle('mem', { op: 'status' })
  assert.equal(s0.llm.configured, false, '没填接口时如实说未配置')

  await set('long-memory.llmBaseUrl', 'https://relay.example/v1')
  await set('long-memory.llmModel', 'some-cheap-model')
  await set('long-memory.llmApiKey', 'FAKE-KEY-FOR-TEST')
  await new Promise((res) => setTimeout(res, 60))

  const plug = h.kernel.plugins.find((p) => (p.id || p.plugin?.id) === 'long-memory')
  assert.equal(String(plug.cfg.llmBaseUrl), 'https://relay.example/v1', '插件应读到 API 地址')
  assert.equal(String(plug.cfg.llmModel), 'some-cheap-model', '插件应读到模型')
  assert.equal(String(plug.cfg.llmApiKey), 'FAKE-KEY-FOR-TEST', '插件应读到 Key')

  const st = await api.handle('mem', { op: 'status' })
  assert.equal(st.ok, true)
  assert.equal(st.llm.configured, true, '三项都填了，状态灯必须是已配置')
  assert.deepEqual(st.llm.missing, [])
  assert.deepEqual(st.llm.filled, { baseUrl: true, model: true, apiKey: true })
  // 状态灯文案里要能看出三项各自有没有（只回布尔/掩码，不回明文）
  // 状态灯的文案由插件的 llmConfigOf 现算（与 bot.cfg 同源），这里直接用它验证文案口径
  const llmConfigOf = (await import('../plugins/long-memory/index.js')).llmConfigOf
  const info = h.kernel.pluginDefs.find((p) => p.id === 'long-memory').configSchema.statusInfo
  const text = info.text(h.kernel)
  const cfgSeen = llmConfigOf(plug.cfg)
  assert.equal(cfgSeen.baseUrl, 'https://relay.example/v1', 'llmConfigOf 读到地址')
  assert.equal(cfgSeen.model, 'some-cheap-model', 'llmConfigOf 读到模型')
  assert.equal(cfgSeen.apiKey, 'FAKE-KEY-FOR-TEST', 'llmConfigOf 读到 Key')
  assert.match(text, /已配置/)
  assert.match(text, /地址 ✅ 模型 ✅ Key ✅/)
  assert.equal(text.includes('FAKE-KEY-FOR-TEST'), false, '状态文案不许回显 Key')
})
