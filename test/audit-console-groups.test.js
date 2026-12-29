import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { bootKernel } from './helpers.mjs'
import { collectSchema, readValue } from '../admin/schema.js'

let h, schema
before(async () => {
  h = await bootKernel({})
  schema = collectSchema(h.kernel, h.raw)
})
after(() => h?.dispose())

test('控制台导航：关键设置能在对应业务页找到，旧独立页不再分散入口', () => {
  const locations = [
    ['outbound.replyMaxLength', '人设与语气', '消息设置'],
    ['pacing.merge.enabled', '人设与语气', '消息设置'],
    ['persona-voice.quoteEnforce', '人设与语气', '句池'],
    ['gate-wake.keywords', '人设与语气', '唤醒'],
    ['gate-wake.groupFollowUpMs', '人设与语气', '唤醒'],
    ['gate-wake.followUpRefresh', '人设与语气', '唤醒'],
    ['gate-wake.followUpMaxWaitMs', '人设与语气', '唤醒'],
    ['tone-guard.triggerWords', '人设与语气', '语气守卫'],
    ['self-view.historySearchHours', '人设与语气', '聊天记录检索'],
    ['commands.historyReplyDepth', '群聊', '群聊上文与总结'],
    ['long-memory.privateRecallMinutes', '记忆', '检索'],
    ['device-time.gapMinutes', '其他', '设备时间'],
    ['media-context.imageFollowUpMin', '文件与图片', '图片追问'],
    ...['imageDownloadSec', 'imageDownloadRetries', 'imageRetryDelayMs'].map(field =>
      ['media-context.' + field, '文件与图片', '图片下载']),
    ...['videoFollowUpMin', 'videoFollowUpFrames', 'videoFollowUpResample', 'videoFollowUpTimeoutSec'].map(field =>
      ['media-context.' + field, '文件与图片', '视频画面追问']),
    ['media-context.forwardRequests', '文件与图片', '合并转发'],
    ['gate-wake.adminQq', '其他'],
    ['commands.enabled', '群聊'],
    ['file-transfer.uploadDir', '文件与图片', '开关与收件目录'],
    ['file-transfer.imageWhitelist', '文件与图片', '发图'],
    ['file-read.uploadDir', '文件与图片', '读文件（read_file）'],
    ['media-context.groupEnabled', '文件与图片', '群聊历史图片'],
    ['media-context.cacheHours', '文件与图片', '图片缓存（群聊与私聊）'],
    ['media-context.cacheCleanupTime', '文件与图片', '图片缓存（群聊与私聊）'],
    ['device-time.enabled', '其他', '设备时间'],
    ['credentials.gptImage.apiKey', '生图'],
  ]
  for (const [key, group, section] of locations) {
    const matches = schema.controls.filter(c => c.key === key)
    assert.equal(matches.length, 1, key + ' 入口应唯一')
    assert.equal(matches[0].group, group, key)
    if (section) assert.equal(matches[0].section, section, key)
  }
  const groups = schema.groups.map(g => g.name)
  for (const old of ['回话细节', '回话模式', '消息设置', '唤醒', '能力', 'OneBot 连接']) {
    assert.equal(groups.includes(old), false, old)
  }
})

test('控制台可操作性：控件有帮助，凭据不重复，隐藏功能不作为可写开关暴露', () => {
  assert.deepEqual(schema.controls.filter(c => c.type !== 'info' && !c.hint?.trim()).map(c => c.key), [])
  assert.equal(schema.controls.find(c => c.key === 'credentials.gptImage.apiKey').secret, true)
  assert.equal(schema.controls.some(c => c.key === 'stickers.tagging'), false)
  assert.equal(schema.controls.some(c => c.key.includes('continuation')), false)
  const info = schema.controls.find(c => c.key === 'info.fileStore')
  assert.ok(info.text.includes('read_file'))
  assert.ok(/[\\/]/.test(info.text), '收件位置应给出实际路径')
})

