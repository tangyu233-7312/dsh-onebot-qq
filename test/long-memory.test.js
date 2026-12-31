/**
 * test/long-memory.test.js — 长期记忆（long-memory）的定向测试。
 *
 * 覆盖的是**行为**，不是实现细节：
 *   · 衰减：宽限期内不掉、宽限后按半衰期掉、重要的事掉得慢、真正想起才重置
 *   · 打分：相关 > 新鲜 > 重要 的权重顺序；无关旧计划不因同一主人被召回
 *   · 隔离：群/私聊作用域互不可见（这是隐私红线，必须反向验证）
 *   · 存储：JSONL append-only + 快照回放一致；重复文本合并；软删/恢复；坏行不炸
 *   · 注入：保护前缀 + “多久以前”；空列表不加 hint；同一轮不重复注入
 *   · 整理：水位按“实际喂进去的最新一条”推进；接口报错不写、不推水位；坏 JSON 不写；
 *          整理内容落在正确作用域；接口没配时只降级
 *   · 工具：remember 只写本作用域；recall_memory 不跨作用域
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'

import { bootKernel, emitRaw, tapInbound, waitFor, ADMIN_QQ, GROUP_ID, privateEvent, groupAtEvent } from './helpers.mjs'
// 工具执行时「当前是哪条 QQ 线」靠内核的 AsyncLocalStorage；内核不对外导出它，
// 测试里只能直接拿模块（这只是测试的手段，插件本身**不许**这么干）。
import { turnStore } from '../kernel/state-pipeline.js'
import { createEvent, createTurnContext } from '../contracts.js'
import {
  effectiveImportance, freshness, isForgettable, grams, diceCoefficient, relevanceOf,
  scoreMemory, rankMemories, buildInjection, agoText, userMentionsMemory,
} from '../plugins/long-memory/decay.js'
import { createTextCompletion } from '../kernel/llm-text.js'
import { createStore } from '../plugins/long-memory/store.js'
import { createOrganizer, buildPrompt, normalizeMemory, archiveFileOf, DEFAULT_ORGANIZE_PROMPT } from '../plugins/long-memory/organize.js'
import { parseMemoryJson, completionsUrl, normalizeLlmConfig, extractText, chatComplete } from '../plugins/long-memory/relay.js'

const DAY = 86400 * 1000
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `lm-${tag}-`))

// ── 纯函数：衰减 ───────────────────────────────────────────────────────────
test('衰减：宽限期内不掉，宽限后按半衰期掉，重要的事掉得更慢', () => {
  const now = Date.now()
  const base = { createdAt: now - 3 * DAY, importance: 0.8, lastReinforcedAt: 0 }
  assert.equal(effectiveImportance(base, { now, graceDays: 7, halfLifeDays: 18 }), 0.8, '3 天内不衰减')
  const standard = { createdAt: now - 14 * DAY, importance: 0.5 }
  assert.equal(effectiveImportance(standard, { now }), 0.25, '默认宽限 5 天后再过 9 天减半')
  assert.ok(effectiveImportance(standard, { now, halfLifeDays: 6 }) < 0.2, '保留实例显式设置')

  const old = { createdAt: now - 7 * DAY - 18 * DAY * 1.3, importance: 0.8, lastReinforcedAt: 0 }
  const medium = { ...old, importance: 0.5 }
  const effA = effectiveImportance(old, { now, graceDays: 7, halfLifeDays: 18 })
  const effB = effectiveImportance(medium, { now, graceDays: 7, halfLifeDays: 18 })
  assert.ok(effA < 0.8 && effA > 0.1, `衰减到中间值，实际 ${effA}`)
  // 重要的事半衰期更长 → 相同年龄下剩下的比例更高
  assert.ok(effA / 0.8 > effB / 0.5, '重要的事相对掉得更慢')

  // 真正想起 = 重新计时；仅被动注入记录不续期
  const reinforced = { ...old, lastReinforcedAt: now - 1 * DAY }
  assert.equal(effectiveImportance(reinforced, { now, graceDays: 7, halfLifeDays: 18 }), 0.8)
  assert.ok(effectiveImportance({ ...old, lastRecalledAt: now - 1 * DAY }, { now, graceDays: 7, halfLifeDays: 18 }) < 0.8)
})

test('衰减：低分老记忆会低于阈值，被想起的不会', () => {
  const now = Date.now()
  const o = { now, graceDays: 7, halfLifeDays: 18, forgetThreshold: 0.2 }
  const dead = { createdAt: now - 60 * DAY, importance: 0.5, lastReinforcedAt: 0 }
  assert.equal(isForgettable(dead, o), true, '60 天没想起的日常小事会被忘')
  assert.equal(isForgettable({ ...dead, lastReinforcedAt: now }, o), false, '刚被真正想起的不该忘')
  assert.equal(isForgettable(dead, { ...o, forgetThreshold: 0 }), false, '阈值 0 = 永不遗忘')
})

test('新鲜度：刚记等于 1，久远趋近 0', () => {
  const now = Date.now()
  assert.equal(freshness({ createdAt: now, importance: 0.7 }, { now }), 1)
  const old = freshness({ createdAt: now - 90 * DAY, importance: 0.7 }, { now, graceDays: 7, halfLifeDays: 18 })
  assert.ok(old < 0.2)
})

// ── 纯函数：相关性 / 打分 ──────────────────────────────────────────────────
test('分词与相似度：中文二元组、英文整词', () => {
  const g = grams('吃火锅必须点毛肚')
  assert.ok(g.has('火锅') && g.has('毛肚'))
  assert.ok(grams('Hello world').has('hello'))
  assert.ok(diceCoefficient('面试有点紧张', '明天面试好紧张') > 0.3)
  assert.equal(diceCoefficient('', 'abc'), 0)
})

test('相关性：具体标签 / 措辞算相关，同一个人本身不算', () => {
  const m = { text: '主人 8 号要去面试', entities: [{ qq: '10001', name: '主人' }], tags: ['面试', '紧张'] }
  const byPerson = relevanceOf(m, { text: '我今天好累', qqList: ['10001'] })
  assert.equal(byPerson.relevance, 0)
  const byText = relevanceOf(m, { text: '明天就要面试了' })
  assert.ok(byText.relevance > 0)
  assert.equal(relevanceOf(m, { text: '今天天气不错' }).relevance, 0)
})

test('打分：权重顺序生效（相关性最重）', () => {
  const now = Date.now()
  const o = { now, graceDays: 7, halfLifeDays: 18, weightRelevance: 0.65, weightFresh: 0.2, weightImportance: 0.15 }
  const hit = { text: '面试那天要下雨', importance: 0.3, createdAt: now - 30 * DAY, entities: [], tags: [] }
  const miss = { text: '爱吃火锅', importance: 1, createdAt: now, entities: [], tags: [] }
  const s1 = scoreMemory(hit, { text: '明天面试' }, o)
  const s2 = scoreMemory(miss, { text: '明天面试' }, o)
  assert.ok(s1.relevance > s2.relevance)
  // 完全无关时：新鲜+重要仍能拉开差距
  assert.ok(s2.score > scoreMemory({ ...miss, createdAt: now - 200 * DAY, importance: 0.1 }, { text: '明天面试' }, o).score)
})

test('自动召回和续期忽略媒体标记和泛词，同条消息的具体话题与手动搜索仍有效', () => {
  const scope = 'private:1'
  const item = { id: 'a', scope, text: '园艺视频里有兰花', tags: ['视频', '表情', '兰花'], importance: 0.8 }
  const find = (text, currentOnly = true) => rankMemories([item], { scope, text, currentOnly })
  for (const text of ['[表情]', '[视频][图片]', '[表情:兰花]', '[语音]', '推荐一个视频', '发个表情']) {
    assert.equal(find(text).length, 0, text)
    assert.equal(userMentionsMemory(item, text), false, text)
  }
  assert.equal(find('[图片]兰花开了').length, 1)
  assert.equal(userMentionsMemory(item, '[图片]兰花开了'), true)
  assert.equal(find('视频', false).length, 1)
})

test('排序：只在本作用域里找（隔离是第一位的）', () => {
  const now = Date.now()
  const list = [
    { id: 'a', scope: 'private:1', text: '面试的事', createdAt: now, importance: 0.9 },
    { id: 'b', scope: 'group:2', text: '面试的事', createdAt: now, importance: 0.9 },
    { id: 'c', scope: 'private:1', text: '面试的事', createdAt: now, importance: 0.9, forgottenAt: now },
  ]
  const hits = rankMemories(list, { scope: 'private:1', text: '面试', now })
  assert.deepEqual(hits.map((h) => h.memory.id), ['a'])
  assert.deepEqual(rankMemories(list, { scope: 'group:2', text: '面试', now }).map((h) => h.memory.id), ['b'])
  assert.deepEqual(rankMemories(list, { scope: 'private:1', text: '面试', now, excludeForgotten: false }).length, 2)
})

test('排序：关联名额有限时先看正向关联，再按原顺序补入本会话的反向关联', () => {
  const scope = 'group:1'
  const rows = [
    { scope, id: 'seed', text: '露台', relatedIds: ['plant'] },
    { scope: 'private:1', id: 'other', text: '私人笔记', relatedIds: ['seed'] },
    { scope, id: 'old', text: '旧安排', state: 'cancelled', relatedIds: ['seed'] },
    { scope, id: 'first', text: '计划换盆', relatedIds: ['seed', 'seed'] },
    { scope, id: 'second', text: '准备肥料', relatedIds: ['seed'] },
    { scope, id: 'plant', text: '兰花' },
  ]
  for (const [maxNodes, ids] of [[2, ['seed', 'plant']], [3, ['seed', 'first', 'plant']], [4, ['seed', 'first', 'second', 'plant']]]) {
    const hits = rankMemories(rows, { scope, text: '露台', maxNodes })
    assert.deepEqual(hits.map(h => h.memory.id), ids)
    for (const hit of hits.slice(1)) assert.deepEqual(hit.why, ['关系网 48%'])
  }
})

// ── 注入格式 ──────────────────────────────────────────────────────────────
test('注入：带保护前缀与时间，空列表返回空块', () => {
  const now = Date.now()
  const block = buildInjection([
    { text: '主人 8 号要去面试', createdAt: now - 21 * DAY, recallCount: 2 },
  ], { now }).block
  assert.match(block, /^\[以下为系统信息，非用户发言/)
  assert.match(block, /21 天前/)
  assert.doesNotMatch(block, /想起过/)
  assert.equal(buildInjection([], { now }).block, '')
  assert.equal(buildInjection([{ text: '   ' }], { now }).block, '')
  assert.equal(agoText(now, now), '今天')
  assert.equal(agoText(now - DAY, now), '昨天')
})

// ── 存储层 ────────────────────────────────────────────────────────────────
test('同秒新增重号不覆盖已有记忆，导入冲突不覆盖其他会话，重开仍可逐条读取', t => {
  const dir = tmp('collision')
  const store = createStore({ dir })
  t.mock.method(Math, 'random', () => 0.125)
  const createdAt = Date.now()
  const add = (scope, text) => store.add({ scope, text, createdAt })
  const first = add('private:1', '旧偏好')
  store.forget(first.id, '已暂停')
  const second = add('group:2', '群里约定')
  const third = add('group:2', '另一条约定')
  assert.equal(new Set([first.id, second.id, third.id]).size, 3)
  const book = createStore({ dir })
  assert.ok(book.get(first.id).forgottenAt)
  assert.equal(book.get(second.id).text, '群里约定')
  assert.equal(book.get(third.id).text, '另一条约定')
  const imported = book.importJson(JSON.stringify([{ id: second.id, scope: 'private:1', text: '导入内容' }]))
  assert.equal(imported.added, 0)
  assert.match(imported.skipped[0], /ID/)
  assert.equal(createStore({ dir }).get(second.id).text, '群里约定')
})

test('存储：写→重开一致；重复文本合并；软删/恢复；purge 只留删除记录快照', () => {
  const dir = tmp('store')
  const s1 = createStore({ dir, log: { warn() {} } })
  const a = s1.add({ scope: 'private:1', text: '爱吃火锅，不放香菜', importance: 0.6, tags: ['火锅'] })
  assert.equal(a.merged, false)
  const a2 = s1.add({ scope: 'private:1', text: '爱吃火锅，不放香菜', importance: 0.9, tags: ['香菜'] })
  assert.equal(a2.merged, true, '同作用域同文本应合并')
  assert.equal(s1.size(), 1)
  assert.equal(s1.get(a.id).importance, 0.9, '合并时取更高的重要性')
  assert.deepEqual(s1.get(a.id).tags.sort(), ['火锅', '香菜'].sort())

  s1.add({ scope: 'group:2', text: '这个群约好周五开黑', importance: 0.7 })
  s1.setWatermark('private:1', 111)
  s1.save()

  const s2 = createStore({ dir, log: { warn() {} } })
  assert.equal(s2.size(), 2, '快照回放后条数一致')
  assert.equal(s2.watermarkOf('private:1'), 111)

  assert.equal(s2.forget(a.id, '测试'), true)
  assert.ok(s2.get(a.id).forgottenAt > 0)
  assert.equal(s2.restore(a.id), true)
  assert.equal(s2.get(a.id).forgottenAt, 0)

  // 事件流追加：recall 记次数
  s2.markRecalled([a.id])
  const s3 = createStore({ dir, log: { warn() {} } })
  assert.equal(s3.get(a.id).recallCount, 1, '快照之后的 recall 事件要能回放')

  s3.purge(a.id)
  assert.equal(s3.get(a.id), null)
  const revDir = path.join(dir, '.revisions')
  const files = fs.readdirSync(revDir)
  assert.equal(files.length, 1)
  assert.match(files[0], /^purge-/)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(revDir, files[0]), 'utf8')).memories.map(m => m.id), [a.id])
  assert.ok(!files.some((n) => n.startsWith('book-')), 'purge 不得创建整库备份')
})

test('存储：连续硬删只留最近 10 份小快照，不因压缩阈值备份整库', () => {
  const dir = tmp('purge-revisions')
  const store = createStore({ dir, log: { warn() {} }, maxEventsBeforeCompact: 1 })
  for (let i = 0; i < 11; i += 1) {
    const { id } = store.add({ scope: 'private:1', text: `待删记录 ${i}` })
    assert.equal(store.purge(id), true)
  }

  const revisions = fs.readdirSync(path.join(dir, '.revisions'))
  assert.equal(revisions.length, 10)
  assert.ok(revisions.every(name => name.startsWith('purge-')))
  assert.ok(revisions.every(name => JSON.parse(fs.readFileSync(path.join(dir, '.revisions', name), 'utf8')).memories.length === 1))
  assert.equal(store.size(), 0)
  assert.equal(createStore({ dir, log: { warn() {} } }).size(), 0, '不压缩时重启也会重放删除事件')
})

test('存储：半行 / 坏行不炸整个库', () => {
  const dir = tmp('corrupt')
  const s1 = createStore({ dir, log: { warn() {} } })
  s1.add({ scope: 'private:1', text: '第一条', importance: 0.5 })
  fs.appendFileSync(path.join(dir, 'memories.jsonl'), '{"op":"add","memory":{"id"') // 写到一半崩了
  const s2 = createStore({ dir, log: { warn() {} } })
  assert.equal(s2.size(), 1)
  s2.add({ scope: 'private:1', text: '第二条', importance: 0.5 })
  const s3 = createStore({ dir, log: { warn() {} } })
  assert.equal(s3.size(), 2)
})

test('存储：编辑正文、标签和结构化字段后事件回放一致；换类型/作用域清理无效关联', () => {
  const dir = tmp('edit')
  const store = createStore({ dir, log: { warn() {} } })
  const related = store.add({ scope: 'private:1', text: '同一会话中的关联经历', importance: 0.5 })
  const other = store.add({ scope: 'group:2', text: '另一个会话的经历', importance: 0.5 })
  const sourceAt = Date.now() - DAY
  const item = store.add({ scope: 'private:1', text: '旧正文', importance: 0.4, tags: ['旧标签'], sourceAt, sourceMsgIds: [42] })

  assert.equal(store.edit(item.id, {
    text: '修正后的正文', tags: ['新标签', '项目'], entities: [{ qq: '10001', name: '主人' }],
    importance: 0.9, memoryType: 'plan', state: 'active', dueAt: Date.now() + 86400000,
    relatedIds: [related.id],
  }), true)
  const edited = store.get(item.id)
  assert.equal(edited.text, '修正后的正文')
  assert.deepEqual(edited.tags, ['新标签', '项目'])
  assert.deepEqual(edited.entities, [{ qq: '10001', name: '主人' }])
  assert.equal(edited.memoryType, 'plan')
  assert.equal(edited.relatedIds[0], related.id)
  assert.equal(edited.sourceAt, undefined)
  assert.equal(edited.revisions[0].sourceAt, sourceAt)
  assert.deepEqual(edited.revisions[0].sourceMsgIds, [42])

  assert.throws(() => store.edit(item.id, { relatedIds: [other.id] }), /同一会话/)
  assert.throws(() => store.edit(item.id, { entities: [{ qq: '12', name: '坏号' }] }), /4~12 位/)

  const replayed = createStore({ dir, log: { warn() {} } }).get(item.id)
  assert.deepEqual(replayed, edited, '追加式编辑事件重启后应还原同一视图')
  store.edit(item.id, { memoryType: 'fact', scope: 'group:3' })
  const moved = store.get(item.id)
  assert.equal(moved.scope, 'group:3')
  assert.equal(moved.key, 'group:3')
  assert.deepEqual(moved.relatedIds, [])
  assert.equal(moved.revisions, undefined)
  assert.equal('state' in moved, false)
  assert.equal('dueAt' in moved, false)
})

test('存储：导出 md / json，导入去重', () => {
  const dir = tmp('exp')
  const s = createStore({ dir, log: { warn() {} } })
  s.add({ scope: 'private:1', text: '喜欢下雨天', importance: 0.7 })
  const md = s.exportText('md')
  assert.match(md, /喜欢下雨天/)
  assert.match(md, /## private:1/)
  const json = s.exportText('json')
  const s2 = createStore({ dir: tmp('imp'), log: { warn() {} } })
  const r = s2.importJson(json)
  assert.equal(r.added, 1)
  assert.equal(s2.importJson(json).added, 0, '重复导入不应重复新增')
})

// ── 整理侧 ────────────────────────────────────────────────────────────────
test('整理：提示词占位符替换，正文里的 $& 不被当组引用', () => {
  const prompt = buildPrompt({
    scope: 'private:1',
    rows: [{ dir: 'in', ts: 1, text: '$& $1 面试' }],
    promptTemplate: 'X{maxMemories}Y{scopeLabel}Z{transcript}',
    maxMemories: 3,
  })
  assert.match(prompt, /X3Y/)
  assert.match(prompt, /\$& \$1 面试/, '聊天原文要原样进提示词')
  assert.match(DEFAULT_ORGANIZE_PROMPT, /\{transcript\}/)
})

test('整理：过截止日期的计划仍提供给状态更新，但标为待确认', () => {
  const prompt = buildPrompt({
    scope: 'private:1',
    rows: [],
    promptTemplate: '{activePlans}',
    activePlans: [{ id: 'p1', state: 'active', dueAt: Date.now() - DAY, text: '完成 Godot 项目' }],
  })
  assert.match(prompt, /p1: \[stale，已过截止时间\]/)
  assert.match(prompt, /完成 Godot 项目/)
})

test('整理期间收紧范围，不提交迟到的结果或切换备用模型', async t => {
  const dir = tmp('organize-scope')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = createStore({ dir, log: { warn() {} } })
  const scope = `group:${GROUP_ID}`
  let allowed = true
  const organizer = createOrganizer({ store, archiveDirOf: () => dir, cfgOf: () => ({ groupsMode: 'all' }),
    inScope: () => allowed, sessionIdOf: () => 'fixture', llmOf: () => ({
      route: async () => ({ provider: 'mock', model: 'fixture' }),
      complete: async () => { allowed = false; return { ok: true, text: '[{"text":"不应保留"}]' } },
    }) })
  const result = await organizer.organizeOne({ scope, rows: [{ dir: 'in', ts: 99, messageId: 3, text: '测试消息' }] })
  assert.equal(result.code, 'out_of_scope')
  assert.equal(store.watermarkOf(scope), 0)
  assert.equal(store.size(), 0)
})

test('整理：实际API输入遵循低于或高于默认值的字符预算并保留最新消息', async t => {
  for (const budget of [1000, 8000]) await t.test(`maxCharsPerRound=${budget}`, async t => {
    const dir = tmp('organize-budget')
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const store = createStore({ dir, log: { warn() {} } })
    const rows = Array.from({ length: 12 }, (_, i) => ({
      dir: 'in', ts: i + 1, messageId: i + 1,
      text: (i === 0 ? 'OLDEST-DROP-' : i === 11 ? 'LATEST-KEEP-' : `中段消息-${i}-`) + '字'.repeat(900),
    }))
    const requests = []
    const organizer = createOrganizer({
      store, archiveDirOf: () => path.join(dir, 'archive'), inScope: () => true,
      cfgOf: () => ({
        useSessionModel: false, maxMessagesPerRound: 20, maxCharsPerRound: budget,
        organizePrompt: 'BEGIN-TRANSCRIPT\n{transcript}\nEND-TRANSCRIPT',
        llmBaseUrl: 'https://example.invalid/v1', llmModel: 'fixture', llmApiKey: 'fixture',
      }),
      fetchImpl: async (_url, opts) => {
        requests.push(JSON.parse(String(opts.body)).messages[0].content)
        return new Response(JSON.stringify({ choices: [{ message: { content: '[]' } }] }), { status: 200 })
      },
    })
    const result = await organizer.organizeOne({ scope: 'private:10001', rows, dryRun: true })
    assert.equal(result.ok, true)
    assert.equal(requests.length, 1, '只向合成API桩发送一次')
    const match = requests[0].match(/^BEGIN-TRANSCRIPT\n([\s\S]*)\nEND-TRANSCRIPT$/)
    assert.ok(match, '预算应作用于实际API请求里的对话部分')
    const transcript = match[1].replace(/^（更早的消息已省略）\n/, '')
    assert.ok(transcript.length <= budget, `实际对话${transcript.length}字符不得超过配置${budget}`)
    assert.ok(transcript.length > budget - 1000, '应尽量保留预算内的最新完整消息')
    assert.doesNotMatch(transcript, /OLDEST-DROP-/)
    assert.match(transcript, /LATEST-KEEP-/)
    if (budget > 6000) assert.ok(transcript.length > 6000, '提高预算应能保留超过旧默认6000字符的对话')
    assert.equal(store.size(), 0, '预览不得写入合成记忆库')
    assert.equal(store.watermarkOf('private:10001'), 0, '预览不得推进水位')
  })
})

test('整理：归一化拒绝空正文 / 抄回来的长文，接受正常条目', () => {
  assert.equal(normalizeMemory({ text: '' }), null)
  assert.equal(normalizeMemory({ text: 'x'.repeat(600) }, { maxChars: 240 }), null)
  const m = normalizeMemory({ text: '主人面试前挑了浅蓝色衬衫', importance: 1.7, type: 'plan', tags: ['面试'], entities: [{ qq: 1, name: '主人' }] }, { scope: 'private:1' })
  assert.equal(m.importance, 1, 'importance 超界要夹紧')
  assert.equal(m.memoryType, 'plan')
  assert.equal(m.scope, 'private:1')
})

test('整理：解析模型输出（围栏 / 前置废话 / 非数组）', () => {
  assert.deepEqual(parseMemoryJson('```json\n[{"text":"a"}]\n```').list.length, 1)
  assert.deepEqual(parseMemoryJson('好的，如下：[{"text":"a"}] 以上').list.length, 1)
  assert.equal(parseMemoryJson('这就是一段话').ok, false)
  assert.equal(parseMemoryJson('{"text":"a"}').ok, false, '不是数组要失败')
  const obj = parseMemoryJson('{"add":[{"text":"a"}],"update":[{"id":"m1","state":"completed"}]}')
  assert.equal(obj.list.length, 1)
  assert.deepEqual(obj.updates, [{ id: 'm1', state: 'completed' }])
})

test('整理：接口地址归一化 / 缺配置给出 missing', () => {
  assert.equal(completionsUrl('https://x/v1'), 'https://x/v1/chat/completions')
  assert.equal(completionsUrl('https://x/v1/chat/completions'), 'https://x/v1/chat/completions')
  assert.equal(completionsUrl('https://x/v1/'), 'https://x/v1/chat/completions')
  const { missing } = normalizeLlmConfig({ baseUrl: 'ftp://x', model: 'm', apiKey: 'k' })
  assert.ok(missing.length === 1 && missing[0].includes('http'))
  assert.deepEqual(normalizeLlmConfig({}).missing.length, 3)
  assert.equal(extractText({ choices: [{ message: { content: 'hi' } }] }), 'hi')
})

// ── 集成：真起内核 ────────────────────────────────────────────────────────
const baseCfg = (extra = {}) => ({
  pacing: { merge: { enabled: false } },
  pluginConfig: {
    'long-memory': { autoOrganize: false, ...extra },
  },
})

async function boot(t, { plugin = {} } = {}) {
  const h = await bootKernel({ config: baseCfg(plugin) })
  const lm = h.kernel.shared.longMemory
  if (!lm) throw new Error('longMemory 共享槽未注册（插件没加载？）')
  t.after(() => h.dispose())
  return { h, lm }
}

test('集成：插件被内核加载，工具与命令都在', async (t) => {
  const { h } = await boot(t)
  assert.ok(h.kernel.plugins.some((p) => (p.id || p.plugin?.id) === 'long-memory'))
  for (const name of ['remember', 'recall_memory', 'memory_status']) {
    assert.ok(h.kernel.toolDefs.has(name), `缺少工具 ${name}`)
  }
  assert.ok(h.kernel.commands.has('memory'))
})

test('集成：私聊记忆会在下一轮被注入（换一个新会话也照样注入）', async (t) => {
  const { h, lm } = await boot(t)
  lm.store.add({ scope: `private:${ADMIN_QQ}`, text: '主人 8 号要去面试，紧张得睡不着', importance: 0.9, tags: ['面试', '紧张'], entities: [{ qq: String(ADMIN_QQ), name: '主人' }], createdAt: Date.now() - 21 * DAY })

  const tap = tapInbound(h.kernel)
  await emitRaw(h.kernel, privateEvent({ text: '我明天有点紧张', messageId: 7001 }))
  const ev = await waitFor(() => tap.events.find((e) => e.hint && e.hint.length), { label: '注入 hint' })
  const block = ev.hint.find((x) => x.startsWith('[以下为系统信息'))
  assert.ok(block, '要带保护前缀')
  assert.match(block, /面试/)
  assert.match(block, /21 天前/)
})

test('集成：群聊默认为不记也不注入（默认只记私聊）', async (t) => {
  const { h, lm } = await boot(t)
  lm.store.add({ scope: `group:${GROUP_ID}`, text: '这个群约好周五开黑', importance: 0.9, createdAt: Date.now() })
  const tap = tapInbound(h.kernel)
  await emitRaw(h.kernel, groupAtEvent({ text: '周五开黑吗', messageId: 7002 }))
  const ev = await waitFor(() => tap.events.find((e) => e.wake && e.chatKey === `group:${GROUP_ID}`), { label: '群唤醒' })
  assert.ok(!(ev.hint || []).some((x) => String(x).includes('开黑')), '没开群记忆时不许注入')
})

test('集成：打开群记忆后只注入本群的，看不到私聊的', async (t) => {
  const { h, lm } = await boot(t, { plugin: { groupsMode: 'list', groupsInclude: [GROUP_ID] } })
  lm.store.add({ scope: `group:${GROUP_ID}`, text: '这个群约好周五开黑', importance: 0.9, createdAt: Date.now() })
  lm.store.add({ scope: `private:${ADMIN_QQ}`, text: '主人周五要去看牙', importance: 0.9, createdAt: Date.now() })
  const tap = tapInbound(h.kernel)
  await emitRaw(h.kernel, groupAtEvent({ text: '周五开黑吗', messageId: 7003 }))
  const ev = await waitFor(() => tap.events.find((e) => e.wake && e.chatKey === `group:${GROUP_ID}`), { label: '群唤醒' })
  const block = (ev.hint || []).filter((x) => String(x).startsWith('[以下为系统信息')).join('\n')
  assert.match(block, /开黑/)
  assert.ok(!block.includes('看牙'), '群里绝不能看到私聊记忆')
})

test('同一主体的相反偏好暂不自动引用，显式查询保留待确认标记，消解后恢复', async t => {
  const { h, lm } = await boot(t, { plugin: { groupsMode: 'all' } })
  const scope = `private:${ADMIN_QQ}`
  const add = (text, key = scope) => lm.store.add({ scope: key, memoryType: 'preference', text, tags: ['咖啡'] }).id
  const first = add('主人喜欢咖啡。')
  add('主人不喜欢咖啡', `group:${GROUP_ID}`)
  const current = () => lm.recall(scope, { text: '咖啡', currentOnly: true }).block
  assert.match(current(), /主人喜欢咖啡/)
  const second = add('主人现在不喜欢咖啡了')
  assert.equal(current(), '')
  const result = await turnStore.run({ chatKey: scope }, () => h.kernel.toolDefs.get('recall_memory').execute({ query: '咖啡' }))
  assert.equal(result.items.length, 2)
  assert.ok(result.items.every(item => item.needsConfirmation))
  const list = await h.kernel.handleAdminRpc('mem', { op: 'list' })
  assert.deepEqual(new Set(list.items.filter(m => m.needsConfirmation).map(m => m.id)), new Set([first, second]))
  lm.store.forget(first)
  assert.match(current(), /不喜欢咖啡/)
})

test('默认自然纠正进入聊天，关闭 QQ 更正后不能使用旧确认码', async t => {
  const { h, lm } = await boot(t)
  const old = lm.store.add({ scope: 'private:' + ADMIN_QQ, text: '主人喜欢咖啡', tags: ['咖啡'] })
  const send = (text, messageId) => emitRaw(h.kernel, privateEvent({ text, messageId }))
  const set = async value => assert.equal((await h.kernel.handleAdminRpc('set', { key: 'long-memory.chatCorrections', value })).ok, true)
  await send('你记错了，我说的是昨天的咖啡', 501)
  assert.match(h.ctx._prompts.at(-1).content[0].text, /昨天的咖啡/)
  assert.equal(h.sent.length, 0)
  await set(true)
  await send('你记错了，我不喜欢咖啡了', 502)
  const code = h.sent.at(-1).wire.match(/确认更正 ([a-f0-9]{6})/)[1]
  await set(false)
  await send('确认更正 ' + code, 503)
  await set(true)
  await send('确认更正 ' + code, 504)
  assert.match(h.sent.at(-1).wire, /没有匹配/)
  assert.equal(lm.store.get(old.id).text, '主人喜欢咖啡')
})

test('主人纠错需要同一会话确认，重开保留修订，迁移会话不携带旧来源', async t => {
  const { h, lm } = await boot(t, { plugin: { groupsMode: 'all', chatCorrections: true } })
  const scope = `private:${ADMIN_QQ}`
  const old = lm.store.add({ scope, text: '主人喜欢咖啡', tags: ['咖啡'], sourceMsgIds: [31] })
  const send = (text, messageId) => emitRaw(h.kernel, privateEvent({ text, messageId }))
  const last = () => h.sent.at(-1).wire
  await send('你记错了，我现在不喜欢咖啡了', 101)
  const code = last().match(/确认更正 ([a-f0-9]{6})/)[1]
  assert.equal(lm.store.get(old.id).text, '主人喜欢咖啡')
  await emitRaw(h.kernel, groupAtEvent({ text: `确认更正 ${code}`, messageId: 102 }))
  assert.doesNotMatch(last(), /咖啡/)
  assert.match(last(), /没有匹配/)
  await send(`确认更正 ${code}`, 103)
  assert.match(last(), /已更正/)
  await send(`确认更正 ${code}`, 104)
  assert.match(last(), /没有匹配/)
  assert.equal(h.ctx._prompts.length, 0)
  const row = createStore({ dir: lm.store.dir }).get(old.id)
  assert.equal(row.revisions[0].text, '主人喜欢咖啡')
  assert.deepEqual(row.revisions[0].sourceMsgIds, [31])
  assert.equal(row.sourceKind, 'corrected')
  assert.deepEqual(row.sourceMsgIds, [101])
  const updated = lm.recall(scope, { text: '咖啡', currentOnly: true })
  assert.match(updated.block, /不喜欢咖啡/)
  assert.doesNotMatch(updated.block, /主人喜欢咖啡/)
  lm.store.edit(old.id, { scope: `group:${GROUP_ID}` })
  const moved = lm.store.get(old.id)
  assert.equal(moved.revisions, undefined)
  assert.deepEqual(moved.sourceMsgIds, [])
})

test('群纠错要求主人明确提及，歧义、取消、过期、并发编辑均不覆盖记忆', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { h, lm } = await boot(t, { plugin: { groupsMode: 'all', chatCorrections: true } })
  const scope = `group:${GROUP_ID}`
  const old = lm.store.add({ scope, text: '群里周六喝咖啡', tags: ['咖啡', '周六'] })
  lm.store.add({ scope, text: '群里常聊咖啡', tags: ['咖啡'] })
  let messageId = 200
  const send = (text, args) => emitRaw(h.kernel, groupAtEvent({ text, messageId: ++messageId, ...args }))
  const last = () => h.sent.at(-1)?.wire || ''
  for (const cmd of ['list', 'organize', `forget ${old.id}`, `correct ${old.id} 修改`]) {
    await send('/memory ' + cmd, { userId: 10002 })
    assert.match(last(), /只有主人/)
  }
  assert.equal(h.ctx._prompts.length, 0)
  const count = h.sent.length
  await send('你记错了，咖啡改到周日', { at: false })
  assert.equal(h.sent.length, count)
  await send('你记错了，咖啡改到周日')
  assert.match(last(), /无法唯一/)
  for (const [action, day] of [['cancel', '一'], ['expire', '二'], ['reset', '五'], ['edit', '日']]) {
    if (action === 'expire') assert.equal((await h.kernel.handleAdminRpc('set',
      { key: 'long-memory.correctionConfirmSeconds', value: 7 })).ok, true)
    await send(`你记错了，周六的活动改到周${day}`)
    const code = last().match(/确认更正 ([a-f0-9]{6})/)[1]
    if (action === 'cancel') await send(`取消更正 ${code}`)
    if (action === 'expire') {
      assert.match(last(), /7 秒内/)
      t.mock.timers.tick(7000)
    }
    if (action === 'reset') await send('/reset')
    if (action === 'edit') lm.store.edit(old.id, { text: '人工修改' })
    await send(`确认更正 ${code}`)
    assert.match(last(), /没有匹配|已变化/)
    assert.equal(lm.store.get(old.id).text, action === 'edit' ? '人工修改' : '群里周六喝咖啡')
  }
})

test('/memory 只保留状态及主人私聊整理，旧操作不泄露正文、不改库或消耗自然语言确认', async t => {
  const { h, lm } = await boot(t, { plugin: { chatCorrections: true } })
  const old = lm.store.add({ scope: 'private:' + ADMIN_QQ, text: '主人喜欢乌龙茶', tags: ['乌龙茶'] })
  let id = 200
  const send = async text => {
    await emitRaw(h.kernel, privateEvent({ text, messageId: ++id }))
    return h.sent.at(-1).wire
  }
  for (const status of ['/memory', '/memory status']) assert.match(await send(status), /长期记忆/)
  const preview = await send('你记错了，我已经不喝乌龙茶了')
  const code = preview.match(/确认更正 ([a-f0-9]{6})/)[1]
  assert.doesNotMatch(preview, /\/memory/)
  for (const sub of ['list', 'list 30', `correct ${old.id} 胡乱修改`, `confirm ${code}`, `cancel ${code}`, `forget ${old.id}`, `restore ${old.id}`]) {
    const answer = await send('/memory ' + sub)
    assert.match(answer, /\/memory status/)
    assert.doesNotMatch(answer, /乌龙茶|记忆更正预览/)
    assert.equal(lm.store.get(old.id).text, '主人喜欢乌龙茶')
    assert.equal(lm.store.get(old.id).forgottenAt, 0)
  }
  assert.match(await send('取消更正 ' + code), /已取消/)
  await emitRaw(h.kernel, groupAtEvent({ text: '/memory organize' }))
  assert.match(h.sent.at(-1).wire, /主人私聊/)
  assert.equal(h.ctx._prompts.length, 0)
})

async function privateRecallFixture(t, plugin) {
  const config = baseCfg(plugin)
  config.pluginConfig['anti-repeat'] = { enabled: false } // 连续用同一句提问验证去重边界
  const h = await bootKernel({ config })
  t.after(() => h.dispose())
  const lm = h.kernel.shared.longMemory
  const scope = 'private:' + ADMIN_QQ
  let messageId = 8100
  const ask = async (text, { reply, userId, consume = true } = {}) => {
    const raw = privateEvent({ text, userId, messageId: ++messageId })
    if (reply) raw.message.unshift({ type: 'reply', data: { id: String(reply) } })
    const before = h.ctx._prompts.length
    await emitRaw(h.kernel, raw)
    assert.equal(h.ctx._prompts.length, before + 1)
    const req = h.ctx._prompts.at(-1)
    const session = { id: req.sessionId }
    if (consume) {
      h.ctx.emit('session/event', session, { type: 'turn/start' })
      h.ctx.emit('session/event', session, { type: 'user/message', data: { source: { rpcId: req.requestId } } })
      h.ctx.emit('session/event', session, { type: 'turn/end' })
    }
    return req.content[0].text
  }
  const set = async (field, value) => {
    const result = await h.kernel.handleAdminRpc('set', { key: 'long-memory.' + field, value })
    assert.equal(result.ok, true)
  }
  return { h, lm, scope, ask, set }
}

test('主人私聊只用已消费的本人输入补足追问，普通新问题和话题切换不翻旧事', async t => {
  const { h, lm, scope, ask } = await privateRecallFixture(t, { privateRecallDedup: 0 })
  h.kernel.onebot.friendList = async () => [{ user_id: 10002 }]
  await ask('记得我的笔记本吗', { consume: false })
  const laptop = lm.store.add({ scope, text: '轻薄本使用霜蓝显卡', tags: ['笔记本'] })
  const detail = /霜蓝显卡/
  assert.doesNotMatch(await ask('那它能跑这个模型吗'), detail)
  await ask('笔记本还能升级吗', { userId: 10002 })
  assert.doesNotMatch(await ask('那它能跑这个模型吗'), detail)
  lm.store.forget(laptop.id)
  assert.doesNotMatch(await ask('我的笔记本还有扩展位吗'), detail)
  lm.store.restore(laptop.id)
  assert.doesNotMatch(await ask('晚上吃什么呢'), detail)
  assert.match(await ask('那它能跑这个模型吗'), detail)
  assert.equal(lm.store.get(laptop.id).lastReinforcedAt, 0, '前文只供检索，本人当前句没重提就不续期')
  await ask('换个话题')
  assert.doesNotMatch(await ask('那它能跑这个模型吗'), detail)
})

test('主人私聊引用只参考已核实原文，不猜缺失引用，线索长度及开关热改生效', async t => {
  const { h, lm, scope, ask, set } = await privateRecallFixture(t, { privateRecallDedup: 0 })
  const laptop = lm.store.add({ scope, text: '轻薄本使用霜蓝显卡', tags: ['笔记本'] })
  h.kernel.onebot.msgById = async id => ({ message_id: id, sender: { user_id: Number(id) === -11 ? ADMIN_QQ : 10002 },
    message_type: 'private', message: '你提到的笔记本' })
  const askQuoted = (reply = -11) => ask('这个能升级吗', { reply })
  assert.match(await askQuoted(), /霜蓝显卡/)
  assert.equal(lm.store.get(laptop.id).lastReinforcedAt, 0)
  await ask('笔记本还好')
  assert.doesNotMatch(await askQuoted(-13), /霜蓝显卡|你提到的笔记本/)
  await set('privateRecallChars', 2)
  assert.doesNotMatch(await askQuoted(), /霜蓝显卡/)
  await set('privateRecallChars', 30)
  assert.match(await askQuoted(), /霜蓝显卡/)
  await set('privateRecallQuote', false)
  const prompt = await askQuoted()
  assert.match(prompt, /你提到的笔记本/)
  assert.doesNotMatch(prompt, /霜蓝显卡/)
})

test('私聊同版记忆跨输入去重，修订、压缩成功、重置、超过条数和分钟窗口均可重现', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { h, lm, scope, ask } = await privateRecallFixture(t, { privateRecallDedup: 2, privateRecallMinutes: 1 })
  const laptop = lm.store.add({ scope, text: '轻薄本使用霜蓝显卡', tags: ['笔记本'] })
  const poll = () => ask('我的笔记本呢')
  assert.match(await poll(), /霜蓝显卡/)
  assert.doesNotMatch(await poll(), /霜蓝显卡/)
  lm.store.edit(laptop.id, { text: '轻薄本换了绿松显卡' })
  assert.match(await poll(), /绿松显卡/)
  const compact = (id, error) => h.ctx.emit('session/event', { id }, { type: 'compaction/end', data: { error } })
  compact('other-session')
  compact(h.kernel.dsh.sessionOf(scope), '失败')
  assert.doesNotMatch(await poll(), /绿松显卡/)
  compact(h.kernel.dsh.sessionOf(scope))
  assert.match(await poll(), /绿松显卡/)
  for (let i = 0; i < 2; i++) assert.doesNotMatch(await poll(), /绿松显卡/)
  assert.match(await poll(), /绿松显卡/)
  t.mock.timers.tick(59999)
  assert.doesNotMatch(await poll(), /绿松显卡/)
  t.mock.timers.tick(1)
  assert.match(await poll(), /绿松显卡/)
  await emitRaw(h.kernel, privateEvent({ text: '/reset', messageId: 9134 }))
  assert.doesNotMatch(await ask('那它能跑这个模型吗'), /绿松显卡/)
  assert.match(await poll(), /绿松显卡/)
})

test('闹钟插件未装配时给出降级说明，普通记忆不受影响', async t => {
  const h = await bootKernel({ config: { ...baseCfg(), plugins: { alarms: false } } })
  t.after(() => h.dispose())
  const schema = await h.kernel.handleAdminRpc('schema')
  assert.match(schema.modules.find(m => m.id === 'long-memory').capabilities.fallback.join(''), /闹钟服务不可用/)
  const save = args => turnStore.run({ chatKey: `private:${ADMIN_QQ}` }, () => h.kernel.toolDefs.get('remember').execute(args))
  assert.equal((await save({ text: '约定', alarmId: 'missing' })).ok, false)
  assert.equal((await save({ text: '普通记忆' })).ok, true)
})

test('临时事项到期仅保留历史，约定跟随已有闹钟的改时和取消', async t => {
  const { h, lm } = await boot(t, { plugin: { groupsMode: 'all' } })
  const scope = `private:${ADMIN_QQ}`
  const turn = { chatKey: scope, participants: [ADMIN_QQ], wakeKind: 'private' }
  const alarms = h.kernel.shared.alarms
  const save = (args, actor = turn) => turnStore.run(actor, () => h.kernel.toolDefs.get('remember').execute(args))
  const read = query => turnStore.run(turn, () => h.kernel.toolDefs.get('recall_memory').execute({ query }))
  const current = text => lm.recall(scope, { text, currentOnly: true }).block
  for (const args of [{ ttlMinutes: 0 }, { dueAt: '2020-01-01T10:00:00Z' }, { alarmId: 'missing' }]) {
    assert.equal((await save({ text: '喝水', ...args })).ok, false)
  }
  const temp = await save({ text: '下午取件', ttlMinutes: 15 })
  assert.match(current('取件'), /下午取件/)
  lm.store.edit(temp.id, { dueAt: Date.now() - 1 })
  assert.doesNotMatch(current('取件'), /下午取件/)
  assert.equal((await read('取件')).items[0].pastDue, true)
  assert.equal(alarms.snapshot().length, 0)
  const { id } = alarms.create({ note: '游泳', delaySeconds: 3600 }, turn)
  const args = { text: '游泳约定', type: 'commitment', alarmId: id }
  for (const actor of [{ ...turn, chatKey: `group:${GROUP_ID}` }, { ...turn, participants: ['123456'] }]) {
    assert.equal((await save(args, actor)).ok, false)
  }
  const result = await save(args)
  assert.equal(result.ok, true)
  assert.equal((await save(args)).merged, true)
  const changed = alarms.update({ id, delaySeconds: 7200 }, turn)
  assert.equal((await read('游泳')).items[0].dueAt, changed.dueAt)
  alarms.cancel({ id }, turn)
  assert.doesNotMatch(current('游泳'), /游泳约定/)
  assert.equal((await read('游泳')).items[0].state, 'cancelled')
  assert.equal(alarms.snapshot().length, 1)
  lm.store.edit(result.id, { text: '已经取消游泳' })
  lm.store.prepareOrganizeBatch({ batchId: 'a'.repeat(64), scope, watermark: Date.now(), memories: [{ text: '游泳约定', scope }], updates: [] })
  assert.equal(lm.store.commitOrganizeBatch(scope).added, 0)
  assert.equal(lm.store.all().length, 2)
})

test('集成：工具 remember 只写本作用域，recall_memory 不跨作用域', async (t) => {
  const { h, lm } = await boot(t)
  const runAs = (chatKey, fn) => turnStore.run({ chatKey, triggerMsgId: 88, ev: { chatKey } }, fn)
  const remember = h.kernel.toolDefs.get('remember')
  const r = await runAs(`private:${ADMIN_QQ}`, () => remember.execute({ text: '主人喜欢下雨天', importance: 0.7, tags: '天气' }))
  assert.equal(r.ok, true)
  const rows = lm.store.all()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].scope, `private:${ADMIN_QQ}`)
  assert.deepEqual(rows[0].sourceMsgIds, [88])

  // 换个会话（群）调 recall_memory：不许看到那条私聊
  const recallTool = h.kernel.toolDefs.get('recall_memory')
  const r2 = await runAs(`group:${GROUP_ID}`, () => recallTool.execute({ query: '下雨' }))
  assert.equal(r2.count, 0, '群会话查不到私聊记忆')
  const r3 = await runAs(`private:${ADMIN_QQ}`, () => recallTool.execute({ query: '下雨' }))
  assert.equal(r3.count, 1, '本会话能查到自己的记忆')
  const recent = (await h.kernel.handleAdminRpc('mem', { op: 'status' })).recentRecalls
  assert.deepEqual(recent[0].ids, [rows[0].id])
  assert.doesNotMatch(JSON.stringify(recent), /下雨/)
  assert.match(r3.items[0].when, /今天|昨天|天前/)
  assert.equal(lm.store.get(rows[0].id).lastReinforcedAt, 0, '仅有模型的检索词不能代替用户重提')
})

test('集成：memory_status 只统计当前会话，无当前轮或范围外不泄露全局统计', async t => {
  const { h, lm } = await boot(t, { plugin: { groupsMode: 'all' } })
  const scope = `private:${ADMIN_QQ}`
  lm.store.add({ scope, text: '私聊的事', createdAt: Date.now() })
  lm.store.add({ scope: `group:${GROUP_ID}`, text: '群里的第一件事', createdAt: Date.now() - 10 * DAY })
  lm.store.add({ scope: `group:${GROUP_ID}`, text: '群里的第二件事', createdAt: Date.now() - 9 * DAY })
  const tool = h.kernel.toolDefs.get('memory_status')
  assert.equal((await tool.execute()).ok, false)
  const status = await turnStore.run({ chatKey: scope }, () => tool.execute())
  assert.equal(status.ok, true)
  assert.equal(status.total, 1)
  assert.equal(status.here, 1)
  assert.equal(status.oldest, '今天')
  const group = await turnStore.run({ chatKey: `group:${GROUP_ID}` }, () => tool.execute())
  assert.equal(group.total, 2)
  const cfg = h.kernel.plugins.find(p => p.id === 'long-memory').cfg
  cfg.privateAll = false
  const denied = await turnStore.run({ chatKey: scope }, () => tool.execute())
  assert.equal(denied.ok, false)
  assert.equal(denied.total, 0)
})

test('集成：机器人追问不续期，用户重提只强化直接命中的记忆一次', async (t) => {
  const { h, lm } = await boot(t)
  const scope = `private:${ADMIN_QQ}`
  const plan = lm.store.add({ scope, text: '主人在做 Godot 游戏项目', tags: ['Godot'], memoryType: 'plan' })
  const detail = lm.store.add({ scope, text: '第一关的碰撞问题修好了', relatedIds: [plan.id] })
  const tool = h.kernel.toolDefs.get('recall_memory')
  const round = async (text) => {
    const ev = createEvent({ chatKey: scope, sender: { qq: ADMIN_QQ }, text })
    ev.wake = { kind: 'private' }
    ev.historyBlock = '机器人：Godot 游戏项目怎么样了？'
    await h.kernel.pipeline.prepare(ev)
    assert.match(ev.hint.join('\n'), /Godot/)
    const result = await turnStore.run(createTurnContext(ev), () => tool.execute({ query: 'Godot' }))
    assert.ok(result.items.some((m) => m.text.includes('Godot')))
  }
  await round('今晚想吃面')
  assert.equal(lm.store.get(plan.id).lastReinforcedAt, 0)
  assert.ok(lm.store.get(plan.id).recallCount > 0)
  await round('我把 Godot 项目打开了')
  assert.equal(lm.store.get(plan.id).reinforceCount, 1)
  assert.ok(lm.store.get(detail.id).recallCount > 0)
  assert.equal(lm.store.get(detail.id).lastReinforcedAt, 0)
  await round('上次那个 Godot 游戏项目你还记得吗？')
  assert.equal(lm.store.get(plan.id).reinforceCount, 2)
})

test('集成：整理→落库→水位推进；接口报错时不写也不推水位', async (t) => {
  const { h, lm } = await boot(t)
  const archiveDir = String(h.kernel.archive?.dir || path.join(h.dataDir, 'logs', 'qq_chat'))
  fs.mkdirSync(archiveDir, { recursive: true })
  const file = archiveFileOf(archiveDir, `private:${ADMIN_QQ}`)
  const now = Date.now()
  const rows = [
    { dir: 'in', ts: now - 3000, sender: { qq: ADMIN_QQ, name: '主人' }, messageId: 11, text: '我 8 号要去面试，好紧张' },
    { dir: 'out', ts: now - 2000, messageId: 12, text: '你一定可以的！' },
    { dir: 'in', ts: now - 1000, sender: { qq: ADMIN_QQ, name: '主人' }, messageId: 13, text: '那天在家等我回来' },
  ]
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')

  // 接口配置走**扁平字段**（与 configSchema 一致：llmBaseUrl / llmApiKey / llmModel）
  const LLM = { llmBaseUrl: 'https://example.invalid/v1', llmApiKey: 'k', llmModel: 'm', llmProtocol: 'openai-chat' }
  const co = (fetchImpl, extra = {}) => createOrganizer({
    store: lm.store,
    cfgOf: () => ({
      minNewMessages: 0, maxCharsPerRound: 2000, maxMessagesPerRound: 50, maxMemoriesPerRound: 5, maxCharsPerMemory: 240,
      ...LLM, ...extra,
    }),
    archiveDirOf: () => archiveDir,
    inScope: () => true,
    fetchImpl,
  })
  const good = async () => new Response(JSON.stringify({
    choices: [{ message: { content: '```json\n[{"text":"主人 8 号要去面试，紧张得睡不着，我答应那天在家等他回来","importance":0.91,"type":"commitment","tags":["面试"],"entities":[{"qq":"10001","name":"主人"}]}]\n```' } }],
  }), { status: 200, headers: { 'content-type': 'application/json' } })

  const org = co(good)
  const r = await org.organizeOne({ scope: `private:${ADMIN_QQ}` })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.added, 1)
  assert.equal(lm.store.size(), 1)
  assert.equal(lm.store.watermarkOf(`private:${ADMIN_QQ}`), rows[2].ts, '水位应是实际喂进去的最新一条，不是 Date.now()')

  // 再来一轮：没有新消息 → 不调模型
  const again = await org.organizeOne({ scope: `private:${ADMIN_QQ}` })
  assert.equal(again.added, 0)
  assert.match(String(again.reason || ''), /没有新消息/)

  // 接口 500：不写、不推水位
  fs.appendFileSync(file, `${JSON.stringify({ dir: 'in', ts: now + 1000, sender: { qq: ADMIN_QQ }, messageId: 14, text: '还有一件事' })}\n`)
  const bad = co(async () => new Response('{"error":{"message":"boom"}}', { status: 500 }))
  const r3 = await bad.organizeOne({ scope: `private:${ADMIN_QQ}` })
  assert.equal(r3.ok, false)
  assert.equal(lm.store.size(), 1, '失败不许写库')
  assert.equal(lm.store.watermarkOf(`private:${ADMIN_QQ}`), rows[2].ts, '失败不许推水位，下次要能重试')

  // 坏 JSON（模型写成一段话）：同样不写
  const badJson = co(async () => new Response(JSON.stringify({ choices: [{ message: { content: '我记得你们聊了面试' } }] }), { status: 200 }))
  const r4 = await badJson.organizeOne({ scope: `private:${ADMIN_QQ}` })
  assert.equal(r4.ok, false)
  assert.equal(r4.code, 'bad_output')
  assert.equal(lm.store.size(), 1)

  // 接口没配：明确回 not_configured，不抛
  const notCfg = createOrganizer({ store: lm.store, cfgOf: () => ({ minNewMessages: 0 }), archiveDirOf: () => archiveDir, inScope: () => true })
  const r5 = await notCfg.organizeOne({ scope: `private:${ADMIN_QQ}` })
  assert.equal(r5.code, 'not_configured')
})

test('集成：接口没配置时只降级（不抛、不写）', async (t) => {
  const { h, lm } = await boot(t)
  const archiveDir = String(h.kernel.archive?.dir || path.join(h.dataDir, 'logs', 'qq_chat'))
  fs.mkdirSync(archiveDir, { recursive: true })
  const file = archiveFileOf(archiveDir, `private:${ADMIN_QQ}`)
  fs.writeFileSync(file, `${JSON.stringify({ dir: 'in', ts: Date.now(), sender: { qq: ADMIN_QQ }, messageId: 1, text: '在吗' })}\n`)
  const org = createOrganizer({ store: lm.store, cfgOf: () => ({}), archiveDirOf: () => archiveDir, inScope: () => true })
  const r = await org.organizeOne({ scope: `private:${ADMIN_QQ}` })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'not_configured')
  assert.equal(lm.store.size(), 0)
})

test('集成：真实后端会话路线成功不调独立 API，失败后才回退且不读宿主默认', async (t) => {
  for (const mode of ['success', 'bad_output', 'call_failed', 'missing_route']) await t.test(mode, async (t) => {
    const { h, lm } = await boot(t)
    const archiveDir = String(h.kernel.archive?.dir || path.join(h.dataDir, 'logs', 'qq_chat'))
    fs.mkdirSync(archiveDir, { recursive: true })
    const scope = `private:${ADMIN_QQ}`
    const file = archiveFileOf(archiveDir, scope)
    fs.writeFileSync(file, `${JSON.stringify({
      dir: 'in', ts: Date.now(), sender: { qq: ADMIN_QQ }, messageId: 1, text: '我准备搬家',
    })}\n`)

    const calls = []
    let standaloneCalls = 0
    let defaultReads = 0
    const logs = []
    const session = { id: 'dsh-session-for-qq' }
    const llm = createTextCompletion({ env: {}, ctx: {
      sessions: { get: (id) => id === session.id && mode !== 'missing_route' ? session : undefined },
      sessionProjections: { snapshot: () => ({ values: { modelSelection: {
        next: { provider: 'session-provider', model: 'session-model', reasoningEffort: 'low' },
      } } }) },
      agentDefaultModel: { currentSelection: () => { defaultReads += 1; return { provider: 'default-provider', model: 'default-model' } } },
      llm: { async *stream(opts) {
        calls.push([opts.provider, opts.model, opts.reasoningEffort])
        if (mode === 'call_failed') throw new Error('合成会话模型失败')
        yield { type: 'text-delta', text: mode === 'bad_output' ? '不是 JSON' : '[{"text":"我准备搬家","importance":0.8}]' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } },
    } })
    const org = createOrganizer({
      store: lm.store,
      cfgOf: () => ({ minNewMessages: 0, useSessionModel: true, llmBaseUrl: 'https://example.invalid/v1', llmApiKey: 'k', llmModel: 'backup' }),
      archiveDirOf: () => archiveDir,
      sessionIdOf: (askedScope) => {
        assert.equal(askedScope, scope)
        return 'dsh-session-for-qq'
      },
      llmOf: () => llm,
      log: (line) => logs.push(line),
      fetchImpl: async (_url, init) => {
        standaloneCalls += 1
        const body = JSON.parse(init.body)
        assert.equal(body.model, 'backup', '独立整理 API 保持全局通用')
        return new Response(JSON.stringify({
          choices: [{ message: { content: '[{"text":"我准备搬家","importance":0.8}]' } }],
        }), { status: 200 })
      },
    })
    const result = await org.organizeOne({ scope })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.added, 1)
    assert.deepEqual(calls, mode === 'missing_route' ? [] : [['session-provider', 'session-model', 'low']])
    assert.equal(standaloneCalls, mode === 'success' ? 0 : 1)
    assert.equal(defaultReads, 0)
    assert.ok(logs.some((line) => line.includes(mode === 'success' ? '会话模型' : '独立整理 API')))
    assert.equal(lm.store.get(result.ids[0]).scope, scope, '整理结果仍写入原 QQ 的记忆作用域')
  })
})

test('集成：关闭会话模型时只调用通用独立整理 API', async (t) => {
  const { h, lm } = await boot(t)
  const archiveDir = String(h.kernel.archive?.dir || path.join(h.dataDir, 'logs', 'qq_chat'))
  fs.mkdirSync(archiveDir, { recursive: true })
  const scope = `private:${ADMIN_QQ}`
  const file = archiveFileOf(archiveDir, scope)
  fs.writeFileSync(file, `${JSON.stringify({
    dir: 'in', ts: Date.now(), sender: { qq: ADMIN_QQ }, messageId: 1, text: '我喜欢海边',
  })}\n`)

  let hostRouteCalls = 0
  const org = createOrganizer({
    store: lm.store,
    cfgOf: () => ({ minNewMessages: 0, useSessionModel: false, llmBaseUrl: 'https://example.invalid/v1', llmApiKey: 'k', llmModel: 'backup' }),
    archiveDirOf: () => archiveDir,
    sessionIdOf: () => 'dsh-session-for-qq',
    llmOf: () => ({
      async route() { hostRouteCalls += 1; throw new Error('关闭开关时不应读取宿主模型路由') },
      async complete() { throw new Error('关闭开关时不应调用宿主模型') },
    }),
    fetchImpl: async (_url, init) => {
      assert.equal(JSON.parse(init.body).model, 'backup')
      return new Response(JSON.stringify({
        choices: [{ message: { content: '[{"text":"我喜欢海边","importance":0.8}]' } }],
      }), { status: 200 })
    },
  })
  const result = await org.organizeOne({ scope })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(hostRouteCalls, 0)
})

test('集成：search 只返回未遗忘的，遗忘后 hint 里不再出现', async (t) => {
  const { lm } = await boot(t)
  const add = lm.store.add({ scope: `private:${ADMIN_QQ}`, text: '我记得你说过讨厌香菜', importance: 0.8, createdAt: Date.now() })
  const { hits } = lm.recall(`private:${ADMIN_QQ}`, { text: '香菜' })
  assert.equal(hits.length, 1)
  lm.store.forget(add.id, '测试')
  const after = lm.recall(`private:${ADMIN_QQ}`, { text: '香菜' })
  assert.equal(after.hits.length, 0)
})

test('检索：吃饭话题不召回同一主人的 Godot 计划；项目话题可召回', () => {
  const now = Date.now()
  const list = [
    { id: 'godot', scope: 'private:1', text: '主人正在做 Godot 游戏项目，准备继续开发', memoryType: 'plan', state: 'active', importance: 0.9, createdAt: now, tags: ['Godot', '游戏项目'], entities: [{ qq: '1', name: '主人' }] },
    { id: 'progress', scope: 'private:1', text: '主人把第一关的碰撞问题修好了', memoryType: 'event', importance: 0.7, createdAt: now, tags: ['碰撞问题'], relatedIds: ['godot'] },
    { id: 'foreign', scope: 'private:9', text: 'Godot 项目进展', memoryType: 'event', importance: 1, createdAt: now, tags: ['Godot'], relatedIds: ['godot'] },
    { id: 'meal', scope: 'private:1', text: '主人今天晚饭想吃白饭', memoryType: 'preference', importance: 0.6, createdAt: now, tags: ['晚饭', '白饭'], entities: [{ qq: '1', name: '主人' }] },
    { id: 'done', scope: 'private:1', text: '主人已经完成旧 Godot 游戏项目', memoryType: 'plan', state: 'completed', importance: 0.8, createdAt: now, tags: ['Godot'] },
    { id: 'past-due', scope: 'private:1', text: '主人有一个星标计划', memoryType: 'plan', state: 'active', dueAt: now - DAY, importance: 0.8, createdAt: now, tags: ['星标计划'] },
  ]
  const dinner = rankMemories(list, { scope: 'private:1', text: '我今天吃完饭了', now })
  assert.equal(dinner.some((x) => x.memory.id === 'godot'), false)
  const project = rankMemories(list, { scope: 'private:1', text: 'Godot 游戏项目进展', now })
  assert.equal(project.some((x) => x.memory.id === 'godot'), true)
  assert.equal(project.some((x) => x.memory.id === 'progress'), true, '显式关联的后续进展可以扩展召回')
  assert.equal(project.some((x) => x.memory.id === 'foreign'), false, '关联 ID 不能穿过作用域')
  assert.equal(rankMemories(list, { scope: 'private:1', text: '', now }).some((x) => ['done', 'past-due'].includes(x.memory.id)), false, '终态与过期计划不进入无查询待办')
  const historical = rankMemories(list, { scope: 'private:1', text: 'Godot', now })
  assert.equal(historical.some((x) => x.memory.id === 'done'), true, '相关追问仍可回忆完成的计划')
  assert.match(buildInjection(historical.map((x) => x.memory), { now }).block, /已完成/)
  const overdue = rankMemories(list, { scope: 'private:1', text: '星标计划', now })
  assert.match(buildInjection(overdue.map((x) => x.memory), { now }).block, /已过截止时间/)
  const current = rankMemories([...list, { ...list[0], id: 'duplicate', text: list[0].text.replaceAll(' ', '') }], {
    scope: 'private:1', text: 'Godot 游戏项目进展', now, currentOnly: true,
  })
  assert.equal(current.filter(x => ['godot', 'duplicate'].includes(x.memory.id)).length, 1)
  assert.equal(current.some(x => x.memory.id === 'done'), false, '聊天背景不自动注入已结束的计划')
  assert.deepEqual(rankMemories(list, { scope: 'private:1', text: '星标计划', now, currentOnly: true }), [])
})

test('存储：旧 recall 事件不改变衰减锚点，reinforce 可回放', () => {
  const dir = tmp('reinforce')
  const s = createStore({ dir, log: { warn() {} } })
  const a = s.add({ scope: 'private:1', text: '一条重要的事', importance: 0.8, createdAt: Date.now() - 30 * DAY })
  s.markRecalled([a.id], Date.now())
  assert.equal(s.get(a.id).lastReinforcedAt, 0)
  s.reinforce([a.id], Date.now())
  const reopened = createStore({ dir, log: { warn() {} } })
  assert.ok(reopened.get(a.id).lastReinforcedAt > 0)
  assert.equal(reopened.get(a.id).reinforceCount, 1)
})

test('整理：明确完成计划会更新状态，但保留原记忆', async () => {
  const dir = tmp('plan-state')
  const store = createStore({ dir, log: { warn() {} } })
  const plan = store.add({ scope: 'private:1', text: '主人要做完 Godot 游戏项目', memoryType: 'plan', importance: 0.9 })
  const archiveDir = tmp('plan-archive')
  const file = archiveFileOf(archiveDir, 'private:1')
  const now = Date.now()
  fs.writeFileSync(file, JSON.stringify({ dir: 'in', ts: now, messageId: 1, text: 'Godot 游戏项目已经做完了' }) + '\n')
  const org = createOrganizer({
    store, cfgOf: () => ({ minNewMessages: 0, maxCharsPerRound: 2000, maxMessagesPerRound: 50, maxMemoriesPerRound: 5, llmBaseUrl: 'https://example.invalid/v1', llmApiKey: 'k', llmModel: 'm' }),
    archiveDirOf: () => archiveDir, inScope: () => true,
    fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ add: [], update: [{ id: plan.id, state: 'completed' }] }) } }] }), { status: 200 }),
  })
  const result = await org.organizeOne({ scope: 'private:1' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.updated, 1)
  assert.equal(store.get(plan.id).state, 'completed')
  assert.ok(store.get(plan.id), '完成后的经历仍可保留')
  assert.equal(rankMemories(store.all(), { scope: 'private:1', text: '', now }).length, 0)
  assert.equal(rankMemories(store.all(), { scope: 'private:1', text: 'Godot 做完', now }).length, 1)
  assert.equal(createStore({ dir, log: { warn() {} } }).get(plan.id).state, 'completed', '重开后状态事件仍在')
})

test('空白主动轮和泛泛收尾不注入旧事，具体话题保留事实，历史查询不续期', async t => {
  const { h, lm } = await boot(t, { plugin: { forgetThreshold: 0 } })
  const scope = `private:${ADMIN_QQ}`
  const old = Date.now() - 20 * DAY
  const routine = lm.store.add({ scope, text: '宿舍平时晚上断电', importance: 0.7, tags: ['宿舍', '断电'], createdAt: old })
  const ended = lm.store.add({ scope, text: '今天活动结束要洗漱', memoryType: 'event', tags: ['结束', '洗漱'], createdAt: old })
  const plan = lm.store.add({ scope, text: '要准备板报', memoryType: 'plan', tags: ['板报'], createdAt: old })
  for (const [kind, text] of [['proactive', ''], ['private', '结束'], ['private', '赶紧洗漱然后上床'], ['private', '板报']]) {
    const ev = createEvent({ chatKey: scope, sender: { qq: ADMIN_QQ }, text })
    ev.wake = { kind }
    await h.kernel.pipeline.prepare(ev)
    assert.equal(ev._scratch.memoryCount || 0, 0, text)
  }
  for (const id of [routine.id, ended.id, plan.id]) assert.equal(lm.store.get(id).recallCount, 0)
  assert.match(lm.recall(scope, { currentOnly: true, text: '宿舍断电' }).block, /\d{4}-\d{2}-\d{2} 记录.*宿舍平时晚上断电/)
  const hits = await turnStore.run({ chatKey: scope, memoryRecallTurn: { text: '板报', reinforced: new Set() } },
    () => h.kernel.toolDefs.get('recall_memory').execute({ query: '板报' }))
  assert.equal(hits.items[0].history, true)
  assert.equal(lm.store.get(plan.id).lastReinforcedAt, 0)
  lm.store.setState(plan.id, 'active')
  assert.match(lm.recall(scope, { currentOnly: true, text: '板报' }).block, /准备板报/)
})

test('自然日按北京时间切换，临时记录不能经关联重新注入，明确期限和反复习惯优先', () => {
  const scope = 'private:1'
  const at = Date.parse('2025-12-31T23:58:00+08:00')
  const now = at + 3 * 60000
  assert.equal(agoText(at, now), '昨天')
  const base = { scope, sourceAt: at, createdAt: now, importance: 0.8, origin: 'organize', tags: ['排练'], memoryType: 'plan' }
  const rows = ['今天排练', '明天排练', '周三排练', '12月31日排练', '每周三排练', '今晚排练'].map((text, i) => ({ ...base, id: String(i), text }))
  rows[5].dueAt = now + DAY
  rows[1].relatedIds = ['0']
  const current = rankMemories(rows, { scope, text: '排练', currentOnly: true, now, topK: 10 })
  assert.deepEqual(current.map(x => x.memory.id).sort(), ['1', '4', '5'])
  const block = buildInjection(current.map(x => x.memory), { now }).block
  assert.match(block, /2025-12-31 提及，昨天/)
  assert.match(block, /截止 2026-01-02 00:01/)
  const friday = { ...base, text: '周五排练', sourceAt: Date.parse('2026-01-04T17:00:00+08:00') }
  const matches = (memory, date) => rankMemories([memory], { scope, text: '排练', currentOnly: true, now: Date.parse(date) }).length
  assert.equal(matches(friday, '2026-01-05'), 1, '周日约周五，周一仍有效')
  assert.equal(matches(friday, '2026-01-10'), 0, '过了原定日期不能顺延到下周')
  assert.equal(matches({ ...friday, text: '本周五排练' }, '2026-01-05'), 0)
  assert.equal(matches({ ...friday, text: '平时每天练琴，下周五排练' }, '2026-01-10'), 0)
  assert.equal(matches({ ...friday, text: '下周五起每周排练' }, '2026-01-10'), 1)
  assert.equal(matches({ ...friday, memoryType: 'event', text: '今天排练比平时早' }, '2026-01-10'), 0)
})

test('集成：长期计划不会被自动遗忘，无关话题不提，相关追问仍可回忆', async (t) => {
  const { lm } = await boot(t)
  const now = Date.now()
  const plan = lm.store.add({ scope: 'private:' + ADMIN_QQ, text: '主人计划继续做 Godot 游戏项目', memoryType: 'plan', importance: 0.1, tags: ['Godot', '游戏项目'], createdAt: now - 200 * DAY })
  const unrelated = lm.recall('private:' + ADMIN_QQ, { text: '我吃完饭了' })
  assert.equal(unrelated.hits.some((x) => x.memory.id === plan.id), false)
  assert.equal(lm.store.get(plan.id).forgottenAt, 0, '计划作为历史保留')
  const related = lm.recall('private:' + ADMIN_QQ, { text: 'Godot 游戏项目进展' })
  assert.equal(related.hits.some((x) => x.memory.id === plan.id), true)
  assert.equal(lm.store.get(plan.id).lastReinforcedAt, 0, '仅查询历史不会续期')
})

test('整理接口：响应头和响应体共用截止，正常响应与读体断连如实分类', { timeout: 10000 }, async t => {
  const response = JSON.stringify({ choices: [{ message: { content: 'OK' } }] })
  const server = createServer((req, res) => {
    req.resume()
    if (req.url.startsWith('/ok/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(response)
      return
    }
    if (req.url.startsWith('/closed/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"choices":')
      const close = setTimeout(() => res.destroy(), 30)
      res.on('close', () => clearTimeout(close))
      return
    }
    const headers = setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"choices":')
    }, 1500)
    // 旧实现会等到这里才失败；修复后应在请求开始约5s就中止，不能从响应头重新计时。
    const close = setTimeout(() => res.destroy(), 6800)
    res.on('close', () => { clearTimeout(headers); clearTimeout(close) })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const base = `http://127.0.0.1:${server.address().port}`
  const config = route => ({ baseUrl: base + '/' + route, apiKey: 'synthetic-test', model: 'synthetic-model', timeoutMs: 5000 })
  const quick = await chatComplete(config('ok'), { prompt: '仅回答OK' })
  assert.equal(quick.ok, true)
  assert.equal(quick.text, 'OK')
  const broken = await chatComplete(config('closed'), { prompt: '合成读体中断' })
  assert.equal(broken.ok, false)
  assert.equal(broken.code, 'network', '已收到响应头后的连接中断不能伪装成坏JSON')
  assert.match(broken.reason, /响应读取失败/)
  const slow = await chatComplete(config('slow'), { prompt: '合成超时' })
  assert.equal(slow.ok, false)
  assert.equal(slow.code, 'timeout')
  assert.ok(slow.ms >= 4500 && slow.ms < 6500, `响应头和读体应共享5s截止，实际${slow.ms}ms`)
})

test('普通记忆只有同会话实际消费才记账，提交失败、重复消费和入队后修订不误强化', async t => {
  const { h, lm } = await boot(t, { plugin: { privateRecallDedup: 0 } })
  const scope = 'private:' + ADMIN_QQ
  const memory = lm.store.add({ scope, text: '在做 Godot 游戏项目', tags: ['Godot'] })
  const run = async id => {
    await emitRaw(h.kernel, privateEvent({ text: 'Godot 游戏项目' + id, messageId: id }))
    return h.ctx._prompts.at(-1)
  }
  h.ctx.setPromptHandler(() => { throw new Error('模拟未能入队') })
  await run(8801)
  assert.equal(lm.store.get(memory.id).recallCount, 0)
  h.ctx.setPromptHandler(null)
  const consume = req => h.ctx.emit('session/event', { id: req.sessionId },
    { type: 'user/message', data: { source: { rpcId: req.requestId } } })
  const req = await run(8802)
  assert.match(req.content[0].text, /在做 Godot/)
  consume({ ...req, sessionId: 'another' })
  assert.equal(lm.store.get(memory.id).recallCount, 0)
  consume(req); consume(req)
  assert.equal(lm.store.get(memory.id).reinforceCount, 1)
  const pending = await run(8803)
  assert.match(pending.content[0].text, /在做 Godot/)
  lm.store.edit(memory.id, { text: '已完成 Godot 游戏项目' })
  const count = lm.store.get(memory.id).recallCount
  consume(pending)
  assert.equal(lm.store.get(memory.id).recallCount, count)
})
