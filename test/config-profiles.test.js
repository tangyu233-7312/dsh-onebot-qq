import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bootKernel, ADMIN_QQ, GROUP_ID } from './helpers.mjs'
import { createAdminEndpoints } from '../admin/endpoints.js'
import { publicKeys, localKeys, compressionFields, isPublicProfile } from '../admin/profile-fields.js'
import { defaultRules } from '../kernel/compaction-rules.js'

const quiet = { info() {}, warn() {} }
async function fixture(t, config = {}) {
  const h = await bootKernel({ config: { dsh: { agentPreset: 'qq-chat' }, ...config } })
  t.after(h.dispose)
  const api = createAdminEndpoints({ kernel: h.kernel, log: quiet, getPresetPolicy: () => ({ byType: true }) })
  const read = () => api.handle('profiles', { op: 'read' })
  async function request(op, args = {}) {
    const view = await read()
    assert.ok(view.ok, view.error)
    return api.handle('profiles', { op, revision: view.revision, ...args })
  }
  async function doOp(op, args) {
    const result = await request(op, args)
    assert.ok(result.ok, result.error)
    return result
  }
  return { ...h, api, read, request, doOp, file: path.join(h.dataDir, 'config-profiles.json') }
}

test('公开方案只含审核参数。个人方案还原跨模块设置和旧单位，反复切换保护账号、开关、文案与名单', async t => {
  const compaction = defaultRules()
  compaction.overrides['group:' + GROUP_ID] = 'active'
  compaction.profiles.group.thresholdPercent = 47
  const h = await fixture(t, {
    dsh: { agentPreset: 'qq-chat', compaction }, promptTexts: { head: { first: 'PRIVATE_SENTINEL' } },
    groupBehavior: { [GROUP_ID]: { memory: 'off' } },
    toolPolicy: { initiative: 'curious', privateFinal: false, privateSeries: false, privateObserve: false },
    outbound: { visitPrivateAllowed: true },
    pacing: { reply: { minGapMs: 12 * 60000, style: { splitProbability: 0.15 }, groups: [GROUP_ID], privateQqs: [ADMIN_QQ] } },
    pluginConfig: {
      'long-memory': { privateInclude: [ADMIN_QQ], groupsMode: 'none', toolRecall: false, halfLifeDays: 22 },
      'gate-wake': { groupFollowUpMs: 10000, groupUserBlocklist: { [GROUP_ID]: [ADMIN_QQ] } },
      'video-wander': { everyHours: 2 }, 'persona-version': { promptFullMaxBytes: 9900 },
    },
  })
  const before = h.api.store.read()
  const view = await h.doOp('read')
  assert.ok(!fs.existsSync(h.file), '查看不落盘')
  const template = JSON.parse(fs.readFileSync(new URL('../examples/config-profiles/author.json', import.meta.url)))
  assert.ok(isPublicProfile(template))
  for (const values of [{ adminQq: 1 }, { 'pacing.reply.enabled': true }, { 'toolPolicy.privateSeries': true }, { 'long-memory.llmReasoningEffort': '未知' },
    { 'toolPolicy.privateObserve': true }, { 'pacing.reply.hourlyMax': '额外文案' }, { 'pacing.reply.minGapMs': { foo: true } },
    { 'persona-voice.addresses': '' }, { 'stickers.favoriteIds': 1 }, { 'imagegen.reviewEnabled': true },
    { 'gate-wake.activePoke': true }, { 'gate-wake.activePokeCooldownSec': 30 },
    { 'long-memory.chatCorrections': true }, { 'video-wander.contentMaxResults': 3 }]) {
    assert.equal(isPublicProfile({ version: 1, values }), false)
  }
  assert.deepEqual(Object.keys(template).sort(), ['values', 'version'])
  assert.deepEqual(Object.keys(template.values).sort(), [...publicKeys, ...compressionFields.map(c => c.key)].sort())
  for (const item of view.items) {
    assert.equal(item.error, undefined)
    assert.equal(item.skipped, 0)
  }
  const { id } = await h.doOp('create', { name: '日常' })
  assert.deepEqual(h.api.store.read(), before)
  const text = fs.readFileSync(h.file, 'utf8')
  assert.doesNotMatch(text, /PRIVATE_SENTINEL|adminQq|\.enabled"|groupUser|Include"|privateQqs|visitPrivateAllowed|toolRecall|\.overrides|credentials|onebot|promptTexts|toolPolicy/)
  const values = JSON.parse(text).items[0].values
  assert.equal(Object.keys(values).length, publicKeys.length + localKeys.length + compressionFields.length)
  assert.equal(values['pacing.reply.minGapMs'], 12)
  assert.equal(values['pacing.reply.style.splitProbability'], 15)
  assert.equal(values['gate-wake.groupFollowUpMs'], 10)
  assert.equal(values['stickers.privateOfferPercent'], 35)
  assert.equal(values['gate-wake.lineHistorySize'], 3)
  assert.equal(values['video-wander.everyMinutes'], 120)
  const preview = await h.doOp('preview', { id: 'factory' })
  assert.ok(preview.changes.some(c => c.key === 'pacing.reply.style.splitProbability' && c.to === 50))
  let reloads = 0
  const reload = h.kernel.reloadConfig
  h.kernel.reloadConfig = async () => { reloads++; return reload() }
  const saved = await h.doOp('apply', { id: 'factory' })
  assert.equal(reloads, 1)
  assert.equal(saved.restart.length, 1)
  assert.equal(h.kernel.runtime.pacing.reply.style.splitProbability, 0.5)
  assert.equal(h.kernel.runtime.dsh.compaction.profiles.group.thresholdPercent, 30)
  assert.equal((await h.doOp('apply', { id: 'factory' })).changed, 0)
  assert.equal(reloads, 1)
  await h.doOp('apply', { id: 'author' })
  await h.doOp('apply', { id })
  const after = h.api.store.read()
  assert.equal(after.pacing.reply.minGapMs, 720000)
  assert.equal(after.pluginConfig['gate-wake'].groupFollowUpMs, 10)
  assert.equal(h.kernel.runtime.pluginConfig['long-memory'].halfLifeDays, 22)
  assert.deepEqual(after.dsh, before.dsh)
  for (const k of ['onebot', 'adminQq', 'credentials', 'plugins', 'promptTexts', 'groupBehavior', 'toolPolicy']) assert.deepEqual(after[k], before[k])
  assert.deepEqual(after.pacing.reply.groups, before.pacing.reply.groups)
  assert.deepEqual(after.pacing.reply.privateQqs, before.pacing.reply.privateQqs)
  assert.deepEqual(after.pluginConfig['gate-wake'].groupUserBlocklist, before.pluginConfig['gate-wake'].groupUserBlocklist)
  assert.deepEqual(after.pluginConfig['long-memory'].privateInclude, [ADMIN_QQ])
  assert.equal(after.pluginConfig['long-memory'].toolRecall, false)
  assert.equal(after.outbound.visitPrivateAllowed, true)
  assert.equal(after.pacing.reply.enabled, false)
  assert.equal((await h.doOp('preview', { id })).changes.length, 0)
})