test('新实例用面板单位展示接话和静默默认值，已有私聊设置可单独恢复', async () => {
  const fields = ['privateColdSilenceMs', 'privateHourlyMax', 'privateMaxPerDay', 'privateMinGapMs']
  const defaults = [60, 2, 10, 30]
  const privateValues = (view, prop) => fields.map(field =>
    view.controls.find(c => c.key === 'pacing.reply.' + field)[prop])
  assert.deepEqual(privateValues(schema, 'value'), defaults)
  for (const [key, value] of Object.entries({
    'pacing.reply.sensitivity': 55, 'pacing.reply.topicWindowMs': 5,
    'pacing.reply.style.stickerProbability': 85, 'video-wander.masterQq': '',
    'video-wander.quietStart': 0, 'video-wander.quietEnd': 7,
  })) assert.equal(readValue(h.kernel, key, h.raw), value, key)

  const custom = await bootKernel({ config: { pacing: { reply: {
    privateColdSilenceMs: 40 * 60000, privateHourlyMax: 4, privateMaxPerDay: 20, privateMinGapMs: 5 * 60000,
  } } } })
  try {
    const view = collectSchema(custom.kernel, custom.raw)
    assert.deepEqual(privateValues(view, 'value'), [40, 4, 20, 5])
    assert.deepEqual(privateValues(view, 'resetValue'), defaults)
  } finally { await custom.dispose() }
})

// ── 2026-11-25：「多久看一次」改分钟口径 ───────────────────
test('自己找视频看：间隔是分钟控件（能在面板上填 20 分钟）', () => {
  const c = schema.controls.find((x) => x.key === 'video-wander.everyMinutes')
  assert.ok(c, '面板上应有 video-wander.everyMinutes')
  assert.equal(c.unit, '分钟')
  assert.equal(c.default, 30)
  assert.ok(c.min <= 20 && c.max >= 20, '范围要允许 20 分钟（min=' + c.min + '）')
  assert.equal(schema.controls.some((x) => x.key === 'video-wander.everyHours'), false,
    '旧的整小时控件不该继续挂在面板上（会和分钟项冲突）')
})

test('自己找视频看：长视频分档两个控件在面板上（帧数 + 多长算长视频）', () => {
  const long = schema.controls.find((x) => x.key === 'video-wander.framesLong')
  const split = schema.controls.find((x) => x.key === 'video-wander.framesSplitMin')
  assert.ok(long, '面板应有「长视频抽几帧」')
  assert.ok(split, '面板应有「多长算"长视频"」')
  assert.equal(long.unit, '帧')
  assert.equal(long.default, 13)
  assert.ok(long.max >= 13, '上限要容得下 13 帧')
  assert.equal(split.unit, '分钟')
  assert.equal(split.default, 10)
  // 短视频那一项要改名，否则两栏都叫「抽几帧」分不清
  assert.equal(schema.controls.find((x) => x.key === 'video-wander.frames').label, '短视频抽几帧')
})

test('自己找视频看：没配过间隔时面板显示默认 30 分钟', () => {
  // 面板读的是内核 buildPluginCfg 的产物（storedValue 的回落值）：这条实例 raw 里没有
  // everyHours 也没有 everyMinutes，所以应是 schema 默认 30。
  const def = h.kernel.pluginDefs.find((d) => d.id === 'video-wander')
  assert.ok(def)
  assert.equal(def.cfg.everyMinutes, 30)
  assert.equal(readValue(h.kernel, 'video-wander.everyMinutes', h.raw), 30)
})

test('自己找视频看：老配置 everyHours=1 面板读成 60 分钟（走真实 readValue）', async () => {
  // 走完整装配：raw 里只写旧键，内核 buildPluginCfg 迁移后，面板必须读到 60 而不是 30。
  const h2 = await bootKernel({
    config: { pluginConfig: { 'video-wander': { enabled: true, everyHours: 1 } } },
  })
  try {
    assert.equal(readValue(h2.kernel, 'video-wander.everyMinutes', h2.raw), 60,
      '面板要显示迁移后的 60，不能退回默认 30')
  } finally { h2.dispose() }
})
