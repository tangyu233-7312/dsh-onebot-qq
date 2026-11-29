import test from 'node:test'
import assert from 'node:assert/strict'

import { allocateTierBudget, buildRemoteTiers, classifyTierFailure, shouldFallbackTier, summarizeTierFailures } from '../plugins/imagegen/index.js'

/**
 * 2026-11-29：线上生图失败时，用户只听得到句池那句「画失败了…」。
 * 这里锁住两件事：
 *   ① 原始英文/中文报错能被归类成一句中文短语（超时 / 模型不支持 / 内容审核没过…）；
 *   ② 多级失败能拼成「主站（第2级）：超时；备用1（第3级）：账号不支持这个模型」这种句子。
 * 归类只影响给用户看的那句，原始信息仍留在日志和工具错误里（由 remoteGenerateChain 负责）。
 */

test('归类：线上真实出现过的三类失败', () => {
  assert.equal(
    classifyTierFailure('The operation was aborted due to timeout'),
    '超时',
  )
  assert.equal(
    classifyTierFailure('Model "gpt-image-2.6" is not supported by any configured account in this group'),
    '账号不支持这个模型',
  )
  assert.equal(
    classifyTierFailure('内容审核未通过，请修改提示词或参考图后重试（积分已退还）'),
    '内容审核没过',
  )
  // 图已经出来了、只是取图失败（线上：Prime 55 秒出图，下载又吃 90 秒）
  assert.equal(classifyTierFailure('生图图片下载超时 (90s)'), '图已生成但下载失败')
})

test('归类：鉴权 / 限流 / 服务端 / 参数 / 认不出来', () => {
  assert.equal(classifyTierFailure('HTTP 401 Unauthorized'), '密钥无效')
  assert.equal(classifyTierFailure('429 rate limit exceeded'), '额度或限流')
  assert.equal(classifyTierFailure('HTTP 502 bad gateway'), '对方服务出错')
  assert.equal(classifyTierFailure('HTTP 400 invalid request: size not supported'), '请求被对方拒绝')
  assert.equal(classifyTierFailure('something odd happened'), '失败')
  assert.equal(classifyTierFailure(''), '失败')
})

test('多级失败拼成一句话：带级别标签，用中文原因', () => {
  const fails = [
    { label: '主站（第2级）', reason: 'The operation was aborted due to timeout' },
    { label: '备用1（第3级）', reason: 'Model "gpt-image-2.6" is not supported by any configured account in this group' },
    { label: '备用2（第4级）', reason: '内容审核未通过，请修改提示词或参考图后重试' },
  ]
  assert.equal(
    summarizeTierFailures(fails),
    '主站（第2级）：超时；备用1（第3级）：账号不支持这个模型；备用2（第4级）：内容审核没过',
  )
  assert.equal(summarizeTierFailures([]), '')
  assert.equal(summarizeTierFailures(null), '')
})

test('已经带 kind 的失败不重复归类', () => {
  assert.equal(summarizeTierFailures([{ label: '本机', kind: '超时', reason: 'whatever' }]), '本机：超时')
})

/**
 * 2026-11-29 用户提的两个问题：
 *   ① 只配了三个接口，主站却被叫「第2级」—— 编号以前假设本机占第1级，本机没开就整体错位；
 *   ② 主站实际 1 分 23 秒出了图，我们却在第 83 秒 abort 说超时 —— 总超时被平均分，主站只拿到 1/3。
 * 这里锁住：编号从 1 数、主站拿大头。
 */
test('级别编号：只配中转站时，主站=第1级，备用顺延', () => {
  const primary = { baseUrl: 'https://relay/v1', apiKey: 'k', protocol: 'openai-images', model: 'm' }
  const tiers = buildRemoteTiers(primary, [
    { baseUrl: 'https://f1/v1', apiKey: '', protocol: 'openai-images', model: '' },
    { baseUrl: 'https://f2/v1', apiKey: 'k2', protocol: 'openai-images', model: 'm2' },
  ], null)
  assert.deepEqual(tiers.map((t) => t.label), ['主站（第1级）', '备用1（第2级）', '备用2（第3级）'])
})

test('每一级各带自己的超时：主站 210s，备用1 45s，备用2 120s', () => {
  const primary = { baseUrl: 'https://relay/v1', apiKey: 'k', protocol: 'openai-images', model: 'm' }
  const tiers = buildRemoteTiers(primary, [
    { baseUrl: 'https://f1/v1', apiKey: '', protocol: 'openai-images', model: '', label: '备用1', timeoutMs: 45000 },
    { baseUrl: 'https://f2/v1', apiKey: 'k2', protocol: 'openai-images', model: 'm2', label: '备用2', timeoutMs: 120000 },
  ], null, 210000)
  assert.deepEqual(tiers.map((t) => t.timeoutMs), [210000, 45000, 120000])
  // 没配的级回落到 90 秒，不会因为漏填变成 0
  const bare = buildRemoteTiers(primary, [{ baseUrl: 'https://f1/v1', apiKey: 'k' }], null)
  assert.deepEqual(bare.map((t) => t.timeoutMs), [90000, 90000])
})

test('级别编号：主站缺 Key 被跳过，备用1 仍是第2级（不是第3级）', () => {
  const primary = { baseUrl: 'https://relay/v1', apiKey: '', protocol: 'openai-images', model: 'm' }
  const tiers = buildRemoteTiers(primary, [{ baseUrl: 'https://f1/v1', apiKey: 'k', protocol: 'openai-images', model: '' }], null)
  assert.deepEqual(tiers.map((t) => t.label), ['备用1（第2级）'])
})

test('时间分配：每级固定 1 分半，剩余不够就按剩余（不把后面的时间吃光）', () => {
  // 正常情况：每级都给满 90 秒
  assert.equal(allocateTierBudget(270000, 3, 90000), 90000)
  assert.equal(allocateTierBudget(250000, 3, 90000), 90000)
  assert.equal(allocateTierBudget(250000, 1, 90000), 90000)
  // 只剩 50 秒：这一级最多用 50 秒
  assert.equal(allocateTierBudget(50000, 2, 90000), 50000)
  // 配置了别的每级上限就按它来
  assert.equal(allocateTierBudget(270000, 3, 120000), 120000)
  // 极小的剩余也要给一个 5 秒下限，便于快速失败切下一级
  assert.equal(allocateTierBudget(3000, 3, 90000), 5000)
})

test('要不要换下一级：临时性 400 换，审核/参数 400 不换，其它错换', () => {
  assert.equal(shouldFallbackTier({ status: 400, message: "We're so sorry, try again later" }), true)
  assert.equal(shouldFallbackTier({ status: 400, message: '内容审核未通过，请修改提示词' }), false)
  assert.equal(shouldFallbackTier({ status: 422, message: 'invalid size' }), false)
  assert.equal(shouldFallbackTier({ status: 500, message: 'server error' }), true)
  assert.equal(shouldFallbackTier({ message: 'The operation was aborted due to timeout' }), true)
  assert.equal(shouldFallbackTier({ message: '未配置生图凭据' }), false)
})