test('选分组保存、跨重载读取、覆盖、改名、复制、删除和限次撤销，旧页面不能覆盖随后修改', async t => {
  const h = await fixture(t)
  const current = await h.doOp('read')
  const { id } = await h.doOp('create', { name: '只改节奏', groups: ['主动接话'] })
  assert.equal((await h.request('delete', { id, revision: current.revision })).ok, false)
  const again = createAdminEndpoints({ kernel: h.kernel, log: quiet })
  assert.ok((await again.handle('profiles')).items.some(item => item.id === id))
  for (const name of ['', '只改节奏', '作者自用']) assert.equal((await h.request('create', { name })).ok, false)
  for (const op of ['update', 'rename', 'delete']) assert.equal((await h.request(op, { id: 'author', name: '新名' })).ok, false)
  const copied = await h.doOp('copy', { id: 'author', name: '副本' })
  await h.doOp('rename', { id: copied.id, name: '已改名' })
  assert.equal((await h.read()).items.find(i => i.id === copied.id).name, '已改名')
  await h.doOp('delete', { id: copied.id })
  const set = async (key, value) => assert.equal((await h.api.handle('set', { key, value })).ok, true)
  await set('pacing.reply.minGapMs', 17)
  await set('long-memory.halfLifeDays', 21)
  const original = h.api.store.read()
  await h.doOp('apply', { id })
  assert.equal(h.kernel.runtime.pacing.reply.minGapMs, 480000)
  assert.equal(h.kernel.runtime.pluginConfig['long-memory'].halfLifeDays, 21)
  await h.doOp('undo')
  assert.deepEqual(h.api.store.read(), original)
  assert.equal((await h.request('undo')).ok, false)
  await h.doOp('update', { id })
  assert.equal((await h.doOp('preview', { id })).changes.length, 0)
  const revision = (await h.read()).revision
  await set('pacing.reply.minGapMs', 7)
  assert.equal((await h.request('apply', { id, revision })).ok, false)
  await h.doOp('apply', { id })
  assert.equal(h.kernel.runtime.pacing.reply.minGapMs, 17 * 60000)
  await set('pacing.reply.minGapMs', 5)
  assert.equal((await h.request('undo')).ok, false)
})

test('原来没有插件配置时只写参数，不改变默认关闭状态，撤销后恢复原始缺项', async t => {
  const h = await fixture(t)
  const original = h.api.store.read()
  const enabled = () => h.api.schema().modules.find(c => c.id === 'link-parser').on
  assert.equal(enabled(), false)
  const { id } = await h.doOp('create', { name: '未开启链接解析' })
  const data = JSON.parse(fs.readFileSync(h.file, 'utf8'))
  data.items[0].values = { 'link-parser.modelTextThreshold': 8, 'dsh.compaction.mode': 'byType' }
  fs.writeFileSync(h.file, JSON.stringify(data))
  await h.doOp('apply', { id })
  assert.equal(h.kernel.runtime.pluginConfig['link-parser'].modelTextThreshold, 8)
  assert.equal(enabled(), false)
  await h.doOp('undo')
  assert.deepEqual(h.api.store.read(), original)
})

test('不信任磁盘里的版本、键和值，拒绝受保护项和越界，失败不落半套，重载异常回滚', async t => {
  const h = await fixture(t, { pacing: { reply: { minGapMs: 1320000 } } })
  const { id } = await h.doOp('create', { name: '安全' })
  const original = h.api.store.read()
  const saved = JSON.parse(fs.readFileSync(h.file, 'utf8'))
  for (const patch of [{ version: 2 }, ...['adminQq', 'gate-wake.adminQq', 'pacing.reply.enabled', 'long-memory.groupsMode',
    'onebot.wsToken', 'pacing.reply.groups', 'promptTexts.head.first', 'dsh.compaction.overrides', 'unknown', '__proto__',
    'pacing.reply.minGapMs'].map(key => ({ values: { 'outbound.quoteAfterMsgs': 19, [key]: 8888 } }))]) {
    fs.writeFileSync(h.file, JSON.stringify({ ...saved, items: [{ ...saved.items[0], ...patch }] }))
    const result = await h.request('apply', { id })
    assert.equal(result.ok, false)
    assert.deepEqual(h.api.store.read(), original)
  }
  fs.writeFileSync(h.file, JSON.stringify(saved))
  const reload = h.kernel.reloadConfig
  let tries = 0
  h.kernel.reloadConfig = async () => { if (++tries === 1) throw new Error('PRIVATE_FAILURE'); return reload() }
  const error = await h.request('apply', { id: 'factory' })
  assert.match(error.error, /已恢复/)
  assert.doesNotMatch(JSON.stringify(error), /PRIVATE_FAILURE/)
  assert.deepEqual(h.api.store.read(), original)
  assert.equal(h.kernel.runtime.pacing.reply.minGapMs, 1320000)
  fs.writeFileSync(h.file, 'bad')
  assert.equal((await h.read()).ok, false)
  assert.equal(fs.readFileSync(h.file, 'utf8'), 'bad')
})
